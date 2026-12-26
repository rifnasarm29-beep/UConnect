-- ============================================================================
-- Migration 001: Core Organisation, Regions (R1-R7), Users, Roles & Permissions
-- Target: AWS Amplify Gen 3 Managed Serverless PostgreSQL 17
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- Sales Organisation: Regions (7 fixed regions preserved)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.regions (
  code TEXT PRIMARY KEY CHECK (code IN ('R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7')),
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.regions (code, name) VALUES
  ('R1', 'Region 1'),
  ('R2', 'Region 2'),
  ('R3', 'Region 3'),
  ('R4', 'Region 4'),
  ('R5', 'Region 5'),
  ('R6', 'Region 6'),
  ('R7', 'Region 7')
ON CONFLICT (code) DO NOTHING;

-- ----------------------------------------------------------------------------
-- User Management: Users, Roles, Permissions & Assignments
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Links to Better Auth managed user ID returned by auth.uid()
  auth_user_id TEXT UNIQUE,
  employee_no TEXT,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  department TEXT NOT NULL DEFAULT 'Operations',
  phone TEXT NOT NULL DEFAULT '',
  account_status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (account_status IN ('active', 'pending_approval', 'suspended')),
  primary_region TEXT REFERENCES public.regions(code),
  two_factor_verified BOOLEAN NOT NULL DEFAULT FALSE,
  two_factor_method TEXT NOT NULL DEFAULT 'email_otp'
    CHECK (two_factor_method IN ('totp', 'email_otp', 'sms_otp')),
  two_factor_enrolled_at TIMESTAMPTZ,
  verification_method TEXT
    CHECK (verification_method IS NULL OR verification_method IN ('email', 'phone', 'totp')),
  verified_at TIMESTAMPTZ,
  last_controlled_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_email_lower ON public.users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_auth_user_id ON public.users (auth_user_id);
CREATE INDEX IF NOT EXISTS idx_users_status ON public.users (account_status);
CREATE INDEX IF NOT EXISTS idx_users_primary_region ON public.users (primary_region);

CREATE TABLE IF NOT EXISTS public.roles (
  code TEXT PRIMARY KEY
    CHECK (code IN ('super_admin', 'master_user', 'manager', 'asm', 'operator', 'viewer', 'customer')),
  label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_system BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.roles (code, label, description) VALUES
  ('super_admin', 'Super User', 'Full application access across all 7 regions, users, permissions, and audit logs.'),
  ('master_user', 'Master User', 'Manages item master, conversions, customer master, and stock updates.'),
  ('manager', 'Admin (Sales Admin)', 'Administrative access per assigned permissions and regions.'),
  ('asm', 'Area Sales Manager (ASM)', 'Access to assigned sales executives, clusters, customers, and orders.'),
  ('operator', 'Sales Executive', 'Access to assigned regional customers and own sales orders.'),
  ('viewer', 'Other User (Viewer)', 'Read-only access according to assigned permissions.'),
  ('customer', 'Customer Portal Dealer', 'Restricted solely to own dealer account and own sales orders.')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.permissions (
  code TEXT PRIMARY KEY,
  module TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.permissions (code, module, description) VALUES
  ('users.manage', 'users', 'Manage user accounts, roles, statuses, and region assignments.'),
  ('sales_order.access', 'orders', 'Create, view, and update sales orders within authorized scope.'),
  ('sales_order.approve', 'orders', 'Confirm or approve submitted sales orders as Sales Admin.'),
  ('sales_order.delete', 'orders', 'Delete draft or authorized sales orders.'),
  ('customer_master.edit', 'customers', 'Create, edit, and import customer master records.'),
  ('customer_master.view', 'customers', 'View authorized customer master records.'),
  ('item_master.edit', 'items', 'Create, edit, and import item master and conversion records.'),
  ('item_master.view', 'items', 'View item master and conversion records.'),
  ('stock.manage', 'stock', 'Upload and adjust physical stock balances without reservation.'),
  ('stock.view', 'stock', 'View current stock availability.'),
  ('delivery.manage', 'deliveries', 'Create and update delivery tracking records.'),
  ('portal.manage', 'portal', 'Manage Customer Portal dealer onboarding, approvals, and OTP settings.'),
  ('audit.view', 'audit', 'View immutable activity and security logs.'),
  ('settings.manage', 'settings', 'Update system and notification settings.')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.role_permissions (
  role_code TEXT NOT NULL REFERENCES public.roles(code) ON DELETE CASCADE,
  permission_code TEXT NOT NULL REFERENCES public.permissions(code) ON DELETE CASCADE,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (role_code, permission_code)
);

INSERT INTO public.role_permissions (role_code, permission_code) VALUES
  -- Super User: all permissions
  ('super_admin', 'users.manage'),
  ('super_admin', 'sales_order.access'),
  ('super_admin', 'sales_order.approve'),
  ('super_admin', 'sales_order.delete'),
  ('super_admin', 'customer_master.edit'),
  ('super_admin', 'customer_master.view'),
  ('super_admin', 'item_master.edit'),
  ('super_admin', 'item_master.view'),
  ('super_admin', 'stock.manage'),
  ('super_admin', 'stock.view'),
  ('super_admin', 'delivery.manage'),
  ('super_admin', 'portal.manage'),
  ('super_admin', 'audit.view'),
  ('super_admin', 'settings.manage'),
  -- Master User
  ('master_user', 'customer_master.edit'),
  ('master_user', 'customer_master.view'),
  ('master_user', 'item_master.edit'),
  ('master_user', 'item_master.view'),
  ('master_user', 'stock.manage'),
  ('master_user', 'stock.view'),
  ('master_user', 'audit.view'),
  -- Admin (Sales Admin / manager)
  ('manager', 'sales_order.access'),
  ('manager', 'sales_order.approve'),
  ('manager', 'sales_order.delete'),
  ('manager', 'customer_master.view'),
  ('manager', 'item_master.view'),
  ('manager', 'stock.manage'),
  ('manager', 'stock.view'),
  ('manager', 'delivery.manage'),
  ('manager', 'portal.manage'),
  ('manager', 'audit.view'),
  -- Area Sales Manager (ASM)
  ('asm', 'sales_order.access'),
  ('asm', 'customer_master.view'),
  ('asm', 'item_master.view'),
  ('asm', 'stock.view'),
  ('asm', 'delivery.manage'),
  ('asm', 'portal.manage'),
  -- Sales Executive (operator)
  ('operator', 'sales_order.access'),
  ('operator', 'customer_master.view'),
  ('operator', 'item_master.view'),
  ('operator', 'stock.view'),
  ('operator', 'portal.manage'),
  -- Viewer
  ('viewer', 'customer_master.view'),
  ('viewer', 'item_master.view'),
  ('viewer', 'stock.view')
ON CONFLICT (role_code, permission_code) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.user_roles (
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role_code TEXT NOT NULL REFERENCES public.roles(code) ON DELETE RESTRICT,
  assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, role_code)
);

CREATE INDEX IF NOT EXISTS idx_user_roles_role ON public.user_roles (role_code);

CREATE TABLE IF NOT EXISTS public.user_permissions (
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  permission_code TEXT NOT NULL REFERENCES public.permissions(code) ON DELETE CASCADE,
  is_allowed BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, permission_code)
);

CREATE TABLE IF NOT EXISTS public.user_region_assignments (
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  region_code TEXT NOT NULL REFERENCES public.regions(code) ON DELETE RESTRICT,
  assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, region_code)
);

CREATE INDEX IF NOT EXISTS idx_user_regions_region ON public.user_region_assignments (region_code);

CREATE TABLE IF NOT EXISTS public.user_cluster_assignments (
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  region_code TEXT NOT NULL REFERENCES public.regions(code) ON DELETE RESTRICT,
  cluster_name TEXT NOT NULL,
  assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, region_code, cluster_name)
);

CREATE INDEX IF NOT EXISTS idx_user_clusters_lookup ON public.user_cluster_assignments (region_code, cluster_name);

-- ----------------------------------------------------------------------------
-- Sales Organisation Hierarchy: ASMs, Sales Executives & Cluster Assignments
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.area_sales_managers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID UNIQUE REFERENCES public.users(id) ON DELETE SET NULL,
  asm_code TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  region_code TEXT NOT NULL REFERENCES public.regions(code),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.sales_executives (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID UNIQUE REFERENCES public.users(id) ON DELETE SET NULL,
  exec_code TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  region_code TEXT NOT NULL REFERENCES public.regions(code),
  asm_id UUID REFERENCES public.area_sales_managers(id) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sales_execs_asm ON public.sales_executives (asm_id);
CREATE INDEX IF NOT EXISTS idx_sales_execs_region ON public.sales_executives (region_code);

CREATE TABLE IF NOT EXISTS public.cluster_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  region_code TEXT NOT NULL REFERENCES public.regions(code),
  cluster_name TEXT NOT NULL,
  mc_name TEXT NOT NULL DEFAULT '',
  asm_id UUID REFERENCES public.area_sales_managers(id) ON DELETE SET NULL,
  sales_executive_id UUID REFERENCES public.sales_executives(id) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (region_code, cluster_name, sales_executive_id)
);

CREATE INDEX IF NOT EXISTS idx_cluster_assign_region ON public.cluster_assignments (region_code, cluster_name);
CREATE INDEX IF NOT EXISTS idx_cluster_assign_asm ON public.cluster_assignments (asm_id);
CREATE INDEX IF NOT EXISTS idx_cluster_assign_exec ON public.cluster_assignments (sales_executive_id);
