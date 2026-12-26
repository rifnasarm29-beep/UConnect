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
}

// In-memory session state (never stored in localStorage/sessionStorage)
let currentAwsSession: {
  user: User;
  token: string;
  expiresAt: number;
} | null = null;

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
  notifyListeners();
  return wrapped;
}

export const auth = {
  get currentUser(): User | null {
    return getEffectiveUser();
  },
};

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

export async function signOut(_authInstance?: typeof auth): Promise<void> {
  currentAwsSession = null;
  notifyListeners();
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

async function readAuthJsonSafe<T>(res: Response): Promise<T & { error?: string }> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    return {} as T & { error?: string };
  }
  try {
    return (await res.json()) as T & { error?: string };
  } catch {
    return {} as T & { error?: string };
  }
}

export async function fetchAwsAuthStatus(): Promise<AwsAuthStatus> {
  const res = await fetch('/api/auth/status');
  const data = await readAuthJsonSafe<AwsAuthStatus>(res);
  if (!res.ok || !('superAdminEmail' in data)) {
    throw new Error(data.error || 'AWS authentication backend (/api/auth/status) is unreachable.');
  }
  return data;
}

export async function signInWithAwsPassword(email: string, password: string): Promise<User> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const data = await readAuthJsonSafe<{
    token?: string;
    expiresAt?: number;
    user?: { uid: string; email: string; displayName: string };
  }>(res);
  if (!res.ok || !data.token || !data.user) {
    throw new Error(data.error || 'Invalid email or password.');
  }
  return setAwsSession(data.token, Number(data.expiresAt || Date.now() + 12 * 3600_000), data.user);
}

export async function registerWithAwsPassword(params: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<User> {
  const res = await fetch('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await readAuthJsonSafe<{
    token?: string;
    expiresAt?: number;
    user?: { uid: string; email: string; displayName: string };
  }>(res);
  if (!res.ok || !data.token || !data.user) {
    throw new Error(data.error || 'Unable to create account.');
  }
  return setAwsSession(data.token, Number(data.expiresAt || Date.now() + 12 * 3600_000), data.user);
}

export async function claimSuperAdminWithAwsPassword(params: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<User> {
  const res = await fetch('/api/auth/claim-super-admin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await readAuthJsonSafe<{
    token?: string;
    expiresAt?: number;
    user?: { uid: string; email: string; displayName: string };
  }>(res);
  if (!res.ok || !data.token || !data.user) {
    throw new Error(data.error || 'Unable to set Super Admin password.');
  }
  return setAwsSession(data.token, Number(data.expiresAt || Date.now() + 12 * 3600_000), data.user);
}
