function normalizeConfiguredApiBaseUrl(rawValue: unknown): string {
  if (typeof rawValue !== 'string') return '';
  const trimmed = rawValue.trim().replace(/\/+$/, '');
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.host) return '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/api$/i, '');
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return '';
  }
}

const RAW_API_BASE_URL = normalizeConfiguredApiBaseUrl(
  typeof import.meta !== 'undefined' ? import.meta.env?.VITE_API_BASE_URL : ''
);

export function getConfiguredApiBaseUrl(): string {
  return RAW_API_BASE_URL;
}

export function apiUrl(path: string): string {
  if (!path) return RAW_API_BASE_URL || '/';
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = `/${path.replace(/^\/+/, '').replace(/\/{2,}/g, '/')}`;
  return RAW_API_BASE_URL ? `${RAW_API_BASE_URL}${normalized}` : normalized;
}

export function describeTargetUrl(path: string): string {
  const resolved = apiUrl(path);
  if (/^https?:\/\//i.test(resolved)) return resolved;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${resolved}`;
  }
  return resolved;
}

export class ApiBackendUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiBackendUnreachableError';
  }
}

export function createBackendUnreachableError(pathOrUrl: string, detail?: string): ApiBackendUnreachableError {
  const triedUrl = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : describeTargetUrl(pathOrUrl);
  const isAmplifyManagedBackend = triedUrl.includes('.backend.amplify.app');
  if (isAmplifyManagedBackend) {
    return new ApiBackendUnreachableError(
      `Express backend unreachable at ${triedUrl} — this is Amplify Gen 3's managed backend (*.backend.amplify.app), not Express on AWS App Runner. Check VITE_API_BASE_URL and the App Runner service status.`
    );
  }
  const suffix = detail ? ` (${detail})` : '';
  return new ApiBackendUnreachableError(
    `Express API backend unreachable at ${triedUrl}${suffix}. Check VITE_API_BASE_URL and the AWS App Runner service status.`
  );
}

export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const url = apiUrl(path);
  try {
    return await fetch(url, init);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err || 'Network error');
    throw createBackendUnreachableError(url, reason);
  }
}

export async function parseApiJson<T>(
  res: Response,
  endpointLabel: string
): Promise<T & { error?: string }> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const triedUrl = res.url || describeTargetUrl(endpointLabel);
  if (!contentType.includes('application/json')) {
    throw createBackendUnreachableError(
      triedUrl,
      `HTTP ${res.status} ${contentType || 'no content-type'} instead of JSON`
    );
  }
  try {
    return (await res.json()) as T & { error?: string };
  } catch {
    throw createBackendUnreachableError(triedUrl, `Invalid JSON response (HTTP ${res.status})`);
  }
}
