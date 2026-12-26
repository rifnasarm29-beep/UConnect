function normalizeConfiguredApiBaseUrl(rawValue: unknown): string {
  if (typeof rawValue !== 'string') return '';
  const trimmed = rawValue.trim().replace(/\/+$/, '');
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.host) return '';
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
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
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return RAW_API_BASE_URL ? `${RAW_API_BASE_URL}${normalized}` : normalized;
}

export class ApiBackendUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiBackendUnreachableError';
  }
}

export async function parseApiJson<T>(
  res: Response,
  endpointLabel: string
): Promise<T & { error?: string }> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    const isAmplifyManagedBackend = RAW_API_BASE_URL.includes('.backend.amplify.app');
    const targetHint = RAW_API_BASE_URL
      ? `configured backend (${RAW_API_BASE_URL})`
      : 'current origin (/api/*)';
    throw new ApiBackendUnreachableError(
      isAmplifyManagedBackend
        ? `VITE_API_BASE_URL points to Amplify Gen 3's managed BaaS (${RAW_API_BASE_URL}), which requires Amplify API keys and does not host Express server.ts routes (${endpointLabel}). Deploy server.ts via AWS App Runner (apprunner.yaml) and set VITE_API_BASE_URL to your App Runner HTTPS URL + ALLOWED_ORIGINS.`
        : `Express API backend is unreachable at ${targetHint} — ${endpointLabel} returned HTTP ${res.status} (${contentType || 'no content-type'}) instead of JSON. On AWS Amplify Gen 3, uconnect.amplify.app serves static files only: deploy server.ts via AWS App Runner (apprunner.yaml) and set VITE_API_BASE_URL + ALLOWED_ORIGINS.`
    );
  }
  try {
    return (await res.json()) as T & { error?: string };
  } catch {
    throw new ApiBackendUnreachableError(
      `Invalid JSON response received from ${endpointLabel} (HTTP ${res.status}).`
    );
  }
}
