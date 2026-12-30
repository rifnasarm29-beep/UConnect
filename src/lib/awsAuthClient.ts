import { apiFetch, parseApiJson } from './apiUrl.ts';

export interface User {
  uid: string;
  email: string | null;
  displayName: string | null;
  emailVerified: boolean;
  isAnonymous: boolean;
  tenantId: string | null;
  providerData: { providerId: string; email: string | null }[];
  getIdToken: () => Promise<string>;
}

export interface AwsAuthStatus {
  databaseMode: 'aws-rds-postgresql' | 'local-preview-fallback';
  superAdminEmail: string;
  superAdminPasswordConfigured: boolean;
  passwordResetEmailEnabled?: boolean;
  twoFactorEmailEnabled?: boolean;
  superAdminResetKeyConfigured?: boolean;
}

export interface MfaChallengeResponse {
  mfaRequired: true;
  challengeId: string;
  maskedEmail: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
  maxAttempts: number;
}

export interface PasswordResetRequestResponse {
  recoveryId: string;
  message: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
  maxAttempts: number;
}

export interface AuthAuditLogViewItem {
  id: string;
  userId: string;
  userName: string;
  email: string;
  activityType: string;
  activityLabel: string;
  activityStatus: 'Success' | 'Failed';
  occurredAt: string;
  dateSriLanka: string;
  timeSriLanka: string;
  timezone: string;
  ipAddress: string;
  deviceBrowser: string;
  remarks: string;
}

export interface AuthAuditFilters {
  search?: string;
  activityType?: string;
  status?: '' | 'Success' | 'Failed';
  dateFrom?: string;
  dateTo?: string;
  userId?: string;
  limit?: number;
  offset?: number;
}

export interface AuthAuditHistoryResponse {
  logs: AuthAuditLogViewItem[];
  total: number;
  kpis: {
    totalSuccessfulLogins: number;
    totalFailedLogins: number;
    totalPasswordResets: number;
  };
}

// In-memory session state (never stored in localStorage/sessionStorage)
let currentAwsSession: {
  user: User;
  token: string;
  expiresAt: number;
} | null = null;

let lastSignOutNotice: string | null = null;

const listeners = new Set<(user: User | null) => void>();

function getEffectiveUser(): User | null {
  if (currentAwsSession && Date.now() < currentAwsSession.expiresAt) {
    return currentAwsSession.user;
  }
  return null;
}

function notifyListeners() {
  const user = getEffectiveUser();
  for (const cb of listeners) {
    try {
      cb(user);
    } catch (err) {
      console.error('Auth listener error:', err);
    }
  }
}

function setAwsSession(
  token: string,
  expiresAt: number,
  userInfo: { uid: string; email: string; displayName: string }
) {
  const wrapped: User = {
    uid: userInfo.uid,
    email: userInfo.email,
    displayName: userInfo.displayName,
    emailVerified: true,
    isAnonymous: false,
    tenantId: null,
    providerData: [{ providerId: 'password', email: userInfo.email }],
    getIdToken: async () => token,
  };
  currentAwsSession = { user: wrapped, token, expiresAt };
  lastSignOutNotice = null;
  notifyListeners();
  return wrapped;
}

export const auth = {
  get currentUser(): User | null {
    return getEffectiveUser();
  },
};

export function consumeSignOutNotice(): string | null {
  const msg = lastSignOutNotice;
  lastSignOutNotice = null;
  return msg;
}

export function onAuthStateChanged(
  _authInstance: typeof auth,
  callback: (user: User | null) => void
): () => void {
  listeners.add(callback);
  queueMicrotask(() => callback(getEffectiveUser()));
  return () => {
    listeners.delete(callback);
  };
}

export function invalidateLocalSession(notice?: string) {
  if (notice) lastSignOutNotice = notice;
  currentAwsSession = null;
  notifyListeners();
}

export async function signOut(_authInstance?: typeof auth, notice?: string): Promise<void> {
  const token = currentAwsSession?.token;
  if (token) {
    try {
      await apiFetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      // Clear local session regardless of network outcome
    }
  }
  invalidateLocalSession(notice);
}

export async function getActiveBearerToken(): Promise<string | null> {
  const user = getEffectiveUser();
  if (!user) return null;
  try {
    return await user.getIdToken();
  } catch {
    return null;
  }
}

export async function fetchAwsAuthStatus(): Promise<AwsAuthStatus> {
  const res = await apiFetch('/api/auth/status');
  const data = await parseApiJson<AwsAuthStatus>(res, '/api/auth/status');
  if (!res.ok || !('superAdminEmail' in data)) {
    throw new Error(data.error || 'AWS authentication backend (/api/auth/status) is unreachable.');
  }
  return data;
}

export async function signInWithAwsPassword(
  identifier: string,
  password: string
): Promise<MfaChallengeResponse> {
  const res = await apiFetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, password }),
  });
  const data = await parseApiJson<Partial<MfaChallengeResponse>>(res, '/api/auth/login');
  if (!res.ok || !data.challengeId) {
    throw new Error(data.error || 'Invalid email/username or password.');
  }
  return {
    mfaRequired: true,
    challengeId: data.challengeId,
    maskedEmail: data.maskedEmail || 'your verified email',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
    maxAttempts: Number(data.maxAttempts || 5),
  };
}

export async function resendLoginOtp(challengeId: string): Promise<MfaChallengeResponse> {
  const res = await apiFetch('/api/auth/login/resend-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeId }),
  });
  const data = await parseApiJson<Partial<MfaChallengeResponse> & { retryAfterSeconds?: number }>(
    res,
    '/api/auth/login/resend-otp'
  );
  if (!res.ok || !data.challengeId) {
    throw new Error(data.error || 'Unable to resend verification code.');
  }
  return {
    mfaRequired: true,
    challengeId: data.challengeId,
    maskedEmail: data.maskedEmail || 'your verified email',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
    maxAttempts: Number(data.maxAttempts || 5),
  };
}

export async function verifyLoginOtp(challengeId: string, code: string): Promise<User> {
  const res = await apiFetch('/api/auth/login/verify-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeId, code }),
  });
  const data = await parseApiJson<{
    token?: string;
    expiresAt?: number;
    user?: { uid: string; email: string; displayName: string };
    remainingAttempts?: number;
    sessionInvalidated?: boolean;
  }>(res, '/api/auth/login/verify-otp');
  if (!res.ok || !data.token || !data.user) {
    const err = new Error(data.error || 'Verification failed.') as Error & {
      remainingAttempts?: number;
      sessionInvalidated?: boolean;
    };
    err.remainingAttempts = data.remainingAttempts;
    err.sessionInvalidated = data.sessionInvalidated;
    throw err;
  }
  return setAwsSession(data.token, Number(data.expiresAt || Date.now() + 12 * 3600_000), data.user);
}

export async function registerWithAwsPassword(params: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<MfaChallengeResponse> {
  const res = await apiFetch('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await parseApiJson<Partial<MfaChallengeResponse>>(res, '/api/auth/register');
  if (!res.ok || !data.challengeId) {
    throw new Error(data.error || 'Unable to create account.');
  }
  return {
    mfaRequired: true,
    challengeId: data.challengeId,
    maskedEmail: data.maskedEmail || 'your verified email',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
    maxAttempts: Number(data.maxAttempts || 5),
  };
}

export async function claimSuperAdminWithAwsPassword(params: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<MfaChallengeResponse> {
  const res = await apiFetch('/api/auth/claim-super-admin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await parseApiJson<Partial<MfaChallengeResponse>>(res, '/api/auth/claim-super-admin');
  if (!res.ok || !data.challengeId) {
    throw new Error(data.error || 'Unable to set Super Admin password.');
  }
  return {
    mfaRequired: true,
    challengeId: data.challengeId,
    maskedEmail: data.maskedEmail || 'your verified email',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
    maxAttempts: Number(data.maxAttempts || 5),
  };
}

export async function requestAwsPasswordReset(
  identifier: string
): Promise<PasswordResetRequestResponse> {
  const res = await apiFetch('/api/auth/password-reset/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier }),
  });
  const data = await parseApiJson<Partial<PasswordResetRequestResponse>>(
    res,
    '/api/auth/password-reset/request'
  );
  if (!res.ok || !data.recoveryId) {
    throw new Error(data.error || 'Unable to initiate password recovery.');
  }
  return {
    recoveryId: data.recoveryId,
    message:
      data.message ||
      'If an eligible account matches your details, a 6-digit verification code has been sent.',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
    maxAttempts: Number(data.maxAttempts || 5),
  };
}

export async function resendAwsPasswordResetOtp(recoveryId: string): Promise<{
  message: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
}> {
  const res = await apiFetch('/api/auth/password-reset/resend', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recoveryId }),
  });
  const data = await parseApiJson<{
    message?: string;
    expiresInSeconds?: number;
    resendCooldownSeconds?: number;
  }>(res, '/api/auth/password-reset/resend');
  if (!res.ok) {
    throw new Error(data.error || 'Unable to resend verification code.');
  }
  return {
    message: data.message || 'If your account is eligible, a new verification code has been sent.',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
  };
}

export async function verifyAwsPasswordResetOtp(
  recoveryId: string,
  code: string
): Promise<{ resetProofToken: string; expiresInSeconds: number }> {
  const res = await apiFetch('/api/auth/password-reset/verify-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recoveryId, code }),
  });
  const data = await parseApiJson<{
    verified?: boolean;
    resetProofToken?: string;
    expiresInSeconds?: number;
    remainingAttempts?: number;
    sessionInvalidated?: boolean;
  }>(res, '/api/auth/password-reset/verify-otp');
  if (!res.ok || !data.resetProofToken) {
    const err = new Error(data.error || 'Incorrect or expired verification code.') as Error & {
      remainingAttempts?: number;
      sessionInvalidated?: boolean;
    };
    err.remainingAttempts = data.remainingAttempts;
    err.sessionInvalidated = data.sessionInvalidated;
    throw err;
  }
  return {
    resetProofToken: data.resetProofToken,
    expiresInSeconds: Number(data.expiresInSeconds || 600),
  };
}

export async function confirmAwsPasswordReset(params: {
  recoveryId: string;
  resetProofToken: string;
  newPassword: string;
  confirmPassword: string;
}): Promise<{ resetCompleted: true; message: string }> {
  const res = await apiFetch('/api/auth/password-reset/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await parseApiJson<{ resetCompleted?: boolean; message?: string }>(
    res,
    '/api/auth/password-reset/confirm'
  );
  if (!res.ok || !data.resetCompleted) {
    throw new Error(data.error || 'Unable to reset password.');
  }
  return {
    resetCompleted: true,
    message:
      data.message ||
      'Password updated successfully. Please sign in with your new password and complete two-step verification.',
  };
}

function buildAuthAuditQueryString(filters: AuthAuditFilters): string {
  const params = new URLSearchParams();
  if (filters.search?.trim()) params.set('search', filters.search.trim());
  if (filters.activityType) params.set('activityType', filters.activityType);
  if (filters.status) params.set('status', filters.status);
  if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
  if (filters.dateTo) params.set('dateTo', filters.dateTo);
  if (filters.userId) params.set('userId', filters.userId);
  if (filters.limit) params.set('limit', String(filters.limit));
  if (filters.offset) params.set('offset', String(filters.offset));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export async function fetchAuthAuditHistory(
  filters: AuthAuditFilters = {}
): Promise<AuthAuditHistoryResponse> {
  const token = await getActiveBearerToken();
  if (!token) throw new Error('Authentication session required.');
  const qs = buildAuthAuditQueryString(filters);
  const res = await apiFetch(`/api/admin/auth-history${qs}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await parseApiJson<AuthAuditHistoryResponse>(res, '/api/admin/auth-history');
  if (!res.ok) {
    if (res.status === 401) {
      invalidateLocalSession(data.error || 'Your session has expired. Please sign in again.');
    }
    throw new Error(data.error || 'Unable to load authentication history.');
  }
  return data;
}

export async function downloadAuthAuditHistoryExcel(filters: AuthAuditFilters = {}): Promise<void> {
  const token = await getActiveBearerToken();
  if (!token) throw new Error('Authentication session required.');
  const qs = buildAuthAuditQueryString(filters);
  const res = await apiFetch(`/api/admin/auth-history/export.xlsx${qs}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const errData = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.status === 401) {
      invalidateLocalSession(errData.error || 'Your session has expired. Please sign in again.');
    }
    throw new Error(errData.error || 'Unable to export authentication history.');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `auth-recovery-history-${new Date().toISOString().slice(0, 10)}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
