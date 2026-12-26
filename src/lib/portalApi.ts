import { apiUrl, parseApiJson } from './apiUrl.ts';
import type {
  CustomerMasterRecord,
  CustomerOrderStatus,
  CustomerPortalAccount,
  CustomerPortalOrder,
  ItemCodeConversionRecord,
  ItemMasterRecord,
  OrderSeries,
  PortalNotification,
  PortalSecurityLog,
  PortalSecuritySettings,
  RegionCode,
} from '../types';

export interface PortalItemSummary {
  itemCode: string;
  itemName: string;
  description: string;
  itemSeries: 'PR' | 'NB' | '';
  alumexCode: string;
  swisstekCode: string;
  unitWeight: number;
  weightUnit: string;
  isActive: boolean;
  availableStock?: number;
  stockDate?: string;
}

export interface PortalConversionAlias {
  otherItemCode: string;
  ultraItemCode: string;
  itemSeries: 'PR' | 'NB' | '';
}

export interface CustomerKpis {
  totalOrders: number;
  pendingOrders: number;
  processingOrders: number;
  completedOrders: number;
  rejectedCancelledOrders: number;
}

export interface TestModeCustomerOption {
  customerCode: string;
  customerName: string;
  businessName: string;
  region: string;
  loginStatus: string;
}

export interface PortalTestActor {
  uid: string;
  email: string;
  displayName: string;
}

export interface PortalInternalOverview {
  caller: {
    role: string;
    isSuperAdmin: boolean;
    primaryRegion: RegionCode | '';
    authorizedRegions: RegionCode[];
  };
  customers: Array<CustomerPortalAccount & { kpis: CustomerKpis }>;
  orders: CustomerPortalOrder[];
  testOrdersCount?: number;
  testModeCustomers?: TestModeCustomerOption[];
  notifications: PortalNotification[];
  securityLogs: PortalSecurityLog[];
  settings: Partial<PortalSecuritySettings>;
  syncStatus: {
    syncedCustomers: number;
    syncedItems: number;
    syncedConversions: number;
    lastMasterSyncAt: string | null;
  };
}

async function readJson<T>(res: Response): Promise<T & { error?: string }> {
  return parseApiJson<T>(res, 'Customer Portal API');
}

export interface PublicCustomerDirectoryItem {
  customerCode: string;
  customerName: string;
  businessName: string;
  region: string;
  preferredVerificationMethod?: 'email_otp' | 'sms_otp';
  hasPassword?: boolean;
  emailHint?: string;
  phoneHint?: string;
}

export async function portalListPublicCustomers(q = '') {
  const params = new URLSearchParams();
  if (q.trim()) params.set('q', q.trim());
  const url = params.toString()
    ? `/api/portal/auth/customers?${params.toString()}`
    : '/api/portal/auth/customers';
  const res = await fetch(apiUrl(url));
  const data = await readJson<{ customers: PublicCustomerDirectoryItem[] }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to load registered customer list.');
  return data.customers || [];
}

export async function portalInspectActivationLink(token: string) {
  const params = new URLSearchParams({ token });
  const res = await fetch(apiUrl(`/api/portal/auth/activate/inspect?${params.toString()}`));
  const data = await readJson<{
    valid: boolean;
    requiresTempPassword?: boolean;
    customerCode: string;
    customerName: string;
    companyName: string;
    onboardingStatus: 'new' | 'invited' | 'verified' | 'active';
    expiresAt: string;
    remainingAttempts: number;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'This one-time link is not valid.');
  return data;
}

export async function portalVerifyActivationTempPassword(params: {
  token: string;
  tempPassword: string;
}) {
  const res = await fetch(apiUrl('/api/portal/auth/activate/verify-temp-password'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await readJson<{
    verified: boolean;
    tempPasswordProofToken: string;
    customerCode: string;
    customerName: string;
    companyName: string;
    phone: string;
    email: string;
    shippingAddress: string;
    preferredVerificationMethod: 'email_otp' | 'sms_otp';
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Incorrect temporary password.');
  return data;
}

export async function portalSendActivationOtp(params: {
  token: string;
  tempPasswordProofToken: string;
  phone: string;
  email: string;
  verifyMethod: 'phone' | 'email' | 'sms_otp' | 'email_otp';
}) {
  const res = await fetch(apiUrl('/api/portal/auth/activate/send-otp'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await readJson<{
    sent: boolean;
    channel: 'email_otp' | 'sms_otp';
    deliveryMode: 'smtp' | 'sms' | 'sandbox_direct';
    otpChallengeToken?: string;
    maskedDestination: string;
    expiresInSeconds: number;
    verificationCodePreview?: string;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to send verification code.');
  return data;
}

export async function portalSetActivationPassword(params: {
  activationProofToken: string;
  token?: string;
  password: string;
}) {
  const res = await fetch(apiUrl('/api/portal/auth/activate/set-password'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await readJson<{
    sessionToken: string;
    sessionType: 'customer';
    expiresAt: number;
    idleTimeoutMinutes: number;
    customer: CustomerPortalAccount;
    kpis: CustomerKpis;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to save password.');
  return data;
}

export async function portalVerifyActivationOtp(params: {
  token: string;
  tempPasswordProofToken: string;
  otpChallengeToken?: string;
  otp: string;
}) {
  const res = await fetch(apiUrl('/api/portal/auth/activate/verify-otp'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await readJson<{
    verified: boolean;
    activationProofToken: string;
    profile: {
      customerCode: string;
      customerName: string;
      companyName: string;
      email: string;
      phone: string;
      shippingAddress: string;
      taxId: string;
      region: string;
      preferredVerificationMethod: 'email_otp' | 'sms_otp';
    };
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Incorrect OTP code.');
  return data;
}

export async function portalCompleteActivation(params: {
  activationProofToken: string;
  password: string;
  confirmPassword: string;
  customerName: string;
  companyName: string;
  email: string;
  phone: string;
  shippingAddress: string;
  preferredVerificationMethod: 'email_otp' | 'sms_otp';
}) {
  const res = await fetch(apiUrl('/api/portal/auth/activate/complete'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await readJson<{
    sessionToken: string;
    sessionType: 'customer';
    expiresAt: number;
    idleTimeoutMinutes: number;
    customer: CustomerPortalAccount;
    kpis: CustomerKpis;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to complete account activation.');
  return data;
}

export async function portalRequestLoginOtp(params: {
  customerCode: string;
  channel?: 'email_otp' | 'sms_otp';
  email?: string;
  phone?: string;
}) {
  const res = await fetch(apiUrl('/api/portal/auth/otp-login/send'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await readJson<{
    sent: boolean;
    channel: 'email_otp' | 'sms_otp';
    deliveryMode: 'smtp' | 'sms' | 'sandbox_direct';
    challengeToken: string;
    expiresInSeconds: number;
    resendCooldownSeconds: number;
    remainingHourlyResends: number;
    verificationCodePreview?: string;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to send verification OTP.');
  return data;
}

export async function portalVerifyLoginOtp(params: {
  customerCode: string;
  channel?: 'email_otp' | 'sms_otp';
  email?: string;
  phone?: string;
  challengeToken: string;
  code: string;
}) {
  const res = await fetch(apiUrl('/api/portal/auth/otp-login/verify'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await readJson<{
    sessionToken: string;
    sessionType?: 'customer' | 'super_user_test';
    expiresAt: number;
    idleTimeoutMinutes: number;
    customer: CustomerPortalAccount;
    kpis: CustomerKpis;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Invalid verification OTP.');
  return data;
}

export async function portalPasswordLogin(params: {
  customerCode: string;
  identifier: string;
  password: string;
}) {
  const res = await fetch(apiUrl('/api/portal/auth/password-login'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await readJson<{
    sessionToken: string;
    sessionType: 'customer';
    expiresAt: number;
    idleTimeoutMinutes: number;
    customer: CustomerPortalAccount;
    kpis: CustomerKpis;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Invalid email/mobile or password.');
  return data;
}

export async function portalLogoutCustomer(sessionToken: string) {
  try {
    await fetch(apiUrl('/api/portal/auth/logout'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
  } catch {
    // Best-effort revocation on logout
  }
}

export async function portalFetchMe(sessionToken: string) {
  const res = await fetch(apiUrl('/api/portal/auth/me'), {
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  const data = await readJson<{
    customer: CustomerPortalAccount;
    kpis: CustomerKpis;
    unreadNotifications: number;
    idleTimeoutMinutes: number;
    sessionType?: 'customer' | 'super_user_test';
    testActor?: PortalTestActor;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Session expired.');
  return data;
}

export async function portalSendAuthMethodOtp(
  sessionToken: string,
  preferredMethod: 'email_otp' | 'sms_otp'
) {
  const res = await fetch(apiUrl('/api/portal/me/auth-method/send-otp'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${sessionToken}`,
    },
    body: JSON.stringify({ preferredMethod }),
  });
  const data = await readJson<{
    sent: boolean;
    preferredMethod: 'email_otp' | 'sms_otp';
    deliveryMode: 'smtp' | 'sms' | 'sandbox_direct';
    simulatedInTestMode?: boolean;
    challengeToken: string;
    expiresInSeconds: number;
    verificationCodePreview?: string;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to send verification OTP.');
  return data;
}

export async function portalConfirmAuthMethod(
  sessionToken: string,
  payload: {
    preferredMethod: 'email_otp' | 'sms_otp';
    challengeToken: string;
    code: string;
  }
) {
  const res = await fetch(apiUrl('/api/portal/me/auth-method/confirm'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${sessionToken}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await readJson<{
    ok: boolean;
    simulatedInTestMode?: boolean;
    preferredVerificationMethod: 'email_otp' | 'sms_otp';
    customer: CustomerPortalAccount;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to update authentication preference.');
  return data;
}

export async function portalRequestVerificationChange(sessionToken: string) {
  const res = await fetch(apiUrl('/api/portal/me/verification-change-request'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${sessionToken}`,
    },
  });
  const data = await readJson<{
    ok: boolean;
    simulatedInTestMode?: boolean;
    changeRequested: boolean;
    changeRequestedAt?: string;
    customer: CustomerPortalAccount;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to submit verification change request.');
  return data;
}

export async function portalSearchItems(
  sessionToken: string,
  series: OrderSeries,
  q: string,
  all = false
) {
  const params = new URLSearchParams({ series, q });
  if (all) params.set('all', 'true');
  const res = await fetch(apiUrl(`/api/portal/items?${params.toString()}`), {
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  const data = await readJson<{
    items: PortalItemSummary[];
    conversions?: PortalConversionAlias[];
    totalSynced: number;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Failed to load items.');
  return data;
}

export async function portalFetchOrders(sessionToken: string) {
  const res = await fetch(apiUrl('/api/portal/orders'), {
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  const data = await readJson<{
    orders: CustomerPortalOrder[];
    kpis: CustomerKpis;
    testOrderCount?: number;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Failed to load orders.');
  return data;
}

export async function portalDeleteTestOrderFromPortal(sessionToken: string, orderRef: string) {
  const res = await fetch(apiUrl(`/api/portal/orders/${encodeURIComponent(orderRef)}`), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  const data = await readJson<{ ok: boolean; deletedOrderRef: string }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to delete test order.');
  return data;
}

export async function portalSubmitOrder(
  sessionToken: string,
  payload: {
    series: OrderSeries;
    lines: Array<{ itemCode: string; quantity: number }>;
    remarks: string;
    orderDate?: string;
    deliveryDate?: string;
  }
) {
  const res = await fetch(apiUrl('/api/portal/orders'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${sessionToken}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await readJson<{ order: CustomerPortalOrder }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to submit order.');
  return data;
}

export async function portalFetchNotifications(sessionToken: string) {
  const res = await fetch(apiUrl('/api/portal/notifications'), {
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  const data = await readJson<{ notifications: PortalNotification[] }>(res);
  if (!res.ok) throw new Error(data.error || 'Failed to load notifications.');
  return data.notifications || [];
}

export async function portalMarkNotificationRead(sessionToken: string, id: string) {
  await fetch(apiUrl(`/api/portal/notifications/${encodeURIComponent(id)}/read`), {
    method: 'POST',
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
}

export async function portalMarkAllNotificationsRead(sessionToken: string) {
  await fetch(apiUrl('/api/portal/notifications/read-all'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
}

// =========================================================================
// Internal Staff API Helpers (AWS Staff Bearer Token)
// =========================================================================

export async function portalSyncMasters(
  idToken: string,
  payload: {
    customers?: CustomerMasterRecord[];
    items?: ItemMasterRecord[];
    conversions?: ItemCodeConversionRecord[];
    stock?: Array<{ itemCode: string; availableStock: number; stockDate: string }>;
    mode?: 'merge' | 'replace';
  }
) {
  const res = await fetch(apiUrl('/api/portal/sync-masters'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      mode: payload.mode || 'merge',
      customers: payload.customers?.map((c) => ({
        dealerId: c.dealerId || c.customerCode,
        dealerName: c.dealerName || c.customerName,
        businessName: c.businessName || c.dealerName || c.customerName,
        region: c.region,
        mc: c.mc,
        asm: c.asm,
        cluster: c.cluster,
        email: c.email,
        phone: c.phone,
        address: c.address,
        taxId: c.taxId || '',
        assignedSalesExecUid: c.assignedSalesExecUid || '',
        assignedSalesExecName: c.assignedSalesExecName || '',
        assignedSalesExecEmail: c.assignedSalesExecEmail || '',
        customerLoginStatus: c.customerLoginStatus === 'active' ? 'active' : 'inactive',
        emailAuthorized: Boolean(c.emailAuthorized),
        phoneAuthorized: Boolean(c.phoneAuthorized),
        isActive: c.isActive,
      })),
      items: payload.items?.map((i) => ({
        itemCode: i.itemCode,
        itemName: i.itemName || i.description,
        description: i.description,
        itemSeries: i.itemSeries || '',
        alumexCode: i.alumexCode || '',
        swisstekCode: i.swisstekCode || '',
        unitWeight: i.unitWeight,
        weightUnit: i.weightUnit,
        isActive: i.isActive,
      })),
      conversions: payload.conversions?.map((cv) => ({
        otherItemCode: cv.otherItemCode,
        ultraItemCode: cv.ultraItemCode,
        itemSeries: cv.itemSeries || '',
        isActive: cv.isActive,
      })),
      stock: payload.stock?.map((s) => ({
        itemCode: s.itemCode,
        availableStock: s.availableStock,
        stockDate: s.stockDate,
      })),
    }),
  });
  const data = await readJson<{
    ok: boolean;
    syncedCustomerCount: number;
    syncedItemCount: number;
    syncedConversionCount: number;
    syncedStockCount?: number;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Failed to sync masters to Customer Portal.');
  return data;
}

export async function portalFetchInternalOverview(idToken: string): Promise<PortalInternalOverview> {
  const res = await fetch(apiUrl('/api/portal/internal/overview'), {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  const data = await readJson<PortalInternalOverview>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to load Customer Portal overview.');
  return data;
}

export async function portalUpdateCustomerStatus(
  idToken: string,
  customerAccountId: string,
  payload: {
    customerName?: string;
    businessName?: string;
    email?: string;
    phone?: string;
    address?: string;
    taxId?: string;
    emailAuthorized?: boolean;
    phoneAuthorized?: boolean;
    customerLoginStatus?: 'active' | 'inactive';
    accountStatus?: 'pending_approval' | 'active' | 'suspended';
    region?: string;
    assignedSalesExecUid?: string;
    assignedSalesExecName?: string;
    assignedSalesExecEmail?: string;
    assignedAsmName?: string;
    assignedAsmEmail?: string;
  }
) {
  const res = await fetch(
    apiUrl(`/api/portal/internal/customers/${encodeURIComponent(customerAccountId)}/status`),
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify(payload),
    }
  );
  const data = await readJson<{ ok: boolean; customer: CustomerPortalAccount }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to update customer account.');
  return data;
}

export async function portalUpdateOrderStatus(
  idToken: string,
  orderRef: string,
  payload: {
    status: CustomerOrderStatus;
    remarks: string;
    approvedLines?: Array<{ lineNumber: number; approvedQuantity: number }>;
    internalOrderNumber?: string;
    internalOrderId?: string;
  }
) {
  const res = await fetch(apiUrl(`/api/portal/internal/orders/${encodeURIComponent(orderRef)}/status`), {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await readJson<{ ok: boolean; order: CustomerPortalOrder }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to update order status.');
  return data;
}

export async function portalMarkInternalNotifRead(idToken: string, id: string) {
  await fetch(apiUrl(`/api/portal/internal/notifications/${encodeURIComponent(id)}/read`), {
    method: 'POST',
    headers: { Authorization: `Bearer ${idToken}` },
  });
}

export async function portalMarkAllInternalNotifsRead(idToken: string) {
  await fetch(apiUrl('/api/portal/internal/notifications/read-all'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${idToken}` },
  });
}

export async function portalUpdateSettings(
  idToken: string,
  payload: Partial<PortalSecuritySettings>
) {
  const res = await fetch(apiUrl('/api/portal/internal/settings'), {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await readJson<{ ok: boolean; settings: PortalSecuritySettings }>(res);
  if (!res.ok) throw new Error(data.error || 'Failed to update security settings.');
  return data.settings;
}

export async function portalGenerateActivationLink(
  idToken: string,
  customerAccountId: string,
  payload: { expiresInHours: number; baseUrl: string }
) {
  const res = await fetch(
    apiUrl(`/api/portal/internal/customers/${encodeURIComponent(customerAccountId)}/activation-link`),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify(payload),
    }
  );
  const data = await readJson<{
    ok: boolean;
    activationUrl: string;
    isPreviewProxyUrl?: boolean;
    otp: string;
    tempPassword?: string;
    expiresAt: string;
    expiresInHours: number;
    customer: CustomerPortalAccount;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to generate activation link.');
  return data;
}

export async function portalFetchCustomerProfile(
  idToken: string,
  customerAccountId: string
) {
  const res = await fetch(
    apiUrl(`/api/portal/internal/customers/${encodeURIComponent(customerAccountId)}/profile`),
    {
      headers: { Authorization: `Bearer ${idToken}` },
    }
  );
  const data = await readJson<{
    ok: boolean;
    customer: CustomerPortalAccount;
    kpis: CustomerKpis;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to load customer profile.');
  return data;
}

export async function portalRevealTempPassword(
  idToken: string,
  customerAccountId: string
) {
  const res = await fetch(
    apiUrl(`/api/portal/internal/customers/${encodeURIComponent(customerAccountId)}/temp-password`),
    {
      headers: { Authorization: `Bearer ${idToken}` },
    }
  );
  const data = await readJson<{
    ok: boolean;
    customerCode: string;
    tempPassword: string;
    tempPasswordStatus: 'active' | 'replaced';
    preferredVerificationMethod: 'email_otp' | 'sms_otp';
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to view temporary password.');
  return data;
}

export async function portalUpdateVerificationSource(
  idToken: string,
  customerAccountId: string,
  payload: {
    method: 'email_otp' | 'sms_otp';
    phone: string;
    email: string;
  }
) {
  const res = await fetch(
    apiUrl(`/api/portal/internal/customers/${encodeURIComponent(customerAccountId)}/verification-source`),
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify(payload),
    }
  );
  const data = await readJson<{
    ok: boolean;
    customer: CustomerPortalAccount;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to update verification details.');
  return data;
}

export async function portalStartTestMode(
  idToken: string,
  customerCode: string,
  previousCustomerCode?: string
) {
  const res = await fetch(apiUrl('/api/portal/internal/test-mode/start'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      customerCode,
      ...(previousCustomerCode ? { previousCustomerCode } : {}),
    }),
  });
  const data = await readJson<{
    sessionToken: string;
    sessionType: 'super_user_test';
    testActor: PortalTestActor;
    expiresAt: number;
    idleTimeoutMinutes: number;
    customer: CustomerPortalAccount;
    kpis: CustomerKpis;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to enter Customer View / Test Mode.');
  return data;
}

export async function portalFetchTestOrders(idToken: string) {
  const res = await fetch(apiUrl('/api/portal/internal/test-orders'), {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  const data = await readJson<{ testOrders: CustomerPortalOrder[] }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to load Super User test orders.');
  return data.testOrders || [];
}

export async function portalDeleteTestOrder(idToken: string, orderRef: string) {
  const res = await fetch(apiUrl(`/api/portal/internal/test-orders/${encodeURIComponent(orderRef)}`), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${idToken}` },
  });
  const data = await readJson<{ ok: boolean; deletedOrderRef: string }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to delete test order.');
  return data;
}

export async function portalRevealCustomerPassword(
  idToken: string,
  customerAccountId: string
) {
  const res = await fetch(
    apiUrl(`/api/portal/internal/customers/${encodeURIComponent(customerAccountId)}/password`),
    {
      headers: { Authorization: `Bearer ${idToken}` },
    }
  );
  const data = await readJson<{
    ok: boolean;
    customerCode: string;
    password: string;
    preferredVerificationMethod: 'email_otp' | 'sms_otp';
    passwordUpdatedAt: string | null;
  }>(res);
  if (!res.ok) throw new Error(data.error || 'Unable to view customer password.');
  return data;
}

