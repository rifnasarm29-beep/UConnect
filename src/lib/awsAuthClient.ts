import { apiFetch, parseApiJson } from './apiUrl.ts';
import type { PrimaryAuthMethod } from '../types.ts';

export interface User {
  uid: string;
  email: string | null;
  displayName: string | null;
  emailVerified: boolean;
  isAnonymous: boolean;
  tenantId: string | null;
  authMethod?: PrimaryAuthMethod;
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
  authMethod?: PrimaryAuthMethod;
  challengeId: string;
  maskedEmail: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
  maxAttempts: number;
}

export interface LoginLookupResponse {
  authMethod: PrimaryAuthMethod;
  displayIdentifier: string;
}

export interface SignupStartEmailResponse {
  signupId: string;
  challengeId: string;
  authMethod: 'EMAIL';
  verificationRequired: true;
  maskedEmail: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
  maxAttempts: number;
}

export interface SignupStartAuthenticatorResponse {
  signupId: string;
  challengeId: string;
  authMethod: 'AUTHENTICATOR';
  verificationRequired: true;
  qrDataUrl: string;
  secretBase32: string;
  expiresInSeconds: number;
  maxAttempts: number;
}

export type SignupStartResponse = SignupStartEmailResponse | SignupStartAuthenticatorResponse;

export interface PendingSessionActivation {
  token: string;
  expiresAt: number;
  user: {
    uid: string;
    email: string;
    displayName: string;
    authMethod?: PrimaryAuthMethod;
  };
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
  authMethod?: string;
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
  userInfo: { uid: string; email: string; displayName: string; authMethod?: PrimaryAuthMethod }
) {
  const wrapped: User = {
    uid: userInfo.uid,
    email: userInfo.email,
    displayName: userInfo.displayName,
    emailVerified: true,
    isAnonymous: false,
    tenantId: null,
    authMethod: userInfo.authMethod,
    providerData: [{ providerId: 'password', email: userInfo.email }],
    getIdToken: async () => currentAwsSession?.token || token,
  };
  currentAwsSession = { user: wrapped, token, expiresAt };
  lastSignOutNotice = null;
  notifyListeners();
  return wrapped;
}

export function finalizePendingAwsSession(pending: PendingSessionActivation): User {
  return setAwsSession(pending.token, pending.expiresAt, pending.user);
}

export function updateActiveAwsToken(
  token: string,
  expiresAt: number,
  authMethod?: PrimaryAuthMethod
): void {
  if (!currentAwsSession) return;
  currentAwsSession.token = token;
  currentAwsSession.expiresAt = expiresAt;
  currentAwsSession.user = {
    ...currentAwsSession.user,
    authMethod: authMethod || currentAwsSession.user.authMethod,
    getIdToken: async () => currentAwsSession?.token || token,
  };
  notifyListeners();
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

export async function lookupLoginMethod(identifier: string): Promise<LoginLookupResponse> {
  const res = await apiFetch('/api/auth/login/lookup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier }),
  });
  const data = await parseApiJson<Partial<LoginLookupResponse>>(res, '/api/auth/login/lookup');
  if (!res.ok || (data.authMethod !== 'EMAIL' && data.authMethod !== 'AUTHENTICATOR')) {
    throw new Error(data.error || 'Invalid credentials.');
  }
  return {
    authMethod: data.authMethod,
    displayIdentifier: data.displayIdentifier || identifier,
  };
}

export async function signInWithAwsPassword(
  identifier: string,
  password: string
): Promise<MfaChallengeResponse> {
  const res = await apiFetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, password, credentialType: 'EMAIL' }),
  });
  const data = await parseApiJson<Partial<MfaChallengeResponse>>(res, '/api/auth/login');
  if (!res.ok || !data.challengeId) {
    throw new Error(data.error || 'Invalid credentials.');
  }
  return {
    mfaRequired: true,
    authMethod: 'EMAIL',
    challengeId: data.challengeId,
    maskedEmail: data.maskedEmail || 'your verified email',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
    maxAttempts: Number(data.maxAttempts || 5),
  };
}

export async function signInWithAwsAuthenticator(
  identifier: string,
  totpCode: string
): Promise<User> {
  const res = await apiFetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, totpCode, credentialType: 'AUTHENTICATOR' }),
  });
  const data = await parseApiJson<{
    token?: string;
    expiresAt?: number;
    authMethod?: PrimaryAuthMethod;
    user?: { uid: string; email: string; displayName: string; authMethod?: PrimaryAuthMethod };
  }>(res, '/api/auth/login');
  if (!res.ok || !data.token || !data.user) {
    throw new Error(data.error || 'Invalid authenticator verification code.');
  }
  return setAwsSession(
    data.token,
    Number(data.expiresAt || Date.now() + 12 * 3600_000),
    { ...data.user, authMethod: data.authMethod || 'AUTHENTICATOR' }
  );
}

export async function resendLoginOtp(challengeId: string): Promise<MfaChallengeResponse> {
  const isPendingSignup = challengeId.startsWith('sig_');
  const endpoint = isPendingSignup ? '/api/auth/signup/resend' : '/api/auth/login/resend-otp';
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(isPendingSignup ? { signupId: challengeId } : { challengeId }),
  });
  const data = await parseApiJson<Partial<MfaChallengeResponse> & { signupId?: string; retryAfterSeconds?: number }>(
    res,
    endpoint
  );
  const nextId = data.challengeId || data.signupId;
  if (!res.ok || !nextId) {
    throw new Error(data.error || 'Unable to resend verification code.');
  }
  return {
    mfaRequired: true,
    authMethod: 'EMAIL',
    challengeId: nextId,
    maskedEmail: data.maskedEmail || 'your verified email',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
    maxAttempts: Number(data.maxAttempts || 5),
  };
}

export async function verifyLoginOtp(challengeId: string, code: string): Promise<User> {
  const isPendingSignup = challengeId.startsWith('sig_');
  const endpoint = isPendingSignup ? '/api/auth/signup/verify' : '/api/auth/login/verify-otp';
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      isPendingSignup
        ? { signupId: challengeId, code, credentialType: 'EMAIL' }
        : { challengeId, code }
    ),
  });
  const data = await parseApiJson<{
    token?: string;
    expiresAt?: number;
    authMethod?: PrimaryAuthMethod;
    user?: { uid: string; email: string; displayName: string; authMethod?: PrimaryAuthMethod };
    remainingAttempts?: number;
    sessionInvalidated?: boolean;
  }>(res, endpoint);
  if (!res.ok || !data.token || !data.user) {
    const err = new Error(data.error || 'Verification failed.') as Error & {
      remainingAttempts?: number;
      sessionInvalidated?: boolean;
    };
    err.remainingAttempts = data.remainingAttempts;
    err.sessionInvalidated = data.sessionInvalidated;
    throw err;
  }
  return setAwsSession(
    data.token,
    Number(data.expiresAt || Date.now() + 12 * 3600_000),
    { ...data.user, authMethod: data.authMethod || 'EMAIL' }
  );
}

export async function startAwsSignup(params: {
  email: string;
  username?: string;
  displayName?: string;
  department?: string;
  phone?: string;
  requestedRole?: 'operator' | 'viewer';
  authMethod: PrimaryAuthMethod;
  password?: string;
  confirmPassword?: string;
}): Promise<SignupStartResponse> {
  const res = await apiFetch('/api/auth/signup/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await parseApiJson<{
    signupId?: string;
    challengeId?: string;
    authMethod?: PrimaryAuthMethod;
    maskedEmail?: string;
    qrDataUrl?: string;
    secretBase32?: string;
    expiresInSeconds?: number;
    resendCooldownSeconds?: number;
    maxAttempts?: number;
  }>(res, '/api/auth/signup/start');
  if (!res.ok || !data.signupId) {
    throw new Error(data.error || 'Unable to start account registration.');
  }
  if (data.authMethod === 'AUTHENTICATOR') {
    return {
      signupId: data.signupId,
      challengeId: data.challengeId || data.signupId,
      authMethod: 'AUTHENTICATOR',
      verificationRequired: true,
      qrDataUrl: data.qrDataUrl || '',
      secretBase32: data.secretBase32 || '',
      expiresInSeconds: Number(data.expiresInSeconds || 900),
      maxAttempts: Number(data.maxAttempts || 5),
    };
  }
  return {
    signupId: data.signupId,
    challengeId: data.challengeId || data.signupId,
    authMethod: 'EMAIL',
    verificationRequired: true,
    maskedEmail: data.maskedEmail || 'your verified email',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
    maxAttempts: Number(data.maxAttempts || 5),
  };
}

export async function resendAwsSignupOtp(signupId: string): Promise<{
  signupId: string;
  maskedEmail: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
}> {
  const res = await apiFetch('/api/auth/signup/resend', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signupId }),
  });
  const data = await parseApiJson<{
    signupId?: string;
    maskedEmail?: string;
    expiresInSeconds?: number;
    resendCooldownSeconds?: number;
  }>(res, '/api/auth/signup/resend');
  if (!res.ok || !data.signupId) {
    throw new Error(data.error || 'Unable to resend sign-up verification code.');
  }
  return {
    signupId: data.signupId,
    maskedEmail: data.maskedEmail || 'your verified email',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
  };
}

export async function verifyAwsSignup(params: {
  signupId: string;
  code: string;
  credentialType: PrimaryAuthMethod;
  deferSessionActivate?: boolean;
}): Promise<{
  user: PendingSessionActivation['user'];
  pendingActivation: PendingSessionActivation;
  recoveryCodes?: string[];
}> {
  const res = await apiFetch('/api/auth/signup/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      signupId: params.signupId,
      code: params.code,
      credentialType: params.credentialType,
    }),
  });
  const data = await parseApiJson<{
    token?: string;
    expiresAt?: number;
    user?: PendingSessionActivation['user'];
    recoveryCodes?: string[];
    remainingAttempts?: number;
    sessionInvalidated?: boolean;
  }>(res, '/api/auth/signup/verify');
  if (!res.ok || !data.token || !data.user) {
    const err = new Error(data.error || 'Sign-up verification failed.') as Error & {
      remainingAttempts?: number;
      sessionInvalidated?: boolean;
    };
    err.remainingAttempts = data.remainingAttempts;
    err.sessionInvalidated = data.sessionInvalidated;
    throw err;
  }

  const pendingActivation: PendingSessionActivation = {
    token: data.token,
    expiresAt: Number(data.expiresAt || Date.now() + 12 * 3600_000),
    user: { ...data.user, authMethod: data.user.authMethod || params.credentialType },
  };
  if (!params.deferSessionActivate) {
    setAwsSession(pendingActivation.token, pendingActivation.expiresAt, pendingActivation.user);
  }
  return {
    user: pendingActivation.user,
    pendingActivation,
    recoveryCodes: Array.isArray(data.recoveryCodes) ? data.recoveryCodes : undefined,
  };
}

export async function registerWithAwsPassword(params: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<MfaChallengeResponse> {
  const res = await startAwsSignup({
    email: params.email,
    password: params.password,
    displayName: params.displayName,
    authMethod: 'EMAIL',
  });
  if (res.authMethod !== 'EMAIL') {
    throw new Error('Unexpected authentication method returned.');
  }
  return {
    mfaRequired: true,
    authMethod: 'EMAIL',
    challengeId: res.challengeId,
    maskedEmail: res.maskedEmail,
    expiresInSeconds: res.expiresInSeconds,
    resendCooldownSeconds: res.resendCooldownSeconds,
    maxAttempts: res.maxAttempts,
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
    authMethod: 'EMAIL',
    challengeId: data.challengeId,
    maskedEmail: data.maskedEmail || 'your verified email',
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: Number(data.resendCooldownSeconds || 60),
    maxAttempts: Number(data.maxAttempts || 5),
  };
}

export async function startAuthenticatorRecovery(params: {
  identifier: string;
  recoveryCode: string;
}): Promise<{
  rebindId: string;
  qrDataUrl: string;
  secretBase32: string;
  expiresInSeconds: number;
  remainingRecoveryCodes: number;
}> {
  const res = await apiFetch('/api/auth/authenticator-recovery/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await parseApiJson<{
    rebindId?: string;
    qrDataUrl?: string;
    secretBase32?: string;
    expiresInSeconds?: number;
    remainingRecoveryCodes?: number;
  }>(res, '/api/auth/authenticator-recovery/start');
  if (!res.ok || !data.rebindId || !data.qrDataUrl || !data.secretBase32) {
    throw new Error(data.error || 'Unable to start authenticator device recovery.');
  }
  return {
    rebindId: data.rebindId,
    qrDataUrl: data.qrDataUrl,
    secretBase32: data.secretBase32,
    expiresInSeconds: Number(data.expiresInSeconds || 600),
    remainingRecoveryCodes: Number(data.remainingRecoveryCodes || 0),
  };
}

export async function completeAuthenticatorRecovery(params: {
  rebindId: string;
  totpCode: string;
}): Promise<{
  rebound: true;
  recoveryCodes: string[];
  message: string;
}> {
  const res = await apiFetch('/api/auth/authenticator-recovery/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await parseApiJson<{
    rebound?: boolean;
    recoveryCodes?: string[];
    message?: string;
  }>(res, '/api/auth/authenticator-recovery/complete');
  if (!res.ok || !data.rebound || !Array.isArray(data.recoveryCodes)) {
    throw new Error(data.error || 'Unable to complete authenticator re-bind.');
  }
  return {
    rebound: true,
    recoveryCodes: data.recoveryCodes,
    message:
      data.message ||
      'New authenticator bound and previous sessions signed out. Save your recovery codes and sign in with your authenticator app.',
  };
}

export async function verifyCurrentMethodForChange(params: {
  targetMethod: PrimaryAuthMethod;
  currentPassword?: string;
  currentTotpCode?: string;
  newPassword?: string;
  confirmPassword?: string;
}): Promise<{
  changeId: string;
  fromMethod: PrimaryAuthMethod;
  toMethod: PrimaryAuthMethod;
  qrDataUrl?: string;
  secretBase32?: string;
  maskedEmail?: string;
  expiresInSeconds: number;
  resendCooldownSeconds?: number;
  maxAttempts: number;
}> {
  const token = await getActiveBearerToken();
  if (!token) throw new Error('Authentication session required.');
  const res = await apiFetch('/api/auth/change-method/verify-current', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(params),
  });
  const data = await parseApiJson<{
    changeId?: string;
    fromMethod?: PrimaryAuthMethod;
    toMethod?: PrimaryAuthMethod;
    qrDataUrl?: string;
    secretBase32?: string;
    maskedEmail?: string;
    expiresInSeconds?: number;
    resendCooldownSeconds?: number;
    maxAttempts?: number;
  }>(res, '/api/auth/change-method/verify-current');
  if (!res.ok || !data.changeId || !data.fromMethod || !data.toMethod) {
    if (res.status === 401 && data.error?.toLowerCase().includes('session')) {
      invalidateLocalSession(data.error);
    }
    throw new Error(data.error || 'Unable to verify current authentication method.');
  }
  return {
    changeId: data.changeId,
    fromMethod: data.fromMethod,
    toMethod: data.toMethod,
    qrDataUrl: data.qrDataUrl,
    secretBase32: data.secretBase32,
    maskedEmail: data.maskedEmail,
    expiresInSeconds: Number(data.expiresInSeconds || 300),
    resendCooldownSeconds: data.resendCooldownSeconds,
    maxAttempts: Number(data.maxAttempts || 5),
  };
}

export async function confirmAuthMethodChange(params: {
  changeId: string;
  code: string;
}): Promise<{
  changed: true;
  authMethod: PrimaryAuthMethod;
  twoFactorMethod: 'totp' | 'email_otp';
  recoveryCodes?: string[];
}> {
  const token = await getActiveBearerToken();
  if (!token) throw new Error('Authentication session required.');
  const res = await apiFetch('/api/auth/change-method/confirm', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(params),
  });
  const data = await parseApiJson<{
    changed?: boolean;
    authMethod?: PrimaryAuthMethod;
    twoFactorMethod?: 'totp' | 'email_otp';
    token?: string;
    expiresAt?: number;
    recoveryCodes?: string[];
    remainingAttempts?: number;
  }>(res, '/api/auth/change-method/confirm');
  if (!res.ok || !data.changed || !data.authMethod || !data.token) {
    const err = new Error(data.error || 'Unable to switch authentication method.') as Error & {
      remainingAttempts?: number;
    };
    err.remainingAttempts = data.remainingAttempts;
    throw err;
  }
  updateActiveAwsToken(
    data.token,
    Number(data.expiresAt || Date.now() + 12 * 3600_000),
    data.authMethod
  );
  return {
    changed: true,
    authMethod: data.authMethod,
    twoFactorMethod: data.twoFactorMethod || (data.authMethod === 'AUTHENTICATOR' ? 'totp' : 'email_otp'),
    recoveryCodes: Array.isArray(data.recoveryCodes) ? data.recoveryCodes : undefined,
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
