-- ============================================================================
-- Migration 006: Customer Outstanding Report Integration & Schema Version Control
-- Target: AWS Amplify Gen 3 Managed Serverless PostgreSQL 17
-- Authoritative Contract: TOTAL_RECEIVABLE_V1 (Receivable_Format.xlsx / JSON)
-- ============================================================================

-- 1. JSON Schema Version Control Registry
CREATE TABLE IF NOT EXISTS public.outstanding_schema_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  schema_version TEXT NOT NULL UNIQUE,
  format_id TEXT NOT NULL,
  format_name TEXT NOT NULL,
  module_name TEXT NOT NULL DEFAULT 'Finance / Sales Receivable',
  source_template TEXT NOT NULL DEFAULT 'Receivable_Format.xlsx',
  sheet_name TEXT NOT NULL DEFAULT 'Total Receivable',
  status TEXT NOT NULL DEFAULT 'pending_verification'
    CHECK (status IN ('pending_verification', 'approved', 'deprecated')),
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  schema_definition JSONB NOT NULL,
  compatibility_notes JSONB NOT NULL DEFAULT '[]'::jsonb,
  approved_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  approved_by_email TEXT NOT NULL DEFAULT '',
  approved_at TIMESTAMPTZ NULL,
  created_by_email TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outstanding_schema_format
  ON public.outstanding_schema_versions (format_id, status);

-- 2. Versioned Outstanding Report Uploads & Publications
CREATE TABLE IF NOT EXISTS public.outstanding_report_versions (
  id TEXT PRIMARY KEY,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  schema_version TEXT NOT NULL REFERENCES public.outstanding_schema_versions(schema_version),
  format_id TEXT NOT NULL,
  source_file_name TEXT NOT NULL,
  company_name TEXT NOT NULL DEFAULT 'Ultra Aluminium (PVT) Ltd.',
  report_period_label TEXT NOT NULL DEFAULT '',
  report_run_date DATE NULL,
  publication_status TEXT NOT NULL DEFAULT 'draft_validated'
    CHECK (publication_status IN ('draft_validated', 'needs_review', 'published', 'superseded', 'withdrawn', 'rejected')),
  is_latest_published BOOLEAN NOT NULL DEFAULT FALSE,
  title_block JSONB NOT NULL DEFAULT '{}'::jsonb,
  grouping_meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  footer_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  side_panel JSONB NOT NULL DEFAULT '{}'::jsonb,
  validation_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  reconciliation_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  matched_rows INTEGER NOT NULL DEFAULT 0 CHECK (matched_rows >= 0),
  unmatched_rows INTEGER NOT NULL DEFAULT 0 CHECK (unmatched_rows >= 0),
  duplicate_invoice_count INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_invoice_count >= 0),
  invalid_row_count INTEGER NOT NULL DEFAULT 0 CHECK (invalid_row_count >= 0),
  total_pending_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  total_collected_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  total_difference_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  uploaded_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  uploaded_by_email TEXT NOT NULL DEFAULT '',
  uploaded_by_name TEXT NOT NULL DEFAULT '',
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  published_by_email TEXT NOT NULL DEFAULT '',
  published_by_name TEXT NOT NULL DEFAULT '',
  published_at TIMESTAMPTZ NULL,
  withdrawn_by_email TEXT NOT NULL DEFAULT '',
  withdrawn_at TIMESTAMPTZ NULL,
  withdraw_reason TEXT NOT NULL DEFAULT '',
  raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_outstanding_one_latest_published
  ON public.outstanding_report_versions (is_latest_published)
  WHERE is_latest_published = TRUE;
CREATE INDEX IF NOT EXISTS idx_outstanding_reports_status
  ON public.outstanding_report_versions (publication_status, version_number DESC);
CREATE INDEX IF NOT EXISTS idx_outstanding_reports_uploaded_at
  ON public.outstanding_report_versions (uploaded_at DESC);

-- 3. Normalized Customer-Linked Outstanding Invoice Ledger Rows
CREATE TABLE IF NOT EXISTS public.outstanding_invoices (
  id TEXT PRIMARY KEY,
  report_version_id TEXT NOT NULL REFERENCES public.outstanding_report_versions(id) ON DELETE CASCADE,
  row_index INTEGER NOT NULL DEFAULT 0,
  month_group_label TEXT NOT NULL DEFAULT '',
  month_group_date DATE NULL,
  dealer_id TEXT NOT NULL DEFAULT '',
  customer_code TEXT NOT NULL DEFAULT '',
  customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  source_customer_name TEXT NOT NULL,
  matched_customer_account_id TEXT NOT NULL DEFAULT '',
  region_code TEXT NOT NULL DEFAULT '',
  assigned_sales_exec_uid TEXT NOT NULL DEFAULT '',
  assigned_sales_exec_email TEXT NOT NULL DEFAULT '',
  assigned_sales_exec_name TEXT NOT NULL DEFAULT '',
  assigned_asm_name TEXT NOT NULL DEFAULT '',
  assigned_asm_email TEXT NOT NULL DEFAULT '',
  match_status TEXT NOT NULL DEFAULT 'unmatched'
    CHECK (match_status IN ('matched', 'unmatched', 'ambiguous')),
  match_method TEXT NOT NULL DEFAULT 'unmatched'
    CHECK (match_method IN ('dealer_id', 'customer_code', 'admin_mapping', 'exact_unique_name', 'unmatched')),
  invoice_number TEXT NOT NULL,
  invoice_date DATE NULL,
  invoice_date_raw TEXT NOT NULL DEFAULT '',
  delivery_date DATE NULL,
  delivery_date_raw TEXT NOT NULL DEFAULT '',
  pending_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  collection_date_given_by_sales_team TEXT NOT NULL DEFAULT '',
  due_date DATE NULL,
  due_date_raw TEXT NOT NULL DEFAULT '',
  days_from_delivery_date INTEGER NULL,
  credit_period_days INTEGER NULL,
  sales_person TEXT NOT NULL DEFAULT '',
  remarks TEXT NOT NULL DEFAULT '',
  collected_amount NUMERIC(18, 2) NULL,
  difference_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  computed_status TEXT NOT NULL DEFAULT 'Current'
    CHECK (computed_status IN ('Current', 'Overdue', 'Paid', 'Credit Balance')),
  overdue_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  raw_row JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (report_version_id, invoice_number)
);

CREATE INDEX IF NOT EXISTS idx_outstanding_inv_version_cust
  ON public.outstanding_invoices (report_version_id, customer_code);
CREATE INDEX IF NOT EXISTS idx_outstanding_inv_dealer
  ON public.outstanding_invoices (dealer_id, invoice_number);
CREATE INDEX IF NOT EXISTS idx_outstanding_inv_customer_id
  ON public.outstanding_invoices (customer_id, invoice_date DESC);
CREATE INDEX IF NOT EXISTS idx_outstanding_inv_due_date
  ON public.outstanding_invoices (report_version_id, due_date);
CREATE INDEX IF NOT EXISTS idx_outstanding_inv_region
  ON public.outstanding_invoices (report_version_id, region_code);

-- 4. Admin-Verified Customer Name / Source Code -> Dealer ID Mappings
CREATE TABLE IF NOT EXISTS public.outstanding_customer_mappings (
  id TEXT PRIMARY KEY,
  source_customer_name TEXT NOT NULL,
  normalized_source_name TEXT NOT NULL UNIQUE,
  dealer_id TEXT NOT NULL,
  customer_code TEXT NOT NULL,
  customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  verified_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  verified_by_email TEXT NOT NULL DEFAULT '',
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outstanding_cust_map_code
  ON public.outstanding_customer_mappings (customer_code, is_active);

-- 5. Import Validation Issues (Duplicates, Unmatched Customers, Date/Amount/Reconciliation Errors)
CREATE TABLE IF NOT EXISTS public.outstanding_import_issues (
  id TEXT PRIMARY KEY,
  report_version_id TEXT NOT NULL REFERENCES public.outstanding_report_versions(id) ON DELETE CASCADE,
  row_index INTEGER NOT NULL DEFAULT 0,
  issue_type TEXT NOT NULL CHECK (
    issue_type IN (
      'schema_error',
      'missing_field',
      'duplicate_invoice',
      'unmatched_customer',
      'ambiguous_customer',
      'invalid_amount',
      'invalid_date',
      'reconciliation_mismatch'
    )
  ),
  severity TEXT NOT NULL CHECK (severity IN ('error', 'warning')),
  invoice_number TEXT NOT NULL DEFAULT '',
  source_customer_name TEXT NOT NULL DEFAULT '',
  field_name TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL,
  resolved BOOLEAN NOT NULL DEFAULT FALSE,
  resolution_notes TEXT NOT NULL DEFAULT '',
  raw_row JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outstanding_issues_version
  ON public.outstanding_import_issues (report_version_id, severity, resolved);

-- 6. Immutable Outstanding Audit Trail
CREATE TABLE IF NOT EXISTS public.outstanding_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('internal', 'customer', 'system')),
  actor_user_id TEXT NOT NULL DEFAULT '',
  actor_email TEXT NOT NULL DEFAULT '',
  actor_role TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL CHECK (
    action IN (
      'SCHEMA_VERSION_CREATED',
      'SCHEMA_VERSION_UPDATED',
      'SCHEMA_VERSION_APPROVED',
      'REPORT_UPLOADED',
      'REPORT_VALIDATED',
      'REPORT_REJECTED',
      'REPORT_PUBLISHED',
      'REPORT_WITHDRAWN',
      'CUSTOMER_MAPPING_CREATED',
      'CUSTOMER_MAPPING_UPDATED',
      'ADMIN_OUTSTANDING_VIEWED',
      'CUSTOMER_OUTSTANDING_VIEWED'
    )
  ),
  report_version_id TEXT NOT NULL DEFAULT '',
  schema_version TEXT NOT NULL DEFAULT '',
  target_customer_code TEXT NOT NULL DEFAULT '',
  ip_address TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outstanding_audit_occurred
  ON public.outstanding_audit_logs (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_outstanding_audit_version
  ON public.outstanding_audit_logs (report_version_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_outstanding_audit_customer
  ON public.outstanding_audit_logs (target_customer_code, occurred_at DESC);

CREATE OR REPLACE FUNCTION public.prevent_outstanding_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Outstanding financial audit logs are immutable and cannot be modified or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_outstanding_audit_immutable ON public.outstanding_audit_logs;
CREATE TRIGGER trg_outstanding_audit_immutable
  BEFORE UPDATE OR DELETE ON public.outstanding_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_outstanding_audit_mutation();

-- ----------------------------------------------------------------------------
-- Seed Initial Authoritative Schema Versions (Non-destructive ON CONFLICT DO NOTHING)
-- ----------------------------------------------------------------------------
INSERT INTO public.outstanding_schema_versions (
  schema_version,
  format_id,
  format_name,
  module_name,
  source_template,
  sheet_name,
  status,
  is_default,
  schema_definition,
  compatibility_notes,
  created_by_email
) VALUES (
  'TOTAL_RECEIVABLE_V1',
  'TOTAL_RECEIVABLE_V1',
  'Total Receivable Report',
  'Finance / Sales Receivable',
  'Receivable_Format.xlsx',
  'Total Receivable',
  'pending_verification',
  TRUE,
  '{"formatId":"TOTAL_RECEIVABLE_V1","requiredRowFields":["customerName","invoiceNumber","pendingAmount"],"optionalRowFields":["invoiceDate","deliveryDate","collectionDateGivenBySalesTeam","dueDate","daysFromDeliveryDate","creditPeriodDays","salesPerson","remarks","collectedAmount","difference","dealerId","customerCode"]}'::jsonb,
  '[
    {"code":"MISSING_DEALER_ID","severity":"warning","summary":"Template dataTable.columns defines customerName (Col B) without dealerId / customerCode; admin customer mapping table bridges unmatched or duplicate names."},
    {"code":"MISSING_CUSTOMER_CREDIT_TERMS","severity":"info","summary":"Existing Customer Master lacks creditPeriodDays; per-invoice creditPeriodDays is persisted on outstanding_invoices."},
    {"code":"PENDING_VERIFICATION_RULES","severity":"info","summary":"6 open questions from Receivable_Format.xlsx remain flagged for Sales Admin verification (To Be Received formula, Ageing bucket basis, Month grouping date, SE split, external delivery/collection sources)."}
  ]'::jsonb,
  'system'
) ON CONFLICT (schema_version) DO NOTHING;

-- ----------------------------------------------------------------------------
-- Row-Level Security (RLS) & Strict Access Isolation
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
  outstanding_tables TEXT[] := ARRAY[
    'outstanding_schema_versions',
    'outstanding_report_versions',
    'outstanding_invoices',
    'outstanding_customer_mappings',
    'outstanding_import_issues',
    'outstanding_audit_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY outstanding_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon;', tbl);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO authenticated;', tbl);
  END LOOP;
END;
$$;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.outstanding_audit_logs FROM anon, authenticated;

-- Published report headers readable by authenticated portal customers (latest/published) and authorized internal staff
DROP POLICY IF EXISTS outstanding_reports_select ON public.outstanding_report_versions;
CREATE POLICY outstanding_reports_select
  ON public.outstanding_report_versions
  FOR SELECT
  TO authenticated
  USING (
    public.is_superuser()
    OR public.has_app_role('manager')
    OR (
      publication_status = 'published'
      AND (
        public.current_customer_id() IS NOT NULL
        OR public.has_app_role('asm')
        OR public.has_app_role('operator')
      )
    )
  );

-- Invoices strictly isolated: customer sees ONLY own published invoices; ASMs/SEs scoped via can_access_customer / region
DROP POLICY IF EXISTS outstanding_invoices_select ON public.outstanding_invoices;
CREATE POLICY outstanding_invoices_select
  ON public.outstanding_invoices
  FOR SELECT
  TO authenticated
  USING (
    public.is_superuser()
    OR public.has_app_role('manager')
    OR (
      EXISTS (
        SELECT 1
        FROM public.outstanding_report_versions rv
        WHERE rv.id = report_version_id
          AND rv.publication_status = 'published'
      )
      AND (
        (
          public.current_customer_id() IS NOT NULL
          AND (
            customer_id = public.current_customer_id()
            OR customer_code = (
              SELECT c.dealer_id FROM public.customers c WHERE c.id = public.current_customer_id() LIMIT 1
            )
          )
        )
        OR (
          customer_id IS NOT NULL
          AND public.can_access_customer(customer_id)
        )
        OR (
          customer_id IS NULL
          AND region_code <> ''
          AND public.has_region_access(region_code)
          AND public.has_app_role('asm')
        )
      )
    )
  );

-- Schema versions, mappings, issues, and audit logs restricted to Super User and Manager
DROP POLICY IF EXISTS outstanding_schema_select ON public.outstanding_schema_versions;
CREATE POLICY outstanding_schema_select
  ON public.outstanding_schema_versions
  FOR SELECT
  TO authenticated
  USING (public.is_superuser() OR public.has_app_role('manager'));

DROP POLICY IF EXISTS outstanding_mappings_select ON public.outstanding_customer_mappings;
CREATE POLICY outstanding_mappings_select
  ON public.outstanding_customer_mappings
  FOR SELECT
  TO authenticated
  USING (public.is_superuser() OR public.has_app_role('manager'));

DROP POLICY IF EXISTS outstanding_issues_select ON public.outstanding_import_issues;
CREATE POLICY outstanding_issues_select
  ON public.outstanding_import_issues
  FOR SELECT
  TO authenticated
  USING (public.is_superuser() OR public.has_app_role('manager'));

DROP POLICY IF EXISTS outstanding_audit_select ON public.outstanding_audit_logs;
CREATE POLICY outstanding_audit_select
  ON public.outstanding_audit_logs
  FOR SELECT
  TO authenticated
  USING (public.is_superuser() OR public.has_app_role('manager'));
