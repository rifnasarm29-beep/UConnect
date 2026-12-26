-- ============================================================================
-- Migration 004: Row-Level Security (RLS), Role Helpers & Transactional RPCs
-- Target: AWS Amplify Gen 3 Managed Serverless PostgreSQL 17 (PostgREST Data API)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Helper Security Functions (STABLE, SECURITY DEFINER, fixed search_path)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.current_app_user_id()
RETURNS UUID
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.id
  FROM public.users u
  WHERE u.auth_user_id = auth.uid()::TEXT
    AND u.account_status = 'active'
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_customer_id()
RETURNS UUID
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT c.id
  FROM public.customers c
  WHERE c.auth_user_id = auth.uid()::TEXT
    AND c.is_active = TRUE
    AND c.portal_login_status = 'active'
    AND c.portal_account_status = 'active'
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.has_app_role(p_role TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_roles ur
    JOIN public.users u ON u.id = ur.user_id
    WHERE u.auth_user_id = auth.uid()::TEXT
      AND u.account_status = 'active'
      AND ur.role_code = p_role
  );
$$;

CREATE OR REPLACE FUNCTION public.is_superuser()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.has_app_role('super_admin');
$$;

CREATE OR REPLACE FUNCTION public.has_app_permission(p_perm TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    public.is_superuser()
    OR COALESCE(
      (
        SELECT up.is_allowed
        FROM public.user_permissions up
        WHERE up.user_id = public.current_app_user_id()
          AND up.permission_code = p_perm
        LIMIT 1
      ),
      EXISTS (
        SELECT 1
        FROM public.user_roles ur
        JOIN public.role_permissions rp ON rp.role_code = ur.role_code
        WHERE ur.user_id = public.current_app_user_id()
          AND rp.permission_code = p_perm
      ),
      FALSE
    );
$$;

CREATE OR REPLACE FUNCTION public.has_region_access(p_region TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    public.is_superuser()
    OR EXISTS (
      SELECT 1
      FROM public.user_region_assignments ura
      WHERE ura.user_id = public.current_app_user_id()
        AND ura.region_code = p_region
    );
$$;

CREATE OR REPLACE FUNCTION public.can_access_customer(p_customer_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    public.is_superuser()
    -- Customer Portal user sees strictly own account
    OR (p_customer_id = public.current_customer_id())
    -- Admin / Master User with region access
    OR (
      (public.has_app_role('manager') OR public.has_app_role('master_user'))
      AND EXISTS (
        SELECT 1 FROM public.customers c
        WHERE c.id = p_customer_id
          AND public.has_region_access(c.region_code)
      )
    )
    -- Area Sales Manager: assigned clusters, assigned sales executives, or direct assignment
    OR (
      public.has_app_role('asm')
      AND EXISTS (
        SELECT 1
        FROM public.customers c
        LEFT JOIN public.customer_assignments ca ON ca.customer_id = c.id
        LEFT JOIN public.user_cluster_assignments uca
          ON uca.user_id = public.current_app_user_id()
         AND uca.region_code = c.region_code
         AND uca.cluster_name = c.cluster_name
        LEFT JOIN public.area_sales_managers asm_row
          ON asm_row.user_id = public.current_app_user_id()
        LEFT JOIN public.sales_executives se_row
          ON se_row.asm_id = asm_row.id
         AND se_row.user_id = ca.sales_exec_user_id
        WHERE c.id = p_customer_id
          AND (
            ca.asm_user_id = public.current_app_user_id()
            OR uca.user_id IS NOT NULL
            OR se_row.id IS NOT NULL
          )
      )
    )
    -- Sales Executive: own assigned regional customers
    OR (
      public.has_app_role('operator')
      AND EXISTS (
        SELECT 1
        FROM public.customers c
        JOIN public.customer_assignments ca ON ca.customer_id = c.id
        WHERE c.id = p_customer_id
          AND ca.sales_exec_user_id = public.current_app_user_id()
          AND public.has_region_access(c.region_code)
      )
    );
$$;

-- ----------------------------------------------------------------------------
-- Concurrency-Safe Atomic Sales Order Creation RPC
-- Guarantees continuous PR / NB numbering via row lock (FOR UPDATE)
-- Explicitly allows ordering quantities exceeding available stock (NO reserve)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_sales_order(
  p_series_code TEXT,
  p_customer_id UUID,
  p_order_date DATE,
  p_requested_delivery_date DATE,
  p_discount_percentage NUMERIC,
  p_priority TEXT,
  p_narration TEXT,
  p_remarks TEXT,
  p_lines JSONB,
  p_source_channel TEXT DEFAULT 'internal'
)
RETURNS public.sales_orders
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID;
  v_user_email TEXT;
  v_customer_id UUID;
  v_customer public.customers%ROWTYPE;
  v_year INTEGER;
  v_next_seq INTEGER;
  v_order_number TEXT;
  v_order public.sales_orders%ROWTYPE;
  v_line JSONB;
  v_line_no INTEGER := 0;
  v_item public.items%ROWTYPE;
  v_qty NUMERIC(14, 2);
  v_weight NUMERIC(14, 4);
  v_line_weight NUMERIC(14, 4);
  v_total_qty NUMERIC(14, 2) := 0;
  v_total_weight NUMERIC(14, 4) := 0;
  v_avail NUMERIC(14, 2);
  v_exceeds BOOLEAN := FALSE;
  v_item_code TEXT;
  v_item_name TEXT;
  v_source_other TEXT;
BEGIN
  IF p_series_code NOT IN ('PR', 'NB') THEN
    RAISE EXCEPTION 'Invalid order series "%". Allowed: PR or NB.', p_series_code;
  END IF;
  IF p_lines IS NULL OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'Order must contain at least one line item.';
  END IF;
  IF p_discount_percentage < 0 OR p_discount_percentage > 100 THEN
    RAISE EXCEPTION 'Order discount percentage must be between 0 and 100.';
  END IF;

  v_user_id := public.current_app_user_id();
  v_customer_id := public.current_customer_id();

  IF v_user_id IS NULL AND v_customer_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to create a sales order.';
  END IF;

  IF p_source_channel = 'customer_portal' THEN
    IF v_customer_id IS NULL OR v_customer_id <> p_customer_id THEN
      RAISE EXCEPTION 'Customers can only submit orders for their own account.';
    END IF;
  ELSE
    IF v_user_id IS NULL OR NOT public.has_app_permission('sales_order.access') THEN
      RAISE EXCEPTION 'You do not have Sales Order permission.';
    END IF;
    IF NOT public.can_access_customer(p_customer_id) THEN
      RAISE EXCEPTION 'You are not authorized to create orders for this customer.';
    END IF;
  END IF;

  SELECT * INTO v_customer FROM public.customers WHERE id = p_customer_id AND is_active = TRUE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found or inactive.';
  END IF;

  SELECT email INTO v_user_email FROM public.users WHERE id = v_user_id;

  -- Lock series counter row for concurrency-safe continuous numbering
  v_year := EXTRACT(YEAR FROM COALESCE(p_order_date, CURRENT_DATE))::INTEGER;
  INSERT INTO public.order_series_counters (series_code, counter_year, last_number)
  VALUES (p_series_code, v_year, 0)
  ON CONFLICT (series_code, counter_year) DO NOTHING;

  UPDATE public.order_series_counters
  SET last_number = last_number + 1,
      updated_at = NOW()
  WHERE series_code = p_series_code
    AND counter_year = v_year
  RETURNING last_number INTO v_next_seq;

  v_order_number := format('%s-%s-%s', p_series_code, v_year, LPAD(v_next_seq::TEXT, 5, '0'));

  INSERT INTO public.sales_orders (
    order_number,
    series_code,
    sequence_year,
    sequence_number,
    customer_id,
    customer_code,
    customer_name,
    region_code,
    cluster_name,
    sales_executive_user_id,
    order_date,
    requested_delivery_date,
    discount_percentage,
    status,
    priority,
    narration,
    remarks,
    created_by_user_id,
    created_by_email,
    source_channel
  ) VALUES (
    v_order_number,
    p_series_code,
    v_year,
    v_next_seq,
    v_customer.id,
    v_customer.dealer_id,
    v_customer.customer_name,
    v_customer.region_code,
    v_customer.cluster_name,
    v_user_id,
    COALESCE(p_order_date, CURRENT_DATE),
    p_requested_delivery_date,
    COALESCE(p_discount_percentage, 0),
    CASE WHEN p_source_channel = 'customer_portal' THEN 'submitted' ELSE 'draft' END,
    COALESCE(p_priority, 'standard'),
    COALESCE(p_narration, ''),
    COALESCE(p_remarks, ''),
    v_user_id,
    COALESCE(v_user_email, ''),
    CASE WHEN p_source_channel = 'customer_portal' THEN 'customer_portal' ELSE 'internal' END
  )
  RETURNING * INTO v_order;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines)
  LOOP
    v_line_no := v_line_no + 1;
    v_item_code := TRIM(COALESCE(v_line->>'itemCode', ''));
    v_source_other := NULLIF(TRIM(COALESCE(v_line->>'sourceOtherItemCode', '')), '');
    v_qty := (v_line->>'quantity')::NUMERIC(14, 2);

    IF v_item_code = '' OR v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'Invalid line item at position %.', v_line_no;
    END IF;

    SELECT * INTO v_item FROM public.items WHERE ultra_code = v_item_code LIMIT 1;
    v_item_name := COALESCE(NULLIF(TRIM(v_line->>'itemName'), ''), v_item.ultra_display_name, v_item_code);
    v_weight := COALESCE(v_item.unit_weight, (v_line->>'masterWeight')::NUMERIC(14, 4), 0);
    v_line_weight := ROUND(v_qty * v_weight, 4);

    -- Check available stock for visibility ONLY — NEVER blocks save or reserves stock
    SELECT sb.physical_stock INTO v_avail
    FROM public.stock_balances sb
    WHERE sb.item_code = v_item_code
    LIMIT 1;
    IF v_avail IS NOT NULL AND v_qty > v_avail THEN
      v_exceeds := TRUE;
    END IF;

    INSERT INTO public.sales_order_items (
      order_id, line_number, item_id, item_code, item_name,
      source_other_item_code, unit_of_measurement, quantity,
      master_weight_kg, total_weight_kg, available_stock_snapshot
    ) VALUES (
      v_order.id, v_line_no, v_item.id, v_item_code, v_item_name,
      v_source_other, COALESCE(v_item.unit_of_measurement, 'PCS'), v_qty,
      v_weight, v_line_weight, v_avail
    );

    v_total_qty := v_total_qty + v_qty;
    v_total_weight := v_total_weight + v_line_weight;
  END LOOP;

  UPDATE public.sales_orders
  SET total_quantity = v_total_qty,
      total_weight_kg = v_total_weight,
      line_item_count = v_line_no,
      exceeds_available_stock = v_exceeds,
      updated_at = NOW()
  WHERE id = v_order.id
  RETURNING * INTO v_order;

  INSERT INTO public.sales_order_status_history (
    order_id, previous_status, new_status, remarks, changed_by_user_id, changed_by_email, changed_by_role
  ) VALUES (
    v_order.id, NULL, v_order.status, 'Order created', v_user_id, COALESCE(v_user_email, ''),
    CASE WHEN p_source_channel = 'customer_portal' THEN 'customer' ELSE 'staff' END
  );

  INSERT INTO public.activity_logs (
    actor_user_id, actor_auth_id, actor_email, action, target_type, target_id, region_code, summary
  ) VALUES (
    v_user_id, COALESCE(auth.uid()::TEXT, ''), COALESCE(v_user_email, ''),
    'ORDER_CREATED', 'order', v_order.id::TEXT, v_customer.region_code,
    format('Created %s order %s (%s lines, exceeds_stock=%s)', v_order.series_code, v_order.order_number, v_line_no, v_exceeds)
  );

  RETURN v_order;
END;
$$;

-- Safe public directory RPC for registered Customer Portal dealer dropdown
CREATE OR REPLACE FUNCTION public.get_authorized_customer_directory(p_search TEXT DEFAULT '')
RETURNS TABLE (
  dealer_id TEXT,
  customer_name TEXT,
  business_name TEXT,
  region_code TEXT,
  preferred_verification_method TEXT
)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    c.dealer_id,
    c.customer_name,
    c.business_name,
    c.region_code,
    c.preferred_verification_method
  FROM public.customers c
  WHERE c.is_active = TRUE
    AND c.portal_login_status = 'active'
    AND (
      COALESCE(TRIM(p_search), '') = ''
      OR c.customer_name ILIKE '%' || TRIM(p_search) || '%'
      OR c.dealer_id ILIKE '%' || TRIM(p_search) || '%'
      OR c.business_name ILIKE '%' || TRIM(p_search) || '%'
    )
  ORDER BY c.customer_name ASC
  LIMIT 200;
$$;

-- ----------------------------------------------------------------------------
-- Enable RLS & Configure Strict Least-Privilege Grants on All Tables
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'regions', 'users', 'roles', 'permissions', 'role_permissions', 'user_roles',
    'user_permissions', 'user_region_assignments', 'user_cluster_assignments',
    'area_sales_managers', 'sales_executives', 'cluster_assignments',
    'customers', 'customer_contacts', 'customer_addresses', 'customer_assignments',
    'customer_import_history', 'item_categories', 'item_classifications', 'items',
    'item_aliases', 'item_import_history', 'item_conversion_import_history',
    'stock_items', 'stock_balances', 'stock_movements', 'stock_upload_history',
    'order_series_counters', 'sales_orders', 'sales_order_items',
    'sales_order_status_history', 'sales_order_approvals',
    'deliveries', 'delivery_status_history',
    'activity_logs', 'system_settings', 'email_logs', 'notifications', 'security_logs'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon;', tbl);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated;', tbl);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- Trigger: Prevent non-superusers from escalating status/verification/region
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_user_self_escalation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF public.is_superuser() THEN
    RETURN NEW;
  END IF;
  IF NEW.account_status IS DISTINCT FROM OLD.account_status
     OR NEW.primary_region IS DISTINCT FROM OLD.primary_region
     OR NEW.two_factor_verified IS DISTINCT FROM OLD.two_factor_verified
     OR NEW.verification_method IS DISTINCT FROM OLD.verification_method
     OR NEW.verified_at IS DISTINCT FROM OLD.verified_at
     OR NEW.auth_user_id IS DISTINCT FROM OLD.auth_user_id THEN
    RAISE EXCEPTION 'Only the Super User may modify account status, region, or verification fields.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_user_self_escalation ON public.users;
CREATE TRIGGER trg_prevent_user_self_escalation
  BEFORE UPDATE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_user_self_escalation();

-- Enforce read-only / append-only table privileges where required
REVOKE INSERT, UPDATE, DELETE ON public.regions, public.roles, public.permissions,
  public.role_permissions, public.item_categories, public.item_classifications,
  public.order_series_counters FROM authenticated;
REVOKE UPDATE, DELETE ON public.activity_logs, public.security_logs,
  public.sales_order_status_history, public.delivery_status_history FROM authenticated;

-- Allow anon callers strictly to execute the dealer selector RPC (returns no private contacts)
GRANT EXECUTE ON FUNCTION public.get_authorized_customer_directory(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_sales_order(TEXT, UUID, DATE, DATE, NUMERIC, TEXT, TEXT, TEXT, JSONB, TEXT) TO authenticated;

-- Reference / Read-Mostly Policies
CREATE POLICY regions_read ON public.regions FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY roles_read ON public.roles FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY permissions_read ON public.permissions FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY role_permissions_read ON public.role_permissions FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY item_categories_read ON public.item_categories FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY item_classifications_read ON public.item_classifications FOR SELECT TO authenticated USING (TRUE);

-- Users & Assignments Policies
CREATE POLICY users_select ON public.users FOR SELECT TO authenticated
  USING (public.is_superuser() OR auth_user_id = auth.uid()::TEXT OR public.has_app_permission('users.manage'));
CREATE POLICY users_insert ON public.users FOR INSERT TO authenticated
  WITH CHECK (public.is_superuser() OR (auth_user_id = auth.uid()::TEXT AND account_status = 'pending_approval'));
CREATE POLICY users_update ON public.users FOR UPDATE TO authenticated
  USING (public.is_superuser() OR auth_user_id = auth.uid()::TEXT)
  WITH CHECK (public.is_superuser() OR auth_user_id = auth.uid()::TEXT);
CREATE POLICY users_delete ON public.users FOR DELETE TO authenticated
  USING (public.is_superuser());

CREATE POLICY user_roles_select ON public.user_roles FOR SELECT TO authenticated
  USING (public.is_superuser() OR user_id = public.current_app_user_id());
CREATE POLICY user_roles_write ON public.user_roles FOR ALL TO authenticated
  USING (public.is_superuser()) WITH CHECK (public.is_superuser());

CREATE POLICY user_permissions_select ON public.user_permissions FOR SELECT TO authenticated
  USING (public.is_superuser() OR user_id = public.current_app_user_id());
CREATE POLICY user_permissions_write ON public.user_permissions FOR ALL TO authenticated
  USING (public.is_superuser()) WITH CHECK (public.is_superuser());

CREATE POLICY user_regions_select ON public.user_region_assignments FOR SELECT TO authenticated
  USING (public.is_superuser() OR user_id = public.current_app_user_id());
CREATE POLICY user_regions_write ON public.user_region_assignments FOR ALL TO authenticated
  USING (public.is_superuser()) WITH CHECK (public.is_superuser());

CREATE POLICY user_clusters_select ON public.user_cluster_assignments FOR SELECT TO authenticated
  USING (public.is_superuser() OR user_id = public.current_app_user_id());
CREATE POLICY user_clusters_write ON public.user_cluster_assignments FOR ALL TO authenticated
  USING (public.is_superuser()) WITH CHECK (public.is_superuser());

CREATE POLICY asm_select ON public.area_sales_managers FOR SELECT TO authenticated
  USING (public.is_superuser() OR public.has_region_access(region_code));
CREATE POLICY asm_write ON public.area_sales_managers FOR ALL TO authenticated
  USING (public.is_superuser()) WITH CHECK (public.is_superuser());

CREATE POLICY se_select ON public.sales_executives FOR SELECT TO authenticated
  USING (public.is_superuser() OR user_id = public.current_app_user_id() OR public.has_region_access(region_code));
CREATE POLICY se_write ON public.sales_executives FOR ALL TO authenticated
  USING (public.is_superuser()) WITH CHECK (public.is_superuser());

CREATE POLICY cluster_assign_select ON public.cluster_assignments FOR SELECT TO authenticated
  USING (public.is_superuser() OR public.has_region_access(region_code));
CREATE POLICY cluster_assign_write ON public.cluster_assignments FOR ALL TO authenticated
  USING (public.is_superuser()) WITH CHECK (public.is_superuser());

-- Customers Policies (strictly scoped by role, region, cluster, and own dealer account)
CREATE POLICY customers_select ON public.customers FOR SELECT TO authenticated
  USING (public.can_access_customer(id));
CREATE POLICY customers_insert ON public.customers FOR INSERT TO authenticated
  WITH CHECK (public.is_superuser() OR public.has_app_permission('customer_master.edit'));
CREATE POLICY customers_update ON public.customers FOR UPDATE TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('customer_master.edit'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('customer_master.edit'));
CREATE POLICY customers_delete ON public.customers FOR DELETE TO authenticated
  USING (public.is_superuser());

CREATE POLICY customer_contacts_select ON public.customer_contacts FOR SELECT TO authenticated
  USING (public.can_access_customer(customer_id));
CREATE POLICY customer_contacts_write ON public.customer_contacts FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('customer_master.edit'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('customer_master.edit'));

CREATE POLICY customer_addresses_select ON public.customer_addresses FOR SELECT TO authenticated
  USING (public.can_access_customer(customer_id));
CREATE POLICY customer_addresses_write ON public.customer_addresses FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('customer_master.edit'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('customer_master.edit'));

CREATE POLICY customer_assignments_select ON public.customer_assignments FOR SELECT TO authenticated
  USING (public.can_access_customer(customer_id));
CREATE POLICY customer_assignments_write ON public.customer_assignments FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('customer_master.edit'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('customer_master.edit'));

CREATE POLICY customer_import_history_all ON public.customer_import_history FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('customer_master.edit'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('customer_master.edit'));

-- Items & Aliases Policies
CREATE POLICY items_select ON public.items FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY items_write ON public.items FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('item_master.edit'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('item_master.edit'));

CREATE POLICY item_aliases_select ON public.item_aliases FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY item_aliases_write ON public.item_aliases FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('item_master.edit'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('item_master.edit'));

CREATE POLICY item_import_history_all ON public.item_import_history FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('item_master.edit'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('item_master.edit'));

CREATE POLICY item_conv_import_history_all ON public.item_conversion_import_history FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('item_master.edit'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('item_master.edit'));

-- Stock Policies (read for authorized staff/portal, write for stock.manage)
CREATE POLICY stock_items_select ON public.stock_items FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY stock_items_write ON public.stock_items FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('stock.manage'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('stock.manage'));

CREATE POLICY stock_balances_select ON public.stock_balances FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY stock_balances_write ON public.stock_balances FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('stock.manage'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('stock.manage'));

CREATE POLICY stock_movements_select ON public.stock_movements FOR SELECT TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('stock.view'));
CREATE POLICY stock_movements_insert ON public.stock_movements FOR INSERT TO authenticated
  WITH CHECK (public.is_superuser() OR public.has_app_permission('stock.manage'));

CREATE POLICY stock_upload_history_all ON public.stock_upload_history FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('stock.manage'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('stock.manage'));

-- Order Series Counters (read for staff, mutated exclusively via create_sales_order RPC)
CREATE POLICY counters_select ON public.order_series_counters FOR SELECT TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('sales_order.access'));

-- Sales Orders & Items Policies
CREATE POLICY orders_select ON public.sales_orders FOR SELECT TO authenticated
  USING (
    public.is_superuser()
    OR customer_id = public.current_customer_id()
    OR sales_executive_user_id = public.current_app_user_id()
    OR created_by_user_id = public.current_app_user_id()
    OR public.can_access_customer(customer_id)
  );
CREATE POLICY orders_insert ON public.sales_orders FOR INSERT TO authenticated
  WITH CHECK (
    public.is_superuser()
    OR (public.has_app_permission('sales_order.access') AND public.can_access_customer(customer_id))
  );
CREATE POLICY orders_update ON public.sales_orders FOR UPDATE TO authenticated
  USING (
    public.is_superuser()
    OR (public.has_app_permission('sales_order.approve') AND public.has_region_access(region_code))
    OR (created_by_user_id = public.current_app_user_id() AND is_locked = FALSE)
  )
  WITH CHECK (
    public.is_superuser()
    OR (public.has_app_permission('sales_order.approve') AND public.has_region_access(region_code))
    OR created_by_user_id = public.current_app_user_id()
  );
CREATE POLICY orders_delete ON public.sales_orders FOR DELETE TO authenticated
  USING (
    public.is_superuser()
    OR (public.has_app_permission('sales_order.delete') AND public.has_region_access(region_code))
  );

CREATE POLICY order_items_select ON public.sales_order_items FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sales_orders o WHERE o.id = order_id));
CREATE POLICY order_items_write ON public.sales_order_items FOR ALL TO authenticated
  USING (
    public.is_superuser()
    OR EXISTS (
      SELECT 1 FROM public.sales_orders o
      WHERE o.id = order_id
        AND (
          (public.has_app_permission('sales_order.approve') AND public.has_region_access(o.region_code))
          OR (o.created_by_user_id = public.current_app_user_id() AND o.is_locked = FALSE)
        )
    )
  )
  WITH CHECK (
    public.is_superuser()
    OR EXISTS (
      SELECT 1 FROM public.sales_orders o
      WHERE o.id = order_id
        AND (
          (public.has_app_permission('sales_order.approve') AND public.has_region_access(o.region_code))
          OR (o.created_by_user_id = public.current_app_user_id() AND o.is_locked = FALSE)
        )
    )
  );

CREATE POLICY order_hist_select ON public.sales_order_status_history FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sales_orders o WHERE o.id = order_id));
CREATE POLICY order_hist_insert ON public.sales_order_status_history FOR INSERT TO authenticated
  WITH CHECK (
    public.is_superuser()
    OR (
      public.has_app_permission('sales_order.access')
      AND EXISTS (SELECT 1 FROM public.sales_orders o WHERE o.id = order_id AND public.can_access_customer(o.customer_id))
    )
  );

CREATE POLICY order_approvals_select ON public.sales_order_approvals FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.sales_orders o WHERE o.id = order_id));
CREATE POLICY order_approvals_insert ON public.sales_order_approvals FOR INSERT TO authenticated
  WITH CHECK (
    public.is_superuser()
    OR (
      public.has_app_permission('sales_order.approve')
      AND EXISTS (SELECT 1 FROM public.sales_orders o WHERE o.id = order_id AND public.has_region_access(o.region_code))
    )
  );

-- Deliveries Policies
CREATE POLICY deliveries_select ON public.deliveries FOR SELECT TO authenticated
  USING (
    public.is_superuser()
    OR customer_id = public.current_customer_id()
    OR public.can_access_customer(customer_id)
  );
CREATE POLICY deliveries_write ON public.deliveries FOR ALL TO authenticated
  USING (public.is_superuser() OR (public.has_app_permission('delivery.manage') AND public.has_region_access(region_code)))
  WITH CHECK (public.is_superuser() OR (public.has_app_permission('delivery.manage') AND public.has_region_access(region_code)));

CREATE POLICY delivery_hist_select ON public.delivery_status_history FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.deliveries d WHERE d.id = delivery_id));
CREATE POLICY delivery_hist_insert ON public.delivery_status_history FOR INSERT TO authenticated
  WITH CHECK (
    public.is_superuser()
    OR (
      public.has_app_permission('delivery.manage')
      AND EXISTS (SELECT 1 FROM public.deliveries d WHERE d.id = delivery_id AND public.has_region_access(d.region_code))
    )
  );

-- Audit Logs (Immutable: SELECT & INSERT only)
CREATE POLICY activity_logs_select ON public.activity_logs FOR SELECT TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('audit.view'));
CREATE POLICY activity_logs_insert ON public.activity_logs FOR INSERT TO authenticated
  WITH CHECK (actor_auth_id = auth.uid()::TEXT OR public.is_superuser());

-- System Settings, Email Logs, Notifications & Security Logs
CREATE POLICY settings_select ON public.system_settings FOR SELECT TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('settings.manage'));
CREATE POLICY settings_write ON public.system_settings FOR ALL TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('settings.manage'))
  WITH CHECK (public.is_superuser() OR public.has_app_permission('settings.manage'));

CREATE POLICY email_logs_select ON public.email_logs FOR SELECT TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('audit.view'));
CREATE POLICY email_logs_insert ON public.email_logs FOR INSERT TO authenticated
  WITH CHECK (public.is_superuser() OR public.has_app_permission('sales_order.access'));

CREATE POLICY notifications_select ON public.notifications FOR SELECT TO authenticated
  USING (
    public.is_superuser()
    OR customer_id = public.current_customer_id()
    OR target_user_id = public.current_app_user_id()
  );
CREATE POLICY notifications_update ON public.notifications FOR UPDATE TO authenticated
  USING (
    public.is_superuser()
    OR customer_id = public.current_customer_id()
    OR target_user_id = public.current_app_user_id()
  )
  WITH CHECK (
    public.is_superuser()
    OR customer_id = public.current_customer_id()
    OR target_user_id = public.current_app_user_id()
  );

CREATE POLICY security_logs_select ON public.security_logs FOR SELECT TO authenticated
  USING (public.is_superuser() OR public.has_app_permission('audit.view'));
CREATE POLICY security_logs_insert ON public.security_logs FOR INSERT TO authenticated
  WITH CHECK (actor_id = auth.uid()::TEXT OR public.is_superuser());
