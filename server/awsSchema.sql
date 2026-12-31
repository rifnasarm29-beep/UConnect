-- UConnect Enterprise OMS — Amazon RDS PostgreSQL Schema
-- Keeps full parity with all 15 operational collections + Customer Portal state.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'viewer',
  account_status TEXT NOT NULL DEFAULT 'active',
  two_factor_verified BOOLEAN NOT NULL DEFAULT FALSE,
  auth_method TEXT NOT NULL DEFAULT 'EMAIL' CHECK (auth_method IN ('EMAIL', 'AUTHENTICATOR')),
  password_hash TEXT NOT NULL DEFAULT '',
  totp_secret_enc TEXT NULL,
  recovery_codes_hashes JSONB NOT NULL DEFAULT '[]'::jsonb,
  auth_method_changed_at TIMESTAMPTZ NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_method TEXT NOT NULL DEFAULT 'EMAIL';
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret_enc TEXT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_codes_hashes JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_method_changed_at TIMESTAMPTZ NULL;
CREATE INDEX IF NOT EXISTS idx_users_email ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_username ON users (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);

CREATE TABLE IF NOT EXISTS item_master (
  id TEXT PRIMARY KEY,
  item_code TEXT NOT NULL DEFAULT '',
  item_series TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_item_master_code ON item_master (item_code);
CREATE INDEX IF NOT EXISTS idx_item_master_series ON item_master (item_series, is_active);

CREATE TABLE IF NOT EXISTS item_import_history (
  id TEXT PRIMARY KEY,
  import_ref_number TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS item_code_conversions (
  id TEXT PRIMARY KEY,
  other_item_code TEXT NOT NULL DEFAULT '',
  ultra_item_code TEXT NOT NULL DEFAULT '',
  item_series TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_conversions_other_code ON item_code_conversions (other_item_code);

CREATE TABLE IF NOT EXISTS item_conversion_import_history (
  id TEXT PRIMARY KEY,
  import_ref_number TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_master (
  id TEXT PRIMARY KEY,
  customer_code TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_customer_master_code ON customer_master (customer_code);
CREATE INDEX IF NOT EXISTS idx_customer_master_created_by ON customer_master (created_by);

CREATE TABLE IF NOT EXISTS customer_import_history (
  id TEXT PRIMARY KEY,
  import_ref_number TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS series_counters (
  id TEXT PRIMARY KEY,
  series_code TEXT NOT NULL DEFAULT '',
  last_number INTEGER NOT NULL DEFAULT 0,
  year INTEGER NOT NULL DEFAULT 2026,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_number TEXT NOT NULL DEFAULT '',
  series TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  created_by TEXT NOT NULL DEFAULT '',
  customer_code TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_orders_created_by ON orders (created_by, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_number ON orders (order_number);

CREATE TABLE IF NOT EXISTS order_items (
  order_id TEXT NOT NULL,
  id TEXT NOT NULL,
  line_number INTEGER NOT NULL DEFAULT 0,
  item_code TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (order_id, id)
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items (order_id, line_number);

CREATE TABLE IF NOT EXISTS stock_balances (
  id TEXT PRIMARY KEY,
  item_code TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_stock_balances_code ON stock_balances (item_code);

CREATE TABLE IF NOT EXISTS stock_items (
  id TEXT PRIMARY KEY,
  grade TEXT NOT NULL DEFAULT '',
  normalized_name TEXT NOT NULL DEFAULT '',
  linked_item_code TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_stock_items_grade ON stock_items (grade, normalized_name);

CREATE TABLE IF NOT EXISTS stock_movements (
  id TEXT PRIMARY KEY,
  item_code TEXT NOT NULL DEFAULT '',
  movement_type TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_stock_movements_created ON stock_movements (created_at DESC);

CREATE TABLE IF NOT EXISTS stock_upload_history (
  id TEXT PRIMARY KEY,
  upload_ref_number TEXT NOT NULL DEFAULT '',
  grade TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_uid TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs (actor_uid, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS health_checks (
  id TEXT PRIMARY KEY,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS portal_store (
  state_key TEXT PRIMARY KEY,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- Server-only Authentication Security, OTP, Recovery & Immutable Audit Tables
-- Never exposed via the generic /api/db/* data gateway.
-- ============================================================================

CREATE TABLE IF NOT EXISTS user_security_status (
  user_id TEXT PRIMARY KEY,
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ NULL,
  token_version INTEGER NOT NULL DEFAULT 1,
  sessions_invalidated_at TIMESTAMPTZ NULL,
  last_login_at TIMESTAMPTZ NULL,
  last_password_changed_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auth_otp_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('login_2fa', 'password_reset')),
  otp_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  resend_available_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_auth_otp_user_purpose ON auth_otp_sessions (user_id, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_otp_expires ON auth_otp_sessions (expires_at);

CREATE TABLE IF NOT EXISTS password_recovery_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NULL,
  identifier TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  otp_session_id TEXT NULL,
  reset_proof_hash TEXT NULL,
  proof_expires_at TIMESTAMPTZ NULL,
  verified_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  status TEXT NOT NULL DEFAULT 'initiated' CHECK (status IN ('initiated', 'otp_verified', 'completed', 'invalidated', 'expired')),
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pwd_recovery_user ON password_recovery_requests (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS auth_pending_signups (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT 'Operations',
  phone TEXT NOT NULL DEFAULT '',
  requested_role TEXT NOT NULL DEFAULT 'viewer',
  auth_method TEXT NOT NULL CHECK (auth_method IN ('EMAIL', 'AUTHENTICATOR')),
  password_hash TEXT NOT NULL DEFAULT '',
  otp_hash TEXT NOT NULL DEFAULT '',
  totp_secret_enc TEXT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  resend_available_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_auth_pending_signups_email ON auth_pending_signups (LOWER(email), created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_pending_signups_expires ON auth_pending_signups (expires_at);

CREATE TABLE IF NOT EXISTS auth_method_change_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  from_method TEXT NOT NULL CHECK (from_method IN ('EMAIL', 'AUTHENTICATOR')),
  to_method TEXT NOT NULL CHECK (to_method IN ('EMAIL', 'AUTHENTICATOR')),
  new_password_hash TEXT NOT NULL DEFAULT '',
  new_totp_secret_enc TEXT NULL,
  otp_hash TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  resend_available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_auth_method_change_user ON auth_method_change_requests (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS auth_audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT '',
  user_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  auth_method TEXT NOT NULL DEFAULT '',
  activity_type TEXT NOT NULL,
  activity_status TEXT NOT NULL CHECK (activity_status IN ('Success', 'Failed')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip_address TEXT NOT NULL DEFAULT '',
  device_browser TEXT NOT NULL DEFAULT '',
  remarks TEXT NOT NULL DEFAULT ''
);
ALTER TABLE auth_audit_logs ADD COLUMN IF NOT EXISTS auth_method TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_auth_audit_occurred ON auth_audit_logs (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_audit_user ON auth_audit_logs (user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_audit_type_status ON auth_audit_logs (activity_type, activity_status);

-- ============================================================================
-- Customer Outstanding Report Integration & Schema Version Control Tables
-- Never exposed via the generic /api/db/* data gateway.
-- ============================================================================

CREATE TABLE IF NOT EXISTS outstanding_schema_versions (
  id TEXT PRIMARY KEY,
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
  approved_by_email TEXT NOT NULL DEFAULT '',
  approved_at TIMESTAMPTZ NULL,
  created_by_email TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outstanding_report_versions (
  id TEXT PRIMARY KEY,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  schema_version TEXT NOT NULL,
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
  total_rows INTEGER NOT NULL DEFAULT 0,
  matched_rows INTEGER NOT NULL DEFAULT 0,
  unmatched_rows INTEGER NOT NULL DEFAULT 0,
  duplicate_invoice_count INTEGER NOT NULL DEFAULT 0,
  invalid_row_count INTEGER NOT NULL DEFAULT 0,
  total_pending_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  total_collected_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  total_difference_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  uploaded_by_uid TEXT NOT NULL DEFAULT '',
  uploaded_by_email TEXT NOT NULL DEFAULT '',
  uploaded_by_name TEXT NOT NULL DEFAULT '',
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_by_uid TEXT NOT NULL DEFAULT '',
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
  ON outstanding_report_versions (is_latest_published)
  WHERE is_latest_published = TRUE;
CREATE INDEX IF NOT EXISTS idx_outstanding_reports_status
  ON outstanding_report_versions (publication_status, version_number DESC);

CREATE TABLE IF NOT EXISTS outstanding_invoices (
  id TEXT PRIMARY KEY,
  report_version_id TEXT NOT NULL REFERENCES outstanding_report_versions(id) ON DELETE CASCADE,
  row_index INTEGER NOT NULL DEFAULT 0,
  month_group_label TEXT NOT NULL DEFAULT '',
  month_group_date DATE NULL,
  dealer_id TEXT NOT NULL DEFAULT '',
  customer_code TEXT NOT NULL DEFAULT '',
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
  ON outstanding_invoices (report_version_id, customer_code);
CREATE INDEX IF NOT EXISTS idx_outstanding_inv_dealer
  ON outstanding_invoices (dealer_id, invoice_number);
CREATE INDEX IF NOT EXISTS idx_outstanding_inv_due_date
  ON outstanding_invoices (report_version_id, due_date);
CREATE INDEX IF NOT EXISTS idx_outstanding_inv_region
  ON outstanding_invoices (report_version_id, region_code);

CREATE TABLE IF NOT EXISTS outstanding_customer_mappings (
  id TEXT PRIMARY KEY,
  source_customer_name TEXT NOT NULL,
  normalized_source_name TEXT NOT NULL UNIQUE,
  dealer_id TEXT NOT NULL,
  customer_code TEXT NOT NULL,
  customer_name TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  verified_by_email TEXT NOT NULL DEFAULT '',
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_outstanding_cust_map_code
  ON outstanding_customer_mappings (customer_code, is_active);

CREATE TABLE IF NOT EXISTS outstanding_import_issues (
  id TEXT PRIMARY KEY,
  report_version_id TEXT NOT NULL REFERENCES outstanding_report_versions(id) ON DELETE CASCADE,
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
  ON outstanding_import_issues (report_version_id, severity, resolved);

CREATE TABLE IF NOT EXISTS outstanding_audit_logs (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('internal', 'customer', 'system')),
  actor_user_id TEXT NOT NULL DEFAULT '',
  actor_email TEXT NOT NULL DEFAULT '',
  actor_role TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  report_version_id TEXT NOT NULL DEFAULT '',
  schema_version TEXT NOT NULL DEFAULT '',
  target_customer_code TEXT NOT NULL DEFAULT '',
  ip_address TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_outstanding_audit_occurred
  ON outstanding_audit_logs (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_outstanding_audit_version
  ON outstanding_audit_logs (report_version_id, occurred_at DESC);

CREATE OR REPLACE FUNCTION prevent_outstanding_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Outstanding audit logs are immutable and cannot be updated or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_outstanding_audit_logs_immutable ON outstanding_audit_logs;
CREATE TRIGGER trg_outstanding_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON outstanding_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION prevent_outstanding_audit_mutation();

