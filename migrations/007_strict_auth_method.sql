-- ============================================================================
-- Migration 007: Strict Single-Method Authentication (EMAIL vs AUTHENTICATOR)
-- Target: AWS Amplify Gen 3 Managed Serverless PostgreSQL 17
-- Enforces permanent per-account primary auth_method ENUM('EMAIL','AUTHENTICATOR'),
-- staged pending signups (account created ONLY after verification),
-- and re-authenticated auth_method change requests.
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'auth_method_enum'
  ) THEN
    CREATE TYPE public.auth_method_enum AS ENUM ('EMAIL', 'AUTHENTICATOR');
  END IF;
END;
$$;

-- Extend public.users with permanent single primary auth_method and credential storage
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS auth_method public.auth_method_enum NOT NULL DEFAULT 'EMAIL',
  ADD COLUMN IF NOT EXISTS username TEXT NULL,
  ADD COLUMN IF NOT EXISTS password_hash TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS totp_secret_enc TEXT NULL,
  ADD COLUMN IF NOT EXISTS recovery_codes_hashes JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS auth_method_changed_at TIMESTAMPTZ NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_unique_lower
  ON public.users (LOWER(username))
  WHERE username IS NOT NULL AND BTRIM(username) <> '';

-- Prevent direct or casual updates to auth_method unless authorized by backend flow
CREATE OR REPLACE FUNCTION public.protect_user_auth_method()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.auth_method IS DISTINCT FROM OLD.auth_method THEN
    IF current_setting('app.allow_auth_method_change', true) IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'auth_method cannot be changed directly; use the authenticated Change Authentication Method flow.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_auth_method ON public.users;
CREATE TRIGGER trg_protect_auth_method
  BEFORE UPDATE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_user_auth_method();

-- Staged pending signups: user record in public.users is created ONLY after verification completes
CREATE TABLE IF NOT EXISTS public.auth_pending_signups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  username TEXT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT 'Operations',
  phone TEXT NOT NULL DEFAULT '',
  requested_role TEXT NOT NULL DEFAULT 'viewer',
  auth_method public.auth_method_enum NOT NULL,
  password_hash TEXT NOT NULL DEFAULT '',
  otp_hash TEXT NOT NULL DEFAULT '',
  totp_secret_enc TEXT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  resend_available_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_pending_signups_email
  ON public.auth_pending_signups (LOWER(email), created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_pending_signups_expires
  ON public.auth_pending_signups (expires_at);

-- Explicit, re-authenticated auth_method switch workflow table
CREATE TABLE IF NOT EXISTS public.auth_method_change_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  from_method public.auth_method_enum NOT NULL,
  to_method public.auth_method_enum NOT NULL,
  new_password_hash TEXT NOT NULL DEFAULT '',
  new_totp_secret_enc TEXT NULL,
  otp_hash TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  resend_available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_auth_method_change_distinct CHECK (from_method <> to_method)
);

CREATE INDEX IF NOT EXISTS idx_auth_method_change_user
  ON public.auth_method_change_requests (user_id, created_at DESC);

-- Extend auth_audit_logs with auth_method tracking and strict auth activity types
ALTER TABLE public.auth_audit_logs
  ADD COLUMN IF NOT EXISTS auth_method TEXT NOT NULL DEFAULT '';

DO $$
DECLARE
  c_name TEXT;
BEGIN
  FOR c_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.auth_audit_logs'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%activity_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.auth_audit_logs DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;
END;
$$;

ALTER TABLE public.auth_audit_logs
  ADD CONSTRAINT auth_audit_logs_activity_type_check CHECK (
    activity_type IN (
      'LOGIN_SUCCESS',
      'LOGIN_FAILED',
      'LOGIN_METHOD_MISMATCH',
      'SIGNUP_SUCCESS',
      'SIGNUP_FAILED',
      'OTP_GENERATED',
      'OTP_VERIFIED',
      'OTP_INCORRECT',
      'OTP_EXPIRED',
      'OTP_RESENT',
      'FORGOT_PASSWORD_INITIATED',
      'PASSWORD_RESET_COMPLETED',
      'PASSWORD_RESET_FAILED',
      'ACCOUNT_LOCKED',
      'SESSIONS_INVALIDATED',
      'AUTH_METHOD_CHANGED',
      'TOTP_RECOVERY_REBOUND'
    )
  );

-- ----------------------------------------------------------------------------
-- Row-Level Security (RLS) & Least-Privilege Grants for new tables
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
  new_auth_tables TEXT[] := ARRAY[
    'auth_pending_signups',
    'auth_method_change_requests'
  ];
BEGIN
  FOREACH tbl IN ARRAY new_auth_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', tbl);
  END LOOP;
END;
$$;
