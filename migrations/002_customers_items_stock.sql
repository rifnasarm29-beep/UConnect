-- ============================================================================
-- Migration 002: Customers, Items, Item Aliases/Conversions & Stock (No Reserve)
-- Target: AWS Amplify Gen 3 Managed Serverless PostgreSQL 17
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Customer Management
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dealer_id TEXT NOT NULL UNIQUE,
  customer_name TEXT NOT NULL,
  business_name TEXT NOT NULL DEFAULT '',
  region_code TEXT NOT NULL REFERENCES public.regions(code),
  mc TEXT NOT NULL DEFAULT '',
  asm_name TEXT NOT NULL DEFAULT '',
  cluster_name TEXT NOT NULL DEFAULT '',
  tax_id TEXT NOT NULL DEFAULT '',
  -- Links to Better Auth managed user ID for Customer Portal login
  auth_user_id TEXT UNIQUE,
  portal_login_status TEXT NOT NULL DEFAULT 'inactive'
    CHECK (portal_login_status IN ('active', 'inactive')),
  portal_account_status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (portal_account_status IN ('pending_approval', 'active', 'suspended')),
  preferred_verification_method TEXT NOT NULL DEFAULT 'email_otp'
    CHECK (preferred_verification_method IN ('email_otp', 'sms_otp')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_date DATE NOT NULL DEFAULT CURRENT_DATE,
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_customers_region ON public.customers (region_code, is_active);
CREATE INDEX IF NOT EXISTS idx_customers_cluster ON public.customers (region_code, cluster_name);
CREATE INDEX IF NOT EXISTS idx_customers_auth_user ON public.customers (auth_user_id);
CREATE INDEX IF NOT EXISTS idx_customers_name_lower ON public.customers (LOWER(customer_name));

CREATE TABLE IF NOT EXISTS public.customer_contacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  contact_type TEXT NOT NULL CHECK (contact_type IN ('email', 'phone')),
  contact_value TEXT NOT NULL,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  is_authorized_for_login BOOLEAN NOT NULL DEFAULT FALSE,
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (customer_id, contact_type, contact_value)
);

CREATE INDEX IF NOT EXISTS idx_customer_contacts_lookup
  ON public.customer_contacts (contact_type, LOWER(contact_value));

CREATE TABLE IF NOT EXISTS public.customer_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  address_label TEXT NOT NULL DEFAULT 'Primary Shipping',
  address_line TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  is_default BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_customer_addresses_customer ON public.customer_addresses (customer_id);

CREATE TABLE IF NOT EXISTS public.customer_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  sales_executive_id UUID REFERENCES public.sales_executives(id) ON DELETE SET NULL,
  sales_exec_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  asm_id UUID REFERENCES public.area_sales_managers(id) ON DELETE SET NULL,
  asm_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  is_primary BOOLEAN NOT NULL DEFAULT TRUE,
  assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (customer_id, sales_exec_user_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_assign_customer ON public.customer_assignments (customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_assign_exec_user ON public.customer_assignments (sales_exec_user_id);
CREATE INDEX IF NOT EXISTS idx_customer_assign_asm_user ON public.customer_assignments (asm_user_id);

CREATE TABLE IF NOT EXISTS public.customer_import_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  import_ref_number TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  imported_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  imported_by_email TEXT NOT NULL,
  total_uploaded INTEGER NOT NULL DEFAULT 0,
  imported_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  unchanged_count INTEGER NOT NULL DEFAULT 0,
  existing_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  invalid_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('completed', 'partial', 'failed')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- Item Management: Categories, Classifications (PR / NB), Items & Aliases
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.item_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.item_categories (name) VALUES
  ('Aluminium Extrusions'),
  ('Architectural Profiles'),
  ('Industrial Sections'),
  ('Sheets & Plates'),
  ('Hardware & Accessories'),
  ('Custom Fabrication')
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.item_classifications (
  code TEXT PRIMARY KEY CHECK (code IN ('PR', 'NB')),
  label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.item_classifications (code, label, description) VALUES
  ('PR', 'PR — Profile / Project Series', 'Continuous PR order & item classification series.'),
  ('NB', 'NB — Normal / Non-Brand Series', 'Continuous NB order & item classification series.')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ultra_code TEXT NOT NULL UNIQUE,
  ultra_display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  swisstek_code TEXT NOT NULL DEFAULT '',
  alumex_code TEXT NOT NULL DEFAULT '',
  classification_code TEXT REFERENCES public.item_classifications(code),
  category_id UUID REFERENCES public.item_categories(id) ON DELETE SET NULL,
  unit_weight NUMERIC(14, 4) NOT NULL DEFAULT 0 CHECK (unit_weight >= 0),
  weight_unit TEXT NOT NULL DEFAULT 'kg/unit'
    CHECK (weight_unit IN ('kg/unit', 'kg/bar', 'kg/m')),
  product_type TEXT NOT NULL DEFAULT '',
  colour TEXT NOT NULL DEFAULT '',
  length_size TEXT NOT NULL DEFAULT '',
  unit_of_measurement TEXT NOT NULL DEFAULT 'PCS',
  stock_item_name TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_items_classification ON public.items (classification_code, is_active);
CREATE INDEX IF NOT EXISTS idx_items_swisstek ON public.items (swisstek_code) WHERE swisstek_code <> '';
CREATE INDEX IF NOT EXISTS idx_items_alumex ON public.items (alumex_code) WHERE alumex_code <> '';
CREATE INDEX IF NOT EXISTS idx_items_display_name_lower ON public.items (LOWER(ultra_display_name));

CREATE TABLE IF NOT EXISTS public.item_aliases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id UUID NOT NULL REFERENCES public.items(id) ON DELETE CASCADE,
  other_item_code TEXT NOT NULL UNIQUE,
  other_item_description TEXT NOT NULL DEFAULT '',
  source_brand TEXT NOT NULL DEFAULT 'Other'
    CHECK (source_brand IN ('Swisstek', 'Alumex', 'Other')),
  ultra_item_code TEXT NOT NULL,
  classification_code TEXT REFERENCES public.item_classifications(code),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_item_aliases_ultra ON public.item_aliases (ultra_item_code);
CREATE INDEX IF NOT EXISTS idx_item_aliases_item_id ON public.item_aliases (item_id);

CREATE TABLE IF NOT EXISTS public.item_import_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  import_ref_number TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  imported_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  imported_by_email TEXT NOT NULL,
  total_uploaded INTEGER NOT NULL DEFAULT 0,
  imported_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  unchanged_count INTEGER NOT NULL DEFAULT 0,
  unclassified_count INTEGER NOT NULL DEFAULT 0,
  existing_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  invalid_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('completed', 'partial', 'failed')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.item_conversion_import_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  import_ref_number TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  imported_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  imported_by_email TEXT NOT NULL,
  total_uploaded INTEGER NOT NULL DEFAULT 0,
  imported_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  unchanged_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  invalid_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('completed', 'partial', 'failed')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- Stock Management (Informational / Dispatch Deduction Only — NO Reservation)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stock_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stock_key TEXT NOT NULL UNIQUE,
  normalized_name TEXT NOT NULL,
  item_name TEXT NOT NULL,
  classification_code TEXT NOT NULL REFERENCES public.item_classifications(code),
  linked_item_id UUID REFERENCES public.items(id) ON DELETE SET NULL,
  linked_item_code TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'pending_verification'
    CHECK (verification_status IN ('verified', 'pending_verification')),
  stock_qty NUMERIC(14, 2) NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT 'PCS',
  weight_kg NUMERIC(14, 4) NOT NULL DEFAULT 0,
  stock_date DATE NOT NULL DEFAULT CURRENT_DATE,
  last_upload_ref TEXT NOT NULL DEFAULT '',
  updated_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_items_grade_name
  ON public.stock_items (classification_code, normalized_name);

CREATE TABLE IF NOT EXISTS public.stock_balances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id UUID UNIQUE REFERENCES public.items(id) ON DELETE CASCADE,
  item_code TEXT NOT NULL UNIQUE,
  item_name TEXT NOT NULL,
  physical_stock NUMERIC(14, 2) NOT NULL DEFAULT 0,
  low_stock_threshold NUMERIC(14, 2) NOT NULL DEFAULT 0,
  last_updated_date DATE NOT NULL DEFAULT CURRENT_DATE,
  updated_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_type TEXT NOT NULL
    CHECK (movement_type IN ('excel_upload', 'manual_adjustment', 'order_dispatched')),
  item_code TEXT NOT NULL,
  item_name TEXT NOT NULL,
  previous_physical_stock NUMERIC(14, 2) NOT NULL DEFAULT 0,
  new_physical_stock NUMERIC(14, 2) NOT NULL DEFAULT 0,
  physical_delta NUMERIC(14, 2) NOT NULL DEFAULT 0,
  reference_type TEXT NOT NULL CHECK (reference_type IN ('upload', 'order', 'adjustment')),
  reference_id TEXT NOT NULL,
  order_number TEXT,
  customer_name TEXT,
  reason TEXT NOT NULL DEFAULT '',
  actor_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  actor_email TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_movements_item ON public.stock_movements (item_code, created_at DESC);

CREATE TABLE IF NOT EXISTS public.stock_upload_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  upload_ref_number TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  classification_code TEXT REFERENCES public.item_classifications(code),
  stock_date DATE,
  uploaded_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  uploaded_by_email TEXT NOT NULL,
  total_uploaded INTEGER NOT NULL DEFAULT 0,
  created_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  unchanged_count INTEGER NOT NULL DEFAULT 0,
  missing_zeroed_count INTEGER NOT NULL DEFAULT 0,
  pending_verification_count INTEGER NOT NULL DEFAULT 0,
  wrong_grade_skipped_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  invalid_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('completed', 'partial', 'failed')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
