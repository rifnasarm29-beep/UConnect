import { getAmplifyConfig } from './amplifyConfig.ts';
import { setAmplifySessionJwt } from './amplifyDataClient.ts';

/**
 * Lightweight client for AWS Amplify Gen 3 managed Better Auth.
 * Stores session JWT strictly in JavaScript memory (never localStorage).
 */
export interface AmplifyAuthUser {
  id: string;
  email: string;
  name?: string;
  emailVerified?: boolean;
}

export interface AmplifyAuthSession {
  token: string;
  user: AmplifyAuthUser;
}

function getAuthBaseUrl() {
  const cfg = getAmplifyConfig();
  if (!cfg.configured) {
    throw new Error(
      'Amplify Gen 3 Auth is not configured. Set VITE_AMPLIFY_BACKEND_URL and VITE_AMPLIFY_PUBLISHABLE_KEY.'
    );
  }
  return cfg;
}

function authHeaders(token?: string | null): Record<string, string> {
  const cfg = getAuthBaseUrl();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    apikey: cfg.publishableKey,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function readAuthJson<T>(res: Response, endpoint: string): Promise<T> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new Error(`Amplify Auth endpoint ${endpoint} returned HTTP ${res.status} (${contentType || 'no content-type'}).`);
  }
  const data = (await res.json()) as T & { error?: string; message?: string };
  if (!res.ok) {
    throw new Error(data.message || data.error || `Authentication request failed (${res.status}).`);
  }
  return data;
}

export async function amplifySignInEmailPassword(email: string, password: string): Promise<AmplifyAuthSession> {
  const cfg = getAuthBaseUrl();
  const res = await fetch(`${cfg.backendUrl}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ email: email.trim().toLowerCase(), password }),
  });
  const data = await readAuthJson<{ token?: string; user?: AmplifyAuthUser }>(res, '/api/auth/sign-in/email');
  if (!data.token || !data.user) {
    throw new Error('Sign-in succeeded but no session token was returned.');
  }
  setAmplifySessionJwt(data.token);
  return { token: data.token, user: data.user };
}

export async function amplifySignUpEmailPassword(params: {
  email: string;
  password: string;
  name: string;
}): Promise<AmplifyAuthSession> {
  const cfg = getAuthBaseUrl();
  const res = await fetch(`${cfg.backendUrl}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      email: params.email.trim().toLowerCase(),
      password: params.password,
      name: params.name.trim(),
    }),
  });
  const data = await readAuthJson<{ token?: string; user?: AmplifyAuthUser }>(res, '/api/auth/sign-up/email');
  if (!data.token || !data.user) {
    throw new Error('Account created; please verify your email before signing in.');
  }
  setAmplifySessionJwt(data.token);
  return { token: data.token, user: data.user };
}

export async function amplifySendEmailOtp(
  email: string,
  type: 'sign-in' | 'email-verification' | 'forget-password' = 'sign-in'
): Promise<{ success: boolean }> {
  const cfg = getAuthBaseUrl();
  const res = await fetch(`${cfg.backendUrl}/api/auth/email-otp/send-verification-otp`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ email: email.trim().toLowerCase(), type }),
  });
  return readAuthJson<{ success: boolean }>(res, '/api/auth/email-otp/send-verification-otp');
}

export async function amplifySignInEmailOtp(email: string, otp: string): Promise<AmplifyAuthSession> {
  const cfg = getAuthBaseUrl();
  const res = await fetch(`${cfg.backendUrl}/api/auth/sign-in/email-otp`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ email: email.trim().toLowerCase(), otp: otp.replace(/\s+/g, '') }),
  });
  const data = await readAuthJson<{ token?: string; user?: AmplifyAuthUser }>(res, '/api/auth/sign-in/email-otp');
  if (!data.token || !data.user) {
    throw new Error('OTP verification succeeded but no session token was returned.');
  }
  setAmplifySessionJwt(data.token);
  return { token: data.token, user: data.user };
}

export async function amplifySignOut(token?: string | null): Promise<void> {
  try {
    const cfg = getAmplifyConfig();
    if (cfg.configured) {
      await fetch(`${cfg.backendUrl}/api/auth/sign-out`, {
        method: 'POST',
        headers: authHeaders(token),
      });
    }
  } finally {
    setAmplifySessionJwt(null);
  }
}
