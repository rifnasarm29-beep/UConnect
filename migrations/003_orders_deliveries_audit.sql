-- ============================================================================
-- Migration 003: Sales Orders (PR/NB Continuous Numbering), Deliveries & Audit
-- Target: AWS Amplify Gen 3 Managed Serverless PostgreSQL 17
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Concurrency-Safe Continuous Order Series Counters (PR / NB)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_series_counters (
  series_code TEXT NOT NULL CHECK (series_code IN ('PR', 'NB')),
  counter_year INTEGER NOT NULL CHECK (counter_year >= 2024),
  last_number INTEGER NOT NULL DEFAULT 0 CHECK (last_number >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (series_code, counter_year)
);

INSERT INTO public.order_series_counters (series_code, counter_year, last_number)
VALUES
  ('PR', EXTRACT(YEAR FROM CURRENT_DATE)::INTEGER, 0),
  ('NB', EXTRACT(YEAR FROM CURRENT_DATE)::INTEGER, 0)
ON CONFLICT (series_code, counter_year) DO NOTHING;

-- ----------------------------------------------------------------------------
-- Sales Orders & Line Items
-- Allows saving orders even when requested quantity exceeds available stock.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sales_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_number TEXT NOT NULL UNIQUE,
  series_code TEXT NOT NULL CHECK (series_code IN ('PR', 'NB')),
  sequence_year INTEGER NOT NULL,
  sequence_number INTEGER NOT NULL,
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  customer_code TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  region_code TEXT NOT NULL REFERENCES public.regions(code),
  cluster_name TEXT NOT NULL DEFAULT '',
  sales_executive_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  sales_executive_name TEXT NOT NULL DEFAULT '',
  order_date DATE NOT NULL DEFAULT CURRENT_DATE,
  requested_delivery_date DATE,
  discount_percentage NUMERIC(6, 2) NOT NULL DEFAULT 0
    CHECK (discount_percentage >= 0 AND discount_percentage <= 100),
  total_quantity NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (total_quantity >= 0),
  total_weight_kg NUMERIC(14, 4) NOT NULL DEFAULT 0 CHECK (total_weight_kg >= 0),
  line_item_count INTEGER NOT NULL DEFAULT 0,
  exceeds_available_stock BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN (
      'draft',
      'submitted',
      'confirmed_pending_admin',
      'sales_admin_confirmed',
      'processing',
      'ready_for_delivery',
      'dispatched',
      'delivered',
      'cancelled'
    )),
  is_locked BOOLEAN NOT NULL DEFAULT FALSE,
  priority TEXT NOT NULL DEFAULT 'standard'
    CHECK (priority IN ('standard', 'express', 'urgent')),
  special_tag TEXT NOT NULL DEFAULT '',
  narration TEXT NOT NULL DEFAULT '',
  remarks TEXT NOT NULL DEFAULT '',
  created_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_by_email TEXT NOT NULL DEFAULT '',
  source_channel TEXT NOT NULL DEFAULT 'internal'
    CHECK (source_channel IN ('internal', 'customer_portal')),
  is_super_user_test BOOLEAN NOT NULL DEFAULT FALSE,
  pdf_generated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (series_code, sequence_year, sequence_number)
);

CREATE INDEX IF NOT EXISTS idx_sales_orders_customer ON public.sales_orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_orders_region ON public.sales_orders (region_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_orders_exec ON public.sales_orders (sales_executive_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_orders_status ON public.sales_orders (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_orders_series ON public.sales_orders (series_code, order_date DESC);

CREATE TABLE IF NOT EXISTS public.sales_order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.sales_orders(id) ON DELETE CASCADE,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  item_id UUID REFERENCES public.items(id) ON DELETE SET NULL,
  item_code TEXT NOT NULL,
  item_name TEXT NOT NULL,
  source_other_item_code TEXT,
  unit_of_measurement TEXT NOT NULL DEFAULT 'PCS',
  quantity NUMERIC(14, 2) NOT NULL CHECK (quantity > 0),
  approved_quantity NUMERIC(14, 2),
  master_weight_kg NUMERIC(14, 4) NOT NULL DEFAULT 0 CHECK (master_weight_kg >= 0),
  total_weight_kg NUMERIC(14, 4) NOT NULL DEFAULT 0 CHECK (total_weight_kg >= 0),
  available_stock_snapshot NUMERIC(14, 2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, line_number)
);

CREATE INDEX IF NOT EXISTS idx_sales_order_items_order ON public.sales_order_items (order_id, line_number);
CREATE INDEX IF NOT EXISTS idx_sales_order_items_code ON public.sales_order_items (item_code);

CREATE TABLE IF NOT EXISTS public.sales_order_status_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.sales_orders(id) ON DELETE CASCADE,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  remarks TEXT NOT NULL DEFAULT '',
  changed_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  changed_by_email TEXT NOT NULL DEFAULT '',
  changed_by_role TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_status_hist_order ON public.sales_order_status_history (order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.sales_order_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.sales_orders(id) ON DELETE CASCADE,
  approval_stage TEXT NOT NULL CHECK (approval_stage IN ('sales_executive', 'sales_admin', 'super_admin')),
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected', 'pending')),
  remarks TEXT NOT NULL DEFAULT '',
  decided_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  decided_by_email TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_approvals_order ON public.sales_order_approvals (order_id, decided_at DESC);

-- ----------------------------------------------------------------------------
-- Delivery Management
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_number TEXT NOT NULL UNIQUE,
  order_id UUID NOT NULL REFERENCES public.sales_orders(id) ON DELETE RESTRICT,
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  region_code TEXT NOT NULL REFERENCES public.regions(code),
  scheduled_date DATE,
  dispatched_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  vehicle_no TEXT NOT NULL DEFAULT '',
  driver_name TEXT NOT NULL DEFAULT '',
  driver_phone TEXT NOT NULL DEFAULT '',
  delivery_address TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'scheduled', 'dispatched', 'in_transit', 'delivered', 'failed', 'cancelled')),
  remarks TEXT NOT NULL DEFAULT '',
  updated_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_deliveries_order ON public.deliveries (order_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_customer ON public.deliveries (customer_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_region ON public.deliveries (region_code, status);

CREATE TABLE IF NOT EXISTS public.delivery_status_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id UUID NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  remarks TEXT NOT NULL DEFAULT '',
  changed_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  changed_by_email TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_delivery_status_hist_delivery ON public.delivery_status_history (delivery_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- Audit, Notifications & System Management
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.activity_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  actor_auth_id TEXT NOT NULL DEFAULT '',
  actor_email TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  region_code TEXT,
  summary TEXT NOT NULL,
  previous_value JSONB,
  updated_value JSONB,
  ip_address TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON public.activity_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_actor ON public.activity_logs (actor_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_target ON public.activity_logs (target_type, target_id);

CREATE TABLE IF NOT EXISTS public.system_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value JSONB NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  updated_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.system_settings (setting_key, setting_value, description) VALUES
  ('portal_security', '{"portalEnabled":true,"requireManualCustomerApproval":true,"idleTimeoutMinutes":30,"maxLoginAttempts":5,"otpExpiryMinutes":10}'::jsonb, 'Customer Portal login and OTP rules.'),
  ('order_numbering', '{"allowExceedStock":true,"enableStockReservation":false,"series":["PR","NB"]}'::jsonb, 'Sales order numbering and stock policy.')
ON CONFLICT (setting_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.email_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  purpose TEXT NOT NULL
    CHECK (purpose IN ('order_confirmation', 'otp_login', 'password_reset', 'activation_invite', 'delivery_update', 'other')),
  related_order_id UUID REFERENCES public.sales_orders(id) ON DELETE SET NULL,
  delivery_status TEXT NOT NULL DEFAULT 'queued'
    CHECK (delivery_status IN ('queued', 'sent', 'failed', 'skipped_no_smtp')),
  provider_message_id TEXT,
  error_message TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_logs_created ON public.email_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_logs_order ON public.email_logs (related_order_id);

CREATE TABLE IF NOT EXISTS public.notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  audience TEXT NOT NULL CHECK (audience IN ('customer', 'internal')),
  customer_id UUID REFERENCES public.customers(id) ON DELETE CASCADE,
  region_code TEXT REFERENCES public.regions(code),
  target_user_id UUID REFERENCES public.users(id) ON DELETE CASCADE,
  notification_type TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  related_ref TEXT,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_customer ON public.notifications (customer_id, is_read, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON public.notifications (target_user_id, is_read, created_at DESC);

CREATE TABLE IF NOT EXISTS public.security_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('customer', 'internal', 'anonymous')),
  actor_id TEXT NOT NULL DEFAULT '',
  actor_label TEXT NOT NULL DEFAULT '',
  ip_address TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_security_logs_created ON public.security_logs (created_at DESC);
