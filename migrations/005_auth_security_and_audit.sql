-- ============================================================================
-- Migration 005: Authentication Security, OTP Sessions, Recovery & Audit Logs
-- Target: AWS Amplify Gen 3 Managed Serverless PostgreSQL 17
-- Preserves all existing user accounts, roles, orders, and operational tables.
-- ============================================================================

-- Per-user security state for lockout enforcement and instant session revocation
CREATE TABLE IF NOT EXISTS public.user_security_status (
  user_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  failed_login_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0),
  locked_until TIMESTAMPTZ NULL,
  token_version INTEGER NOT NULL DEFAULT 1 CHECK (token_version >= 1),
  sessions_invalidated_at TIMESTAMPTZ NULL,
  last_login_at TIMESTAMPTZ NULL,
  last_password_changed_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Server-only hashed OTP verification sessions (never stores plaintext OTP)
CREATE TABLE IF NOT EXISTS public.auth_otp_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('login_2fa', 'password_reset')),
  otp_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  resend_available_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_auth_otp_sessions_user_purpose
  ON public.auth_otp_sessions (user_id, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_otp_sessions_expires
  ON public.auth_otp_sessions (expires_at);

-- Server-only password recovery workflow records (anti-enumeration safe)
CREATE TABLE IF NOT EXISTS public.password_recovery_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  identifier TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  otp_session_id UUID NULL REFERENCES public.auth_otp_sessions(id) ON DELETE SET NULL,
  reset_proof_hash TEXT NULL,
  proof_expires_at TIMESTAMPTZ NULL,
  verified_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  status TEXT NOT NULL DEFAULT 'initiated'
    CHECK (status IN ('initiated', 'otp_verified', 'completed', 'invalidated', 'expired')),
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_password_recovery_requests_user
  ON public.password_recovery_requests (user_id, created_at DESC);

-- Immutable authentication & password recovery audit log (UTC stored, UTC+05:30 displayed)
CREATE TABLE IF NOT EXISTS public.auth_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL DEFAULT '',
  user_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  activity_type TEXT NOT NULL CHECK (
    activity_type IN (
      'LOGIN_SUCCESS',
      'LOGIN_FAILED',
      'OTP_GENERATED',
      'OTP_VERIFIED',
      'OTP_INCORRECT',
      'OTP_EXPIRED',
      'OTP_RESENT',
      'FORGOT_PASSWORD_INITIATED',
      'PASSWORD_RESET_COMPLETED',
      'PASSWORD_RESET_FAILED',
      'ACCOUNT_LOCKED',
      'SESSIONS_INVALIDATED'
    )
  ),
  activity_status TEXT NOT NULL CHECK (activity_status IN ('Success', 'Failed')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip_address TEXT NOT NULL DEFAULT '',
  device_browser TEXT NOT NULL DEFAULT '',
  remarks TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_auth_audit_logs_occurred
  ON public.auth_audit_logs (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_audit_logs_user
  ON public.auth_audit_logs (user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_audit_logs_type_status
  ON public.auth_audit_logs (activity_type, activity_status);

-- Enforce immutability on auth_audit_logs at the database trigger layer
CREATE OR REPLACE FUNCTION public.prevent_auth_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Authentication audit logs are immutable and cannot be updated or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_auth_audit_logs_immutable ON public.auth_audit_logs;
CREATE TRIGGER trg_auth_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.auth_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_auth_audit_mutation();

-- ----------------------------------------------------------------------------
-- Row-Level Security (RLS) & Least-Privilege Grants
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
  auth_tables TEXT[] := ARRAY[
    'user_security_status',
    'auth_otp_sessions',
    'password_recovery_requests',
    'auth_audit_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY auth_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', tbl);
  END LOOP;
END;
$$;

-- Super User read-only access to authentication audit history; never editable/deletable
GRANT SELECT ON TABLE public.auth_audit_logs TO authenticated;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.auth_audit_logs FROM anon, authenticated;

DROP POLICY IF EXISTS auth_audit_logs_superuser_select ON public.auth_audit_logs;
CREATE POLICY auth_audit_logs_superuser_select
  ON public.auth_audit_logs
  FOR SELECT
  TO authenticated
  USING (public.is_superuser());
