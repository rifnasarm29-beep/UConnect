/**
 * Public AWS Amplify Gen 3 backend configuration.
 * Only publishable non-secret values belong in VITE_* browser variables.
 * Never store database passwords, service keys, or SMTP/SMS secrets here.
 */

export interface AmplifyPublicConfig {
  backendUrl: string;
  publishableKey: string;
  environment: 'development' | 'preview' | 'production';
  configured: boolean;
}

function normalizeHttpOrigin(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

function readEnv(key: string): string {
  if (typeof import.meta === 'undefined' || !import.meta.env) return '';
  const val = (import.meta.env as Record<string, unknown>)[key];
  return typeof val === 'string' ? val.trim() : '';
}

export function getAmplifyConfig(): AmplifyPublicConfig {
  const backendUrl = normalizeHttpOrigin(readEnv('VITE_AMPLIFY_BACKEND_URL'));
  const publishableKey = readEnv('VITE_AMPLIFY_PUBLISHABLE_KEY');
  const rawEnv = readEnv('VITE_APP_ENV').toLowerCase();
  const environment: AmplifyPublicConfig['environment'] =
    rawEnv === 'production' ? 'production' : rawEnv === 'preview' ? 'preview' : 'development';

  return {
    backendUrl,
    publishableKey,
    environment,
    configured: Boolean(backendUrl && publishableKey),
  };
}

export function isAmplifyBackendConfigured(): boolean {
  return getAmplifyConfig().configured;
}
