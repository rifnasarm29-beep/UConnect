import {
  REGION_CODES,
  SUPER_ADMIN_EMAIL,
  type RegionCode,
  type UserAccount,
  type UserRole,
} from '../types.ts';

export const ROLE_LABELS: Record<UserRole, string> = {
  super_admin: 'Super User',
  master_user: 'Master User',
  manager: 'Admin (Sales Admin)',
  asm: 'Area Sales Manager (ASM)',
  operator: 'Sales Executive',
  viewer: 'Other User (Viewer)',
};

export function formatRoleLabel(role: UserRole): string {
  return ROLE_LABELS[role] || role;
}

export function isVerifiedSuperUserAccount(
  user: Pick<UserAccount, 'email'> | null | undefined,
  emailVerified = true
): boolean {
  if (!user || !emailVerified) return false;
  return user.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase();
}

export function normalizeRegionCode(raw: string | undefined | null): RegionCode | '' {
  const cleaned = String(raw || '').trim().toUpperCase();
  if ((REGION_CODES as readonly string[]).includes(cleaned)) {
    return cleaned as RegionCode;
  }
  const match = cleaned.match(/\bR([1-7])\b/);
  if (match) {
    return `R${match[1]}` as RegionCode;
  }
  return '';
}

export function resolveAuthorizedRegions(
  user: Pick<UserAccount, 'role' | 'email' | 'primaryRegion' | 'authorizedRegions'>,
  isSuperAdmin: boolean
): RegionCode[] {
  if (isSuperAdmin || user.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()) {
    return [...REGION_CODES];
  }
  const set = new Set<RegionCode>();
  if (user.primaryRegion && (REGION_CODES as readonly string[]).includes(user.primaryRegion)) {
    set.add(user.primaryRegion);
  }
  if (Array.isArray(user.authorizedRegions)) {
    for (const r of user.authorizedRegions) {
      if ((REGION_CODES as readonly string[]).includes(r)) {
        set.add(r);
      }
    }
  }
  // Admin (manager) defaults to all 7 regions unless Super User explicitly restricted them
  if (user.role === 'manager' && set.size === 0 && !Array.isArray(user.authorizedRegions)) {
    return [...REGION_CODES];
  }
  return Array.from(set).sort();
}

export function canAccessCustomerPortalAdmin(
  user: Pick<
    UserAccount,
    'role' | 'accountStatus' | 'twoFactorVerified' | 'canAccessSalesOrder' | 'canManageOutstanding' | 'email'
  >,
  isSuperAdmin: boolean
): boolean {
  if (isSuperAdmin) return true;
  if (user.accountStatus !== 'active' || !user.twoFactorVerified) return false;
  return (
    user.role === 'manager' ||
    user.role === 'asm' ||
    user.role === 'operator' ||
    user.role === 'master_user' ||
    user.canAccessSalesOrder === true ||
    user.canManageOutstanding === true
  );
}

export function canAccessSalesOrderModule(
  user: Pick<UserAccount, 'role' | 'accountStatus' | 'twoFactorVerified' | 'canAccessSalesOrder' | 'email'>,
  isSuperAdmin: boolean
): boolean {
  if (isSuperAdmin) return true;
  if (user.accountStatus !== 'active' || !user.twoFactorVerified) return false;
  if (typeof user.canAccessSalesOrder === 'boolean') {
    return user.canAccessSalesOrder;
  }
  return user.role === 'manager' || user.role === 'asm' || user.role === 'operator';
}

export function canAccessItemMasterModule(
  user: Pick<UserAccount, 'role' | 'accountStatus' | 'twoFactorVerified' | 'canEditItemMaster' | 'email'>,
  isSuperAdmin: boolean
): boolean {
  if (isSuperAdmin) return true;
  if (user.accountStatus !== 'active' || !user.twoFactorVerified) return false;
  if (typeof user.canEditItemMaster === 'boolean') {
    return user.canEditItemMaster;
  }
  return user.role === 'master_user';
}

export function canAccessCustomerMasterModule(
  user: Pick<UserAccount, 'role' | 'accountStatus' | 'twoFactorVerified' | 'canEditCustomerMaster' | 'email'>,
  isSuperAdmin: boolean
): boolean {
  if (isSuperAdmin) return true;
  if (user.accountStatus !== 'active' || !user.twoFactorVerified) return false;
  if (typeof user.canEditCustomerMaster === 'boolean') {
    return user.canEditCustomerMaster;
  }
  return user.role === 'master_user';
}

export function canAccessStockModule(
  user: Pick<UserAccount, 'role' | 'accountStatus' | 'twoFactorVerified' | 'canManageStock' | 'email'>,
  isSuperAdmin: boolean
): boolean {
  if (isSuperAdmin) return true;
  if (user.accountStatus !== 'active' || !user.twoFactorVerified) return false;
  if (typeof user.canManageStock === 'boolean') {
    return user.canManageStock;
  }
  return user.role === 'master_user' || user.role === 'manager';
}

export function canManageStockModule(
  user: Pick<UserAccount, 'role' | 'accountStatus' | 'twoFactorVerified' | 'canManageStock' | 'email'>,
  isSuperAdmin: boolean
): boolean {
  if (isSuperAdmin) return true;
  return canAccessStockModule(user, false) && user.role !== 'viewer';
}

export function canCreateOrEditSalesOrders(
  user: Pick<UserAccount, 'role' | 'accountStatus' | 'twoFactorVerified' | 'canAccessSalesOrder' | 'email'>,
  isSuperAdmin: boolean
): boolean {
  if (isSuperAdmin) return true;
  return canAccessSalesOrderModule(user, false) && user.role !== 'viewer';
}

export function canViewOutstandingModule(
  user: Pick<UserAccount, 'role' | 'accountStatus' | 'twoFactorVerified' | 'canManageOutstanding' | 'canAccessSalesOrder' | 'email'>,
  isSuperAdmin: boolean
): boolean {
  if (isSuperAdmin) return true;
  if (user.accountStatus !== 'active' || !user.twoFactorVerified) return false;
  if (user.canManageOutstanding === true) return true;
  return user.role === 'manager' || user.role === 'asm' || user.role === 'operator';
}

export function canManageOutstandingModule(
  user: Pick<UserAccount, 'role' | 'accountStatus' | 'twoFactorVerified' | 'canManageOutstanding' | 'email'>,
  isSuperAdmin: boolean
): boolean {
  if (isSuperAdmin) return true;
  if (user.accountStatus !== 'active' || !user.twoFactorVerified) return false;
  if (typeof user.canManageOutstanding === 'boolean') {
    return user.canManageOutstanding && user.role !== 'viewer';
  }
  return user.role === 'manager';
}

export function getDefaultPermissionsForRole(role: UserRole): {
  canAccessSalesOrder: boolean;
  canEditItemMaster: boolean;
  canEditCustomerMaster: boolean;
  canManageStock: boolean;
} {
  switch (role) {
    case 'super_admin':
      return {
        canAccessSalesOrder: true,
        canEditItemMaster: true,
        canEditCustomerMaster: true,
        canManageStock: true,
      };
    case 'master_user':
      return {
        canAccessSalesOrder: false,
        canEditItemMaster: true,
        canEditCustomerMaster: true,
        canManageStock: true,
      };
    case 'manager':
      return {
        canAccessSalesOrder: true,
        canEditItemMaster: false,
        canEditCustomerMaster: false,
        canManageStock: true,
      };
    case 'asm':
      return {
        canAccessSalesOrder: true,
        canEditItemMaster: false,
        canEditCustomerMaster: false,
        canManageStock: false,
      };
    case 'operator':
      return {
        canAccessSalesOrder: true,
        canEditItemMaster: false,
        canEditCustomerMaster: false,
        canManageStock: false,
      };
    case 'viewer':
    default:
      return {
        canAccessSalesOrder: false,
        canEditItemMaster: false,
        canEditCustomerMaster: false,
        canManageStock: false,
      };
  }
}

export function resolveConfiguredModulePermissions(
  user: Pick<
    UserAccount,
    'role' | 'email' | 'canAccessSalesOrder' | 'canEditItemMaster' | 'canEditCustomerMaster' | 'canManageStock'
  >,
  isSuperAdmin: boolean
): {
  salesOrder: boolean;
  itemMaster: boolean;
  customerMaster: boolean;
  stockManagement: boolean;
} {
  if (isSuperAdmin || user.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()) {
    return {
      salesOrder: true,
      itemMaster: true,
      customerMaster: true,
      stockManagement: true,
    };
  }
  const defaults = getDefaultPermissionsForRole(user.role);
  return {
    salesOrder:
      typeof user.canAccessSalesOrder === 'boolean'
        ? user.canAccessSalesOrder
        : defaults.canAccessSalesOrder,
    itemMaster:
      typeof user.canEditItemMaster === 'boolean'
        ? user.canEditItemMaster
        : defaults.canEditItemMaster,
    customerMaster:
      typeof user.canEditCustomerMaster === 'boolean'
        ? user.canEditCustomerMaster
        : defaults.canEditCustomerMaster,
    stockManagement:
      typeof user.canManageStock === 'boolean'
        ? user.canManageStock
        : defaults.canManageStock,
  };
}
