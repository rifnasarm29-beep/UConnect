import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import type { Express, Request, Response } from 'express';
import * as OTPAuth from 'otpauth';
import QRCode from 'qrcode';
import {
  formatSriLankaDateTime,
  AUTH_ACTIVITY_LABELS,
  validateNewPassword,
  type AuthActivityType,
} from '../src/lib/passwordPolicy.ts';
import {
  isDatabaseConnectionError,
  type AwsDatabaseService,
  type OtpPurpose,
  type PrimaryAuthMethod,
} from './awsDb.ts';

export const OTP_EXPIRY_SECONDS = 5 * 60; // 5 minutes
export const OTP_RESEND_COOLDOWN_SECONDS = 60; // 60 seconds
export const OTP_MAX_ATTEMPTS = 5;
export const MAX_FAILED_LOGIN_ATTEMPTS = 5;
export const ACCOUNT_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
export const RESET_PROOF_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
export const SESSION_DURATION_MS = 12 * 60 * 60 * 1000; // 12 hours

export interface StaffAuthIdentity {
  uid: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
  authSource: 'aws_password';
  authMethod: PrimaryAuthMethod;
  tokenVersion: number;
}

export type AuthEmailPurpose = 'login_2fa' | 'password_reset' | 'signup_verify' | 'method_change';

export interface AwsAuthConfig {
  db: AwsDatabaseService;
  signingSecret: string;
  salesAdminEmail: string;
  superAdminResetKey?: string;
  sendAuthEmail?: (toEmail: string, code: string, purpose: AuthEmailPurpose) => Promise<boolean>;
  // Legacy alias kept for compatibility with callers checking sendPasswordResetEmail
  sendPasswordResetEmail?: (toEmail: string, code: string) => Promise<boolean>;
}

export function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hexHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function makeUidFromEmail(email: string): string {
  return `aws_${crypto.createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 24)}`;
}

function makeOtpHash(secret: string, sessionId: string, userId: string, code: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`otp:${sessionId}:${userId}:${code}`)
    .digest('hex');
}

function makeProofHash(secret: string, recoveryId: string, proofToken: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`pwd-proof:${recoveryId}:${proofToken}`)
    .digest('hex');
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  try {
    const a = Buffer.from(aHex, 'utf8');
    const b = Buffer.from(bHex, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function deriveTotpEncryptionKey(signingSecret: string): Buffer {
  return crypto.createHash('sha256').update(`uconnect-totp-v1:${signingSecret}`).digest();
}

export function encryptTotpSecret(secretBase32: string, signingSecret: string): string {
  const iv = crypto.randomBytes(12);
  const key = deriveTotpEncryptionKey(signingSecret);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(secretBase32, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `aes256gcm$${iv.toString('hex')}$${authTag.toString('hex')}$${encrypted.toString('hex')}`;
}

export function decryptTotpSecret(storedEnc: string | null | undefined, signingSecret: string): string | null {
  if (!storedEnc) return null;
  const parts = String(storedEnc).split('$');
  if (parts.length !== 4 || parts[0] !== 'aes256gcm') return null;
  try {
    const iv = Buffer.from(parts[1], 'hex');
    const authTag = Buffer.from(parts[2], 'hex');
    const payload = Buffer.from(parts[3], 'hex');
    const key = deriveTotpEncryptionKey(signingSecret);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(payload), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

async function createTotpSecretAndQr(email: string): Promise<{ secretBase32: string; qrDataUrl: string }> {
  const secret = new OTPAuth.Secret({ size: 20 });
  const totp = new OTPAuth.TOTP({
    issuer: 'UConnect',
    label: email,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret,
  });
  const qrDataUrl = await QRCode.toDataURL(totp.toString(), {
    width: 220,
    margin: 1,
    color: { dark: '#0F172A', light: '#FFFFFF' },
  });
  return { secretBase32: secret.base32, qrDataUrl };
}

function verifyTotpCode(secretBase32: string, email: string, code: string): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const totp = new OTPAuth.TOTP({
    issuer: 'UConnect',
    label: email,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  return totp.validate({ token: code, window: 1 }) !== null;
}

function hashRecoveryCode(signingSecret: string, rawCode: string): string {
  const normalized = rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return crypto.createHmac('sha256', signingSecret).update(`uarc-v1:${normalized}`).digest('hex');
}

function generateRecoveryCodeSet(
  signingSecret: string,
  count = 8
): { plainCodes: string[]; hashes: string[] } {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const plainCodes: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    let raw = '';
    for (let j = 0; j < 12; j += 1) {
      raw += alphabet[crypto.randomInt(0, alphabet.length)];
    }
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
    plainCodes.push(formatted);
    hashes.push(hashRecoveryCode(signingSecret, formatted));
  }
  return { plainCodes, hashes };
}

function maskEmail(email: string): string {
  const clean = email.trim().toLowerCase();
  const at = clean.indexOf('@');
  if (at <= 0) return '***';
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}${'*'.repeat(Math.max(2, local.length - prefix.length))}@${domain}`;
}

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 120);
  }
  return (req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 120);
}

function parseDeviceBrowser(userAgentRaw: string | undefined): string {
  const ua = String(userAgentRaw || '').trim();
  if (!ua) return 'Unknown device';

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';
  else if (/curl\//i.test(ua)) browser = 'API Client (curl)';
  else if (/node|undici/i.test(ua)) browser = 'API Client (Node)';

  let os = '';
  if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return os ? `${browser} / ${os}` : browser;
}

function signStaffToken(payload: Record<string, unknown>, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`aws-staff:${encoded}`).digest('base64url');
  return `aws_staff_${encoded}.${sig}`;
}

function verifyStaffToken(token: string, secret: string): {
  uid: string;
  email: string;
  displayName: string;
  exp: number;
  tv: number;
} | null {
  if (!token || !token.startsWith('aws_staff_')) return null;
  const body = token.slice('aws_staff_'.length);
  const parts = body.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`aws-staff:${encoded}`)
    .digest('base64url');
  if (!timingSafeHexEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      typ?: string;
      uid?: string;
      email?: string;
      displayName?: string;
      exp?: number;
      tv?: number;
    };
    if (parsed.typ !== 'aws_staff_session' || !parsed.uid || !parsed.email) return null;
    if (typeof parsed.exp !== 'number' || Date.now() > parsed.exp) return null;
    if (typeof parsed.tv !== 'number' || !Number.isInteger(parsed.tv) || parsed.tv < 1) return null;
    return {
      uid: parsed.uid,
      email: parsed.email,
      displayName: parsed.displayName || parsed.email,
      exp: parsed.exp,
      tv: parsed.tv,
    };
  } catch {
    return null;
  }
}

export async function verifyBearerStaffIdentity(
  req: Request,
  cfg: AwsAuthConfig
): Promise<
  | { ok: true; identity: StaffAuthIdentity }
  | { ok: false; status: number; error: string; code?: string }
> {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) {
    return { ok: false, status: 401, error: 'Authentication token is required.' };
  }

  if (!token.startsWith('aws_staff_')) {
    return { ok: false, status: 401, error: 'Invalid or expired AWS staff session token.' };
  }

  const verified = verifyStaffToken(token, cfg.signingSecret);
  if (!verified) {
    return {
      ok: false,
      status: 401,
      error: 'Invalid or expired staff session token. Please sign in again.',
      code: 'SESSION_EXPIRED',
    };
  }

  let resolvedAuthMethod: PrimaryAuthMethod = 'EMAIL';
  try {
    const secStatus = await cfg.db.getUserSecurityStatus(verified.uid);
    if (verified.tv !== secStatus.tokenVersion) {
      return {
        ok: false,
        status: 401,
        error: 'Your session has been invalidated after a security update. Please sign in again.',
        code: 'SESSION_INVALIDATED',
      };
    }

    const userDoc = await cfg.db.getDoc(`users/${verified.uid}`);
    if (userDoc?.data && String(userDoc.data.accountStatus || '') === 'suspended') {
      return {
        ok: false,
        status: 403,
        error: 'Your account has been suspended by the Super User.',
        code: 'ACCOUNT_SUSPENDED',
      };
    }
    if (userDoc?.data?.authMethod === 'AUTHENTICATOR') {
      resolvedAuthMethod = 'AUTHENTICATOR';
    }

    if (secStatus.lockedUntil && Date.now() < Date.parse(secStatus.lockedUntil)) {
      return {
        ok: false,
        status: 403,
        error: 'Your account is temporarily locked due to excessive failed attempts.',
        code: 'ACCOUNT_LOCKED',
      };
    }
  } catch (err) {
    if (isDatabaseConnectionError(err)) {
      return {
        ok: false,
        status: 503,
        error: 'Database temporarily unavailable. Please retry in a moment.',
      };
    }
    return { ok: false, status: 500, error: 'Unable to validate authentication session.' };
  }

  return {
    ok: true,
    identity: {
      uid: verified.uid,
      email: verified.email,
      displayName: verified.displayName,
      emailVerified: true,
      authSource: 'aws_password',
      authMethod: resolvedAuthMethod,
      tokenVersion: verified.tv,
    },
  };
}

function getEmailSender(cfg: AwsAuthConfig): ((to: string, code: string, purpose: AuthEmailPurpose) => Promise<boolean>) | null {
  if (cfg.sendAuthEmail) return cfg.sendAuthEmail;
  if (cfg.sendPasswordResetEmail) {
    return (to, code) => cfg.sendPasswordResetEmail!(to, code);
  }
  return null;
}

export function mountAwsAuthRoutes(app: Express, cfg: AwsAuthConfig) {
  const rateBuckets = new Map<string, { count: number; resetAt: number }>();

  function checkRateLimit(req: Request, res: Response, maxPerMin = 20, bucketTag?: string): boolean {
    const key = `${getClientIp(req)}:${bucketTag || req.path}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (bucket.count >= maxPerMin) {
      res.status(429).json({
        error: 'Too many authentication attempts. Please wait a minute before trying again.',
      });
      return false;
    }
    bucket.count += 1;
    return true;
  }

  async function logEvent(
    req: Request,
    params: {
      userId?: string;
      userName?: string;
      email?: string;
      authMethod?: PrimaryAuthMethod | '';
      activityType: AuthActivityType;
      activityStatus: 'Success' | 'Failed';
      remarks: string;
    }
  ) {
    try {
      await cfg.db.appendAuthAuditLog({
        userId: params.userId || '',
        userName: params.userName || '',
        email: params.email || '',
        authMethod: params.authMethod || '',
        activityType: params.activityType,
        activityStatus: params.activityStatus,
        ipAddress: getClientIp(req),
        deviceBrowser: parseDeviceBrowser(req.headers['user-agent']),
        remarks: params.remarks,
      });
    } catch (err) {
      console.error('Failed to persist auth audit log:', err);
    }
  }

  async function issueOtpAndSend(
    req: Request,
    params: {
      userId: string;
      userName: string;
      email: string;
      purpose: OtpPurpose;
      isResend?: boolean;
    }
  ): Promise<
    | { ok: true; sessionId: string; maskedEmail: string; expiresInSeconds: number; resendCooldownSeconds: number }
    | { ok: false; status: number; error: string }
  > {
    const sender = getEmailSender(cfg);
    if (!sender) {
      return {
        ok: false,
        status: 503,
        error:
          'Outbound email delivery (SMTP) is not configured on the server. Mandatory verification codes require SMTP_HOST, SMTP_USER, and SMTP_PASS.',
      };
    }

    const sessionId = `otp_${crypto.randomBytes(16).toString('hex')}`;
    const code = String(crypto.randomInt(100_000, 1_000_000));
    const otpHash = makeOtpHash(cfg.signingSecret, sessionId, params.userId, code);
    const now = Date.now();
    const expiresAt = new Date(now + OTP_EXPIRY_SECONDS * 1000).toISOString();
    const resendAvailableAt = new Date(now + OTP_RESEND_COOLDOWN_SECONDS * 1000).toISOString();

    await cfg.db.createOtpSession({
      id: sessionId,
      userId: params.userId,
      email: params.email,
      purpose: params.purpose,
      otpHash,
      expiresAt,
      maxAttempts: OTP_MAX_ATTEMPTS,
      resendAvailableAt,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
    });

    const delivered = await sender(params.email, code, params.purpose);
    if (!delivered) {
      await cfg.db.invalidateActiveOtpSessions(params.userId, params.purpose);
      return {
        ok: false,
        status: 503,
        error: 'Unable to send verification code email right now. Please contact IT support.',
      };
    }

    await logEvent(req, {
      userId: params.userId,
      userName: params.userName,
      email: params.email,
      authMethod: 'EMAIL',
      activityType: params.isResend ? 'OTP_RESENT' : 'OTP_GENERATED',
      activityStatus: 'Success',
      remarks:
        params.purpose === 'password_reset'
          ? params.isResend
            ? 'New password recovery OTP issued; previous OTP invalidated.'
            : 'Password recovery OTP generated and dispatched to verified email.'
          : params.isResend
            ? 'New sign-in verification OTP issued; previous OTP invalidated.'
            : 'Sign-in two-step verification OTP generated and dispatched to verified email.',
    });

    return {
      ok: true,
      sessionId,
      maskedEmail: maskEmail(params.email),
      expiresInSeconds: OTP_EXPIRY_SECONDS,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    };
  }

  async function requireSuperAdmin(req: Request): Promise<
    | { ok: true; identity: StaffAuthIdentity }
    | { ok: false; status: number; error: string }
  > {
    const authRes = await verifyBearerStaffIdentity(req, cfg);
    if (!authRes.ok) return authRes;
    const { identity } = authRes;
    if (identity.email.toLowerCase() === cfg.salesAdminEmail.toLowerCase()) {
      return { ok: true, identity };
    }
    const profileDoc = await cfg.db.getDoc(`users/${identity.uid}`);
    const role = String(profileDoc?.data?.role || '');
    if (role === 'super_admin' && String(profileDoc?.data?.accountStatus || '') === 'active') {
      return { ok: true, identity };
    }
    return {
      ok: false,
      status: 403,
      error: 'Access denied. Authentication & Password Recovery History is restricted to the Super User.',
    };
  }

  function validateSignupMethodChoice(body: Record<string, unknown>):
    | { ok: true; authMethod: PrimaryAuthMethod }
    | { ok: false; error: string } {
    const rawMethod = typeof body.authMethod === 'string' ? body.authMethod.trim().toUpperCase() : '';
    const rawMethods = Array.isArray(body.methods) ? body.methods : null;
    const hasUseEmail = body.useEmail === true;
    const hasUseAuthenticator = body.useAuthenticator === true || body.useTotp === true;
    const hasPasswordField = typeof body.password === 'string' && body.password.length > 0;
    const hasConfirmPwdField = typeof body.confirmPassword === 'string' && body.confirmPassword.length > 0;
    const hasTotpField =
      (typeof body.totpCode === 'string' && body.totpCode.trim().length > 0) ||
      (typeof body.setupToken === 'string' && body.setupToken.trim().length > 0) ||
      (typeof body.totpSecret === 'string' && body.totpSecret.trim().length > 0);

    if (rawMethods && rawMethods.length !== 1) {
      return {
        ok: false,
        error: 'You must choose exactly one primary authentication method: Email verification or Authenticator App.',
      };
    }
    if (hasUseEmail && hasUseAuthenticator) {
      return {
        ok: false,
        error: 'Cannot register both Email verification and Authenticator App for the same account.',
      };
    }
    if (rawMethod !== 'EMAIL' && rawMethod !== 'AUTHENTICATOR') {
      return {
        ok: false,
        error: 'Please select exactly one primary authentication method: EMAIL or AUTHENTICATOR.',
      };
    }
    if (rawMethod === 'EMAIL') {
      if (hasUseAuthenticator || hasTotpField) {
        return {
          ok: false,
          error: 'Cannot register both Email verification and Authenticator App for the same account.',
        };
      }
      return { ok: true, authMethod: 'EMAIL' };
    }
    if (hasUseEmail || hasPasswordField || hasConfirmPwdField) {
      return {
        ok: false,
        error: 'Authenticator App sign-up cannot include a password or Email verification method.',
      };
    }
    return { ok: true, authMethod: 'AUTHENTICATOR' };
  }

  // Auth status: checks whether Super Admin first-run account has been claimed and email delivery readiness
  app.get('/api/auth/status', async (_req: Request, res: Response) => {
    try {
      const superUserRec = await cfg.db.getUserPasswordRecordByEmail(cfg.salesAdminEmail);
      const superAdminPasswordConfigured = Boolean(
        superUserRec &&
          ((superUserRec.authMethod === 'AUTHENTICATOR' && Boolean(superUserRec.totpSecretEnc)) ||
            (superUserRec.passwordHash && superUserRec.passwordHash.startsWith('scrypt$')))
      );
      const emailOtpEnabled = Boolean(getEmailSender(cfg));
      res.json({
        databaseMode: cfg.db.getMode(),
        superAdminEmail: cfg.salesAdminEmail,
        superAdminPasswordConfigured,
        passwordResetEmailEnabled: emailOtpEnabled,
        twoFactorEmailEnabled: emailOtpEnabled,
        superAdminResetKeyConfigured: false,
      });
    } catch (err) {
      if (isDatabaseConnectionError(err)) {
        res.status(503).json({
          error:
            'Database temporarily unavailable. Check Aurora cluster database-1 status and App Runner VPC connectivity.',
        });
        return;
      }
      res.status(500).json({ error: 'Unable to check authentication status.' });
    }
  });

  // First-Run Super Admin Setup (one-time claim — staged in auth_pending_signups until OTP verified)
  app.post('/api/auth/claim-super-admin', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 10)) return;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const confirmPassword =
      typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : undefined;
    const displayName =
      typeof req.body?.displayName === 'string' && req.body.displayName.trim()
        ? req.body.displayName.trim().slice(0, 100)
        : 'Super User';

    if (email !== cfg.salesAdminEmail.toLowerCase()) {
      res.status(403).json({
        error: `First-run claim is restricted to designated Super User (${cfg.salesAdminEmail}).`,
      });
      return;
    }

    const pwdError = validateNewPassword(password, confirmPassword, email);
    if (pwdError) {
      res.status(400).json({ error: pwdError });
      return;
    }

    const sender = getEmailSender(cfg);
    if (!sender) {
      res.status(503).json({
        error:
          'Outbound email delivery (SMTP) is required for mandatory verification before completing Super Admin setup.',
      });
      return;
    }

    try {
      const existing = await cfg.db.getUserPasswordRecordByEmail(email);
      if (
        existing &&
        ((existing.passwordHash && existing.passwordHash.startsWith('scrypt$')) ||
          existing.totpSecretEnc)
      ) {
        res.status(409).json({ error: 'Super Admin account has already been claimed. Please sign in normally.' });
        return;
      }

      const signupId = `sig_${crypto.randomBytes(16).toString('hex')}`;
      const code = String(crypto.randomInt(100_000, 1_000_000));
      const otpHash = makeOtpHash(cfg.signingSecret, signupId, email, code);
      const now = Date.now();
      const expiresAt = new Date(now + OTP_EXPIRY_SECONDS * 1000).toISOString();
      const resendAvailableAt = new Date(now + OTP_RESEND_COOLDOWN_SECONDS * 1000).toISOString();

      await cfg.db.createPendingSignup({
        id: signupId,
        email,
        username: '',
        displayName,
        department: 'Management',
        phone: '',
        requestedRole: 'super_admin',
        authMethod: 'EMAIL',
        passwordHash: hashPasswordScrypt(password),
        otpHash,
        totpSecretEnc: null,
        expiresAt,
        maxAttempts: OTP_MAX_ATTEMPTS,
        resendAvailableAt,
        ipAddress: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
      });

      const delivered = await sender(email, code, 'signup_verify');
      if (!delivered) {
        res.status(503).json({ error: 'Unable to dispatch verification email right now.' });
        return;
      }

      await logEvent(req, {
        userName: displayName,
        email,
        authMethod: 'EMAIL',
        activityType: 'OTP_GENERATED',
        activityStatus: 'Success',
        remarks: 'First-run Super User signup verification OTP generated.',
      });

      res.json({
        mfaRequired: true,
        authMethod: 'EMAIL',
        signupId,
        challengeId: signupId,
        maskedEmail: maskEmail(email),
        expiresInSeconds: OTP_EXPIRY_SECONDS,
        resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
    } catch (err) {
      console.error('Super Admin claim error:', err);
      res.status(500).json({ error: 'Failed to initialize Super Admin setup.' });
    }
  });

  // Step 1 of Strict Sign-Up: Choose exactly ONE method ('EMAIL' or 'AUTHENTICATOR').
  // Account is NEVER created in users table until Step 2 verification succeeds!
  async function handleSignupStart(req: Request, res: Response) {
    if (!checkRateLimit(req, res, 12, 'signup_start')) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 100) : '';
    const department = typeof body.department === 'string' ? body.department.trim().slice(0, 80) : 'Operations';
    const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 32) : '';
    const rawRole = typeof body.requestedRole === 'string' ? body.requestedRole.trim() : 'viewer';
    const requestedRole = rawRole === 'operator' ? 'operator' : 'viewer';

    const methodCheck = validateSignupMethodChoice(body);
    if (!methodCheck.ok) {
      await logEvent(req, {
        email: email.includes('@') ? email : '',
        userName: displayName,
        activityType: 'SIGNUP_FAILED',
        activityStatus: 'Failed',
        remarks: methodCheck.error,
      });
      res.status(400).json({ error: methodCheck.error });
      return;
    }
    const authMethod = methodCheck.authMethod;

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Valid corporate email address is required.' });
      return;
    }
    if (email === cfg.salesAdminEmail.toLowerCase()) {
      res.status(403).json({ error: 'Use Super Admin Setup or Sign In for the designated Super User email.' });
      return;
    }
    if (username && !/^[a-zA-Z0-9._-]{3,40}$/.test(username)) {
      res.status(400).json({
        error: 'Username must be 3 to 40 characters and use only letters, numbers, dots, underscores, or hyphens.',
      });
      return;
    }

    try {
      const existingByEmail = await cfg.db.getUserPasswordRecordByEmail(email);
      if (existingByEmail) {
        await logEvent(req, {
          email,
          userName: displayName,
          authMethod,
          activityType: 'SIGNUP_FAILED',
          activityStatus: 'Failed',
          remarks: 'Sign-up rejected because email is already registered.',
        });
        res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
        return;
      }
      if (username && (await cfg.db.isUsernameTaken(username))) {
        await logEvent(req, {
          email,
          userName: displayName,
          authMethod,
          activityType: 'SIGNUP_FAILED',
          activityStatus: 'Failed',
          remarks: 'Sign-up rejected because username is already taken.',
        });
        res.status(409).json({ error: 'This username is already taken. Please choose another.' });
        return;
      }

      const safeName = displayName || email.split('@')[0];
      const signupId = `sig_${crypto.randomBytes(16).toString('hex')}`;
      const now = Date.now();

      if (authMethod === 'EMAIL') {
        const password = typeof body.password === 'string' ? body.password : '';
        const confirmPassword = typeof body.confirmPassword === 'string' ? body.confirmPassword : undefined;
        const pwdError = validateNewPassword(password, confirmPassword, email);
        if (pwdError) {
          await logEvent(req, {
            email,
            userName: safeName,
            authMethod: 'EMAIL',
            activityType: 'SIGNUP_FAILED',
            activityStatus: 'Failed',
            remarks: pwdError,
          });
          res.status(400).json({ error: pwdError });
          return;
        }

        const sender = getEmailSender(cfg);
        if (!sender) {
          res.status(503).json({
            error:
              'Outbound email delivery (SMTP) is not configured. Email sign-up verification requires SMTP_HOST, SMTP_USER, and SMTP_PASS.',
          });
          return;
        }

        const code = String(crypto.randomInt(100_000, 1_000_000));
        const otpHash = makeOtpHash(cfg.signingSecret, signupId, email, code);
        const expiresAt = new Date(now + OTP_EXPIRY_SECONDS * 1000).toISOString();
        const resendAvailableAt = new Date(now + OTP_RESEND_COOLDOWN_SECONDS * 1000).toISOString();

        await cfg.db.createPendingSignup({
          id: signupId,
          email,
          username,
          displayName: safeName,
          department: department || 'Operations',
          phone,
          requestedRole,
          authMethod: 'EMAIL',
          passwordHash: hashPasswordScrypt(password),
          otpHash,
          totpSecretEnc: null,
          expiresAt,
          maxAttempts: OTP_MAX_ATTEMPTS,
          resendAvailableAt,
          ipAddress: getClientIp(req),
          userAgent: String(req.headers['user-agent'] || ''),
        });

        const delivered = await sender(email, code, 'signup_verify');
        if (!delivered) {
          res.status(503).json({ error: 'Unable to send email verification code right now.' });
          return;
        }

        await logEvent(req, {
          email,
          userName: safeName,
          authMethod: 'EMAIL',
          activityType: 'OTP_GENERATED',
          activityStatus: 'Success',
          remarks: 'Pending EMAIL signup initiated; verification code dispatched (user record not yet created).',
        });

        res.json({
          signupId,
          challengeId: signupId,
          authMethod: 'EMAIL',
          verificationRequired: true,
          maskedEmail: maskEmail(email),
          expiresInSeconds: OTP_EXPIRY_SECONDS,
          resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
          maxAttempts: OTP_MAX_ATTEMPTS,
        });
        return;
      }

      // AUTHENTICATOR path (NO password!)
      const { secretBase32, qrDataUrl } = await createTotpSecretAndQr(email);
      const totpSecretEnc = encryptTotpSecret(secretBase32, cfg.signingSecret);
      const expiresAt = new Date(now + 15 * 60 * 1000).toISOString();
      const resendAvailableAt = new Date(now).toISOString();

      await cfg.db.createPendingSignup({
        id: signupId,
        email,
        username,
        displayName: safeName,
        department: department || 'Operations',
        phone,
        requestedRole,
        authMethod: 'AUTHENTICATOR',
        passwordHash: '',
        otpHash: '',
        totpSecretEnc,
        expiresAt,
        maxAttempts: OTP_MAX_ATTEMPTS,
        resendAvailableAt,
        ipAddress: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
      });

      res.json({
        signupId,
        challengeId: signupId,
        authMethod: 'AUTHENTICATOR',
        verificationRequired: true,
        qrDataUrl,
        secretBase32,
        expiresInSeconds: 900,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
    } catch (err) {
      console.error('Signup start error:', err);
      res.status(500).json({ error: 'Unable to initiate account registration right now.' });
    }
  }

  app.post('/api/auth/signup/start', handleSignupStart);
  app.post('/api/auth/register', handleSignupStart);

  app.post('/api/auth/signup/resend', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 10, 'signup_resend')) return;
    const signupId = typeof req.body?.signupId === 'string' ? req.body.signupId.trim() : '';
    if (!signupId) {
      res.status(400).json({ error: 'Pending signup ID is required.' });
      return;
    }

    try {
      const pending = await cfg.db.getPendingSignup(signupId);
      if (!pending || pending.consumedAt || pending.invalidatedAt) {
        res.status(400).json({ error: 'Sign-up verification session has expired. Please start again.' });
        return;
      }
      if (pending.authMethod !== 'EMAIL') {
        res.status(400).json({ error: 'This sign-up uses an Authenticator App and does not issue email codes.' });
        return;
      }

      const waitMs = Date.parse(pending.resendAvailableAt) - Date.now();
      if (waitMs > 0) {
        const waitSec = Math.ceil(waitMs / 1000);
        res.status(429).json({
          error: `Please wait ${waitSec} second${waitSec === 1 ? '' : 's'} before requesting a new code.`,
          retryAfterSeconds: waitSec,
        });
        return;
      }

      const sender = getEmailSender(cfg);
      if (!sender) {
        res.status(503).json({ error: 'Outbound email delivery (SMTP) is not configured.' });
        return;
      }

      const code = String(crypto.randomInt(100_000, 1_000_000));
      const otpHash = makeOtpHash(cfg.signingSecret, signupId, pending.email, code);
      const now = Date.now();
      const expiresAt = new Date(now + OTP_EXPIRY_SECONDS * 1000).toISOString();
      const resendAvailableAt = new Date(now + OTP_RESEND_COOLDOWN_SECONDS * 1000).toISOString();

      await cfg.db.refreshPendingSignupEmailOtp(signupId, otpHash, expiresAt, resendAvailableAt);
      const delivered = await sender(pending.email, code, 'signup_verify');
      if (!delivered) {
        res.status(503).json({ error: 'Unable to send verification code right now.' });
        return;
      }

      await logEvent(req, {
        email: pending.email,
        userName: pending.displayName,
        authMethod: 'EMAIL',
        activityType: 'OTP_RESENT',
        activityStatus: 'Success',
        remarks: 'New sign-up email verification code issued; previous code invalidated.',
      });

      res.json({
        signupId,
        authMethod: 'EMAIL',
        maskedEmail: maskEmail(pending.email),
        expiresInSeconds: OTP_EXPIRY_SECONDS,
        resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      });
    } catch (err) {
      console.error('Signup resend error:', err);
      res.status(500).json({ error: 'Unable to resend sign-up verification code.' });
    }
  });

  // Step 2 of Strict Sign-Up: Verify Email OTP OR Authenticator TOTP -> ONLY NOW creates user in users table
  app.post('/api/auth/signup/verify', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 20, 'signup_verify')) return;
    const signupId = typeof req.body?.signupId === 'string'
      ? req.body.signupId.trim()
      : typeof req.body?.challengeId === 'string'
        ? req.body.challengeId.trim()
        : '';
    const code = typeof req.body?.code === 'string'
      ? req.body.code.replace(/\s+/g, '')
      : typeof req.body?.totpCode === 'string'
        ? req.body.totpCode.replace(/\s+/g, '')
        : '';
    const submittedCredentialType =
      typeof req.body?.credentialType === 'string' ? req.body.credentialType.trim().toUpperCase() : '';

    if (!signupId || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'Enter the 6-digit verification code.' });
      return;
    }

    try {
      const pending = await cfg.db.getPendingSignup(signupId);
      if (!pending || pending.consumedAt || pending.invalidatedAt) {
        res.status(401).json({ error: 'Sign-up verification session expired or invalid. Please start again.' });
        return;
      }
      if (submittedCredentialType && submittedCredentialType !== pending.authMethod) {
        res.status(400).json({ error: 'Verification code does not match selected sign-up method.' });
        return;
      }
      if (Date.now() > Date.parse(pending.expiresAt)) {
        await logEvent(req, {
          email: pending.email,
          userName: pending.displayName,
          authMethod: pending.authMethod,
          activityType: 'SIGNUP_FAILED',
          activityStatus: 'Failed',
          remarks: 'Pending signup expired before confirmation.',
        });
        res.status(401).json({ error: 'Verification session expired. Please register again.' });
        return;
      }
      if (pending.attempts >= pending.maxAttempts) {
        res.status(423).json({ error: 'Maximum verification attempts reached. Please start sign-up again.' });
        return;
      }

      let verified = false;
      if (pending.authMethod === 'EMAIL') {
        const expectedHash = makeOtpHash(cfg.signingSecret, pending.id, pending.email, code);
        verified = timingSafeHexEqual(expectedHash, pending.otpHash);
      } else {
        const secretBase32 = decryptTotpSecret(pending.totpSecretEnc, cfg.signingSecret);
        if (secretBase32) {
          verified = verifyTotpCode(secretBase32, pending.email, code);
        }
      }

      if (!verified) {
        const updated = await cfg.db.incrementPendingSignupAttempts(pending.id);
        const remaining = Math.max(0, pending.maxAttempts - updated.attempts);
        await logEvent(req, {
          email: pending.email,
          userName: pending.displayName,
          authMethod: pending.authMethod,
          activityType: 'SIGNUP_FAILED',
          activityStatus: 'Failed',
          remarks: `Incorrect sign-up ${pending.authMethod} verification code (${updated.attempts}/${pending.maxAttempts}).`,
        });
        if (updated.invalidated) {
          res.status(423).json({
            error: 'Maximum verification attempts reached. Please start sign-up again.',
            remainingAttempts: 0,
            sessionInvalidated: true,
          });
          return;
        }
        res.status(400).json({
          error: `Incorrect 6-digit code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
          remainingAttempts: remaining,
        });
        return;
      }

      const isSuperAdminClaim =
        pending.email === cfg.salesAdminEmail.toLowerCase() && pending.requestedRole === 'super_admin';
      const assignedRole = isSuperAdminClaim
        ? 'super_admin'
        : pending.requestedRole === 'operator'
          ? 'operator'
          : 'viewer';
      const uid = makeUidFromEmail(pending.email);
      const nowIso = new Date().toISOString();
      const recoverySet =
        pending.authMethod === 'AUTHENTICATOR'
          ? generateRecoveryCodeSet(cfg.signingSecret, 8)
          : null;

      const userProfile: Record<string, unknown> = {
        uid,
        id: uid,
        email: pending.email,
        username: pending.username || '',
        displayName: pending.displayName || pending.email.split('@')[0],
        department: isSuperAdminClaim ? 'Management' : pending.department || 'Operations',
        phone: pending.phone || '',
        role: assignedRole,
        accountStatus: 'active',
        authMethod: pending.authMethod,
        twoFactorVerified: true,
        twoFactorMethod: pending.authMethod === 'AUTHENTICATOR' ? 'totp' : 'email_otp',
        twoFactorEnrolledAt: nowIso,
        canAccessSalesOrder: isSuperAdminClaim || assignedRole === 'operator',
        salesOrderAccessUpdatedBy: isSuperAdminClaim ? pending.email : 'system_onboarding',
        salesOrderAccessUpdatedAt: nowIso,
        canEditCustomerMaster: isSuperAdminClaim,
        customerMasterAccessUpdatedBy: isSuperAdminClaim ? pending.email : '',
        customerMasterAccessUpdatedAt: isSuperAdminClaim ? nowIso : '',
        canEditItemMaster: isSuperAdminClaim,
        itemMasterAccessUpdatedBy: isSuperAdminClaim ? pending.email : '',
        itemMasterAccessUpdatedAt: isSuperAdminClaim ? nowIso : '',
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const createRes = await cfg.db.consumePendingSignupAndCreateUser({
        signupId: pending.id,
        uid,
        userProfile,
        passwordHash: pending.authMethod === 'EMAIL' ? pending.passwordHash : '',
        totpSecretEnc: pending.authMethod === 'AUTHENTICATOR' ? pending.totpSecretEnc : null,
        recoveryCodesHashes: recoverySet ? recoverySet.hashes : [],
      });

      if (!createRes.ok) {
        await logEvent(req, {
          email: pending.email,
          userName: pending.displayName,
          authMethod: pending.authMethod,
          activityType: 'SIGNUP_FAILED',
          activityStatus: 'Failed',
          remarks: createRes.reason,
        });
        res.status(409).json({ error: createRes.reason });
        return;
      }

      const exp = Date.now() + SESSION_DURATION_MS;
      const token = signStaffToken(
        {
          typ: 'aws_staff_session',
          uid,
          email: pending.email,
          displayName: String(userProfile.displayName),
          tv: 1,
          exp,
        },
        cfg.signingSecret
      );

      await logEvent(req, {
        userId: uid,
        userName: String(userProfile.displayName),
        email: pending.email,
        authMethod: pending.authMethod,
        activityType: 'SIGNUP_SUCCESS',
        activityStatus: 'Success',
        remarks: `Account created and verified via ${pending.authMethod}.`,
      });

      res.json({
        created: true,
        token,
        expiresAt: exp,
        user: {
          uid,
          email: pending.email,
          displayName: String(userProfile.displayName),
          emailVerified: true,
          authMethod: pending.authMethod,
        },
        ...(recoverySet ? { recoveryCodes: recoverySet.plainCodes } : {}),
      });
    } catch (err) {
      console.error('Signup verify error:', err);
      res.status(500).json({ error: 'Unable to complete sign-up verification right now.' });
    }
  });

  // Login Step 1: Lookup stored authMethod by identifier (never reveals existence or authMethod for unknown identifiers)
  app.post('/api/auth/login/lookup', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 25, 'login_lookup')) return;
    const rawIdentifier =
      typeof req.body?.identifier === 'string'
        ? req.body.identifier
        : typeof req.body?.email === 'string'
          ? req.body.email
          : '';
    const identifier = rawIdentifier.trim().toLowerCase();

    if (!identifier) {
      res.status(400).json({ error: 'Email address or username is required.' });
      return;
    }

    try {
      const record = await cfg.db.findUserByEmailOrUsername(identifier);
      if (!record) {
        await logEvent(req, {
          email: identifier.includes('@') ? identifier : '',
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: `Sign-in identifier lookup failed for unrecognized identifier (${identifier.slice(0, 64)}).`,
        });
        res.status(401).json({ error: 'Invalid credentials.' });
        return;
      }

      const hasCredential =
        record.authMethod === 'AUTHENTICATOR'
          ? Boolean(record.totpSecretEnc)
          : Boolean(record.passwordHash && record.passwordHash.startsWith('scrypt$'));

      if (!hasCredential) {
        await logEvent(req, {
          userId: record.id,
          userName: String(record.data?.displayName || ''),
          email: String(record.data?.email || ''),
          authMethod: record.authMethod,
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: 'Sign-in lookup blocked because primary credential is not initialized.',
        });
        res.status(401).json({ error: 'Invalid credentials.' });
        return;
      }

      const email = String(record.data?.email || '').toLowerCase();
      res.json({
        authMethod: record.authMethod,
        displayIdentifier: identifier.includes('@') ? maskEmail(email) : identifier,
      });
    } catch (err) {
      if (isDatabaseConnectionError(err)) {
        res.status(503).json({ error: 'Database temporarily unavailable. Please try again.' });
        return;
      }
      console.error('Login lookup error:', err);
      res.status(500).json({ error: 'Unable to verify sign-in details right now.' });
    }
  });

  // Login Step 2: Strict single-method sign-in. Cross-method attempts are unconditionally rejected.
  app.post('/api/auth/login', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 15, 'login')) return;
    const rawIdentifier =
      typeof req.body?.identifier === 'string'
        ? req.body.identifier
        : typeof req.body?.email === 'string'
          ? req.body.email
          : '';
    const identifier = rawIdentifier.trim().toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const rawTotpCode =
      typeof req.body?.totpCode === 'string'
        ? req.body.totpCode
        : typeof req.body?.code === 'string'
          ? req.body.code
          : '';
    const totpCode = rawTotpCode.replace(/\s+/g, '');
    const declaredType =
      typeof req.body?.credentialType === 'string' ? req.body.credentialType.trim().toUpperCase() : '';

    if (!identifier) {
      res.status(400).json({ error: 'Email or username is required.' });
      return;
    }

    try {
      const record = await cfg.db.findUserByEmailOrUsername(identifier);
      if (!record) {
        await logEvent(req, {
          email: identifier.includes('@') ? identifier : '',
          authMethod:
            declaredType === 'AUTHENTICATOR' || (totpCode && !password)
              ? 'AUTHENTICATOR'
              : declaredType === 'EMAIL' || password
                ? 'EMAIL'
                : '',
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: `Failed login attempt for unrecognized identifier (${identifier.slice(0, 64)}).`,
        });
        res.status(401).json({ error: 'Invalid credentials.' });
        return;
      }

      const uid = record.id;
      const email = String(record.data?.email || (identifier.includes('@') ? identifier : '')).toLowerCase();
      const displayName = String(record.data?.displayName || email.split('@')[0] || 'User');
      const storedMethod = record.authMethod;

      const hasPasswordInput = password.length > 0;
      const hasTotpInput = totpCode.length > 0;
      const attemptedMethod: PrimaryAuthMethod | '' =
        declaredType === 'EMAIL' || declaredType === 'AUTHENTICATOR'
          ? (declaredType as PrimaryAuthMethod)
          : hasTotpInput && !hasPasswordInput
            ? 'AUTHENTICATOR'
            : hasPasswordInput && !hasTotpInput
              ? 'EMAIL'
              : '';

      // Reject dual credentials or any credential-type mismatch against stored auth_method
      if (
        (hasPasswordInput && hasTotpInput) ||
        (declaredType === 'EMAIL' && hasTotpInput) ||
        (declaredType === 'AUTHENTICATOR' && hasPasswordInput) ||
        (hasPasswordInput && storedMethod !== 'EMAIL') ||
        (hasTotpInput && storedMethod !== 'AUTHENTICATOR') ||
        (attemptedMethod && attemptedMethod !== storedMethod)
      ) {
        await logEvent(req, {
          userId: uid,
          userName: displayName,
          email,
          authMethod: attemptedMethod || storedMethod,
          activityType: 'LOGIN_METHOD_MISMATCH',
          activityStatus: 'Failed',
          remarks: `Rejected cross-method login attempt (attempted ${attemptedMethod || 'MIXED'} on ${storedMethod} account).`,
        });
        res.status(403).json({ error: 'This account does not use this sign-in method.' });
        return;
      }

      // Check account suspension
      if (String(record.data?.accountStatus || '') === 'suspended') {
        await logEvent(req, {
          userId: uid,
          userName: displayName,
          email,
          authMethod: storedMethod,
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: 'Login blocked because account is suspended.',
        });
        res.status(403).json({ error: 'Your account has been suspended by the Super User.' });
        return;
      }

      // Check temporary lockout
      const secStatus = await cfg.db.getUserSecurityStatus(uid);
      if (secStatus.lockedUntil && Date.now() < Date.parse(secStatus.lockedUntil)) {
        const remainingMin = Math.max(1, Math.ceil((Date.parse(secStatus.lockedUntil) - Date.now()) / 60_000));
        await logEvent(req, {
          userId: uid,
          userName: displayName,
          email,
          authMethod: storedMethod,
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: `Login blocked while account is temporarily locked (~${remainingMin} min remaining).`,
        });
        res.status(423).json({
          error: `Account is temporarily locked due to excessive failed attempts. Try again in ${remainingMin} minute${remainingMin === 1 ? '' : 's'}.`,
        });
        return;
      }

      if (storedMethod === 'AUTHENTICATOR') {
        if (!/^\d{6}$/.test(totpCode)) {
          res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app.' });
          return;
        }
        const secretBase32 = decryptTotpSecret(record.totpSecretEnc, cfg.signingSecret);
        if (!secretBase32 || !verifyTotpCode(secretBase32, email, totpCode)) {
          const prevAttempts =
            secStatus.lockedUntil && Date.now() >= Date.parse(secStatus.lockedUntil)
              ? 0
              : secStatus.failedLoginAttempts;
          const nextAttempts = prevAttempts + 1;

          if (nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS) {
            const lockedUntilIso = new Date(Date.now() + ACCOUNT_LOCKOUT_MS).toISOString();
            await cfg.db.upsertUserSecurityStatus(uid, {
              failedLoginAttempts: nextAttempts,
              lockedUntil: lockedUntilIso,
            });
            await logEvent(req, {
              userId: uid,
              userName: displayName,
              email,
              authMethod: 'AUTHENTICATOR',
              activityType: 'LOGIN_FAILED',
              activityStatus: 'Failed',
              remarks: `Invalid authenticator TOTP code (${nextAttempts}/${MAX_FAILED_LOGIN_ATTEMPTS} failures).`,
            });
            await logEvent(req, {
              userId: uid,
              userName: displayName,
              email,
              authMethod: 'AUTHENTICATOR',
              activityType: 'ACCOUNT_LOCKED',
              activityStatus: 'Failed',
              remarks: `Account temporarily locked for 15 minutes after ${nextAttempts} consecutive failed authenticator attempts.`,
            });
            res.status(423).json({
              error: 'Account temporarily locked for 15 minutes due to excessive failed login attempts.',
            });
            return;
          }

          await cfg.db.upsertUserSecurityStatus(uid, {
            failedLoginAttempts: nextAttempts,
            lockedUntil: null,
          });
          await logEvent(req, {
            userId: uid,
            userName: displayName,
            email,
            authMethod: 'AUTHENTICATOR',
            activityType: 'LOGIN_FAILED',
            activityStatus: 'Failed',
            remarks: `Invalid authenticator TOTP code (${nextAttempts}/${MAX_FAILED_LOGIN_ATTEMPTS} attempts before temporary lock).`,
          });
          res.status(401).json({ error: 'Invalid authenticator verification code.' });
          return;
        }

        const updatedSec = await cfg.db.upsertUserSecurityStatus(uid, {
          failedLoginAttempts: 0,
          lockedUntil: null,
          lastLoginAt: new Date().toISOString(),
        });

        const exp = Date.now() + SESSION_DURATION_MS;
        const token = signStaffToken(
          {
            typ: 'aws_staff_session',
            uid,
            email,
            displayName,
            tv: updatedSec.tokenVersion,
            exp,
          },
          cfg.signingSecret
        );

        await logEvent(req, {
          userId: uid,
          userName: displayName,
          email,
          authMethod: 'AUTHENTICATOR',
          activityType: 'LOGIN_SUCCESS',
          activityStatus: 'Success',
          remarks: 'Authenticated exclusively with primary Authenticator App (TOTP).',
        });

        res.json({
          mfaRequired: false,
          authMethod: 'AUTHENTICATOR',
          token,
          expiresAt: exp,
          user: {
            uid,
            email,
            displayName,
            emailVerified: true,
            authMethod: 'AUTHENTICATOR',
          },
        });
        return;
      }

      // EMAIL path: requires password and triggers Email OTP
      if (!hasPasswordInput) {
        res.status(400).json({ error: 'Password is required.' });
        return;
      }

      if (!record.passwordHash || !verifyPasswordScrypt(password, record.passwordHash)) {
        const prevAttempts =
          secStatus.lockedUntil && Date.now() >= Date.parse(secStatus.lockedUntil)
            ? 0
            : secStatus.failedLoginAttempts;
        const nextAttempts = prevAttempts + 1;

        if (nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS) {
          const lockedUntilIso = new Date(Date.now() + ACCOUNT_LOCKOUT_MS).toISOString();
          await cfg.db.upsertUserSecurityStatus(uid, {
            failedLoginAttempts: nextAttempts,
            lockedUntil: lockedUntilIso,
          });
          await logEvent(req, {
            userId: uid,
            userName: displayName,
            email,
            authMethod: 'EMAIL',
            activityType: 'LOGIN_FAILED',
            activityStatus: 'Failed',
            remarks: `Invalid password (${nextAttempts}/${MAX_FAILED_LOGIN_ATTEMPTS} consecutive failures).`,
          });
          await logEvent(req, {
            userId: uid,
            userName: displayName,
            email,
            authMethod: 'EMAIL',
            activityType: 'ACCOUNT_LOCKED',
            activityStatus: 'Failed',
            remarks: `Account temporarily locked for 15 minutes after ${nextAttempts} consecutive failed login attempts.`,
          });
          res.status(423).json({
            error: 'Account temporarily locked for 15 minutes due to excessive failed login attempts.',
          });
          return;
        }

        await cfg.db.upsertUserSecurityStatus(uid, {
          failedLoginAttempts: nextAttempts,
          lockedUntil: null,
        });
        await logEvent(req, {
          userId: uid,
          userName: displayName,
          email,
          authMethod: 'EMAIL',
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: `Invalid password (${nextAttempts}/${MAX_FAILED_LOGIN_ATTEMPTS} attempts before temporary lock).`,
        });
        res.status(401).json({ error: 'Invalid credentials.' });
        return;
      }

      if (secStatus.failedLoginAttempts > 0 || secStatus.lockedUntil) {
        await cfg.db.upsertUserSecurityStatus(uid, {
          failedLoginAttempts: 0,
          lockedUntil: null,
        });
      }

      const otpResult = await issueOtpAndSend(req, {
        userId: uid,
        userName: displayName,
        email,
        purpose: 'login_2fa',
      });
      if (!otpResult.ok) {
        res.status(otpResult.status).json({ error: otpResult.error });
        return;
      }

      res.json({
        mfaRequired: true,
        authMethod: 'EMAIL',
        challengeId: otpResult.sessionId,
        maskedEmail: otpResult.maskedEmail,
        expiresInSeconds: otpResult.expiresInSeconds,
        resendCooldownSeconds: otpResult.resendCooldownSeconds,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
    } catch (err) {
      if (isDatabaseConnectionError(err)) {
        res.status(503).json({ error: 'Database temporarily unavailable. Please try again.' });
        return;
      }
      console.error('Staff login error:', err);
      res.status(500).json({ error: 'Unable to sign in right now.' });
    }
  });

  // Step 2A: Resend Login OTP (60s cooldown, invalidates previous OTP)
  app.post('/api/auth/login/resend-otp', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 10, 'login_resend')) return;
    const challengeId = typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim() : '';
    if (!challengeId) {
      res.status(400).json({ error: 'Verification session ID is required.' });
      return;
    }

    try {
      const prev = await cfg.db.getOtpSession(challengeId);
      if (!prev || prev.purpose !== 'login_2fa' || prev.consumedAt) {
        res.status(400).json({ error: 'Verification session is no longer active. Please sign in again.' });
        return;
      }

      const waitMs = Date.parse(prev.resendAvailableAt) - Date.now();
      if (waitMs > 0) {
        const waitSec = Math.ceil(waitMs / 1000);
        res.status(429).json({
          error: `Please wait ${waitSec} second${waitSec === 1 ? '' : 's'} before requesting a new verification code.`,
          retryAfterSeconds: waitSec,
        });
        return;
      }

      const userCred = await cfg.db.getUserCredentialById(prev.userId);
      if (userCred && userCred.authMethod !== 'EMAIL') {
        res.status(403).json({ error: 'This account does not use this sign-in method.' });
        return;
      }
      const userName = String(userCred?.data?.displayName || prev.email.split('@')[0]);
      if (String(userCred?.data?.accountStatus || '') === 'suspended') {
        res.status(403).json({ error: 'Your account has been suspended by the Super User.' });
        return;
      }

      const otpResult = await issueOtpAndSend(req, {
        userId: prev.userId,
        userName,
        email: prev.email,
        purpose: 'login_2fa',
        isResend: true,
      });
      if (!otpResult.ok) {
        res.status(otpResult.status).json({ error: otpResult.error });
        return;
      }

      res.json({
        mfaRequired: true,
        authMethod: 'EMAIL',
        challengeId: otpResult.sessionId,
        maskedEmail: otpResult.maskedEmail,
        expiresInSeconds: otpResult.expiresInSeconds,
        resendCooldownSeconds: otpResult.resendCooldownSeconds,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
    } catch (err) {
      console.error('Resend login OTP error:', err);
      res.status(500).json({ error: 'Unable to resend verification code right now.' });
    }
  });

  // Step 2B: Verify Login OTP -> Issues final signed session token containing tokenVersion
  app.post('/api/auth/login/verify-otp', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 20, 'login_verify')) return;
    const challengeId = typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s+/g, '') : '';

    if (!challengeId || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'Enter the 6-digit verification code sent to your email.' });
      return;
    }

    try {
      const session = await cfg.db.getOtpSession(challengeId);
      if (!session || session.purpose !== 'login_2fa') {
        res.status(401).json({ error: 'Verification session not found. Please sign in again.' });
        return;
      }

      const userCred = await cfg.db.getUserCredentialById(session.userId);
      if (userCred && userCred.authMethod !== 'EMAIL') {
        await logEvent(req, {
          userId: session.userId,
          userName: String(userCred.data?.displayName || ''),
          email: session.email,
          authMethod: 'EMAIL',
          activityType: 'LOGIN_METHOD_MISMATCH',
          activityStatus: 'Failed',
          remarks: 'Blocked email OTP completion for an AUTHENTICATOR account.',
        });
        res.status(403).json({ error: 'This account does not use this sign-in method.' });
        return;
      }

      const userName = String(userCred?.data?.displayName || session.email.split('@')[0]);

      if (String(userCred?.data?.accountStatus || '') === 'suspended') {
        res.status(403).json({ error: 'Your account has been suspended by the Super User.' });
        return;
      }

      if (session.consumedAt) {
        res.status(401).json({ error: 'This verification code has already been used. Please sign in again.' });
        return;
      }
      if (session.invalidatedAt) {
        res.status(401).json({ error: 'This verification code is no longer valid. Request a new code or sign in again.' });
        return;
      }
      if (Date.now() > Date.parse(session.expiresAt)) {
        await cfg.db.invalidateActiveOtpSessions(session.userId, 'login_2fa');
        await logEvent(req, {
          userId: session.userId,
          userName,
          email: session.email,
          authMethod: 'EMAIL',
          activityType: 'OTP_EXPIRED',
          activityStatus: 'Failed',
          remarks: 'Expired sign-in OTP submitted after 5-minute validity window.',
        });
        res.status(401).json({ error: 'Verification code has expired. Request a new code to continue.' });
        return;
      }
      if (session.attempts >= session.maxAttempts) {
        await cfg.db.invalidateActiveOtpSessions(session.userId, 'login_2fa');
        res.status(423).json({ error: 'Maximum incorrect verification attempts exceeded. Please sign in again.' });
        return;
      }

      const expectedHash = makeOtpHash(cfg.signingSecret, session.id, session.userId, code);
      if (!timingSafeHexEqual(expectedHash, session.otpHash)) {
        const updated = await cfg.db.incrementOtpAttempts(session.id);
        const remaining = Math.max(0, session.maxAttempts - updated.attempts);
        await logEvent(req, {
          userId: session.userId,
          userName,
          email: session.email,
          authMethod: 'EMAIL',
          activityType: 'OTP_INCORRECT',
          activityStatus: 'Failed',
          remarks: updated.invalidated
            ? `Incorrect sign-in OTP (${updated.attempts}/${session.maxAttempts}). Verification session invalidated.`
            : `Incorrect sign-in OTP (${updated.attempts}/${session.maxAttempts} attempts used).`,
        });

        if (updated.invalidated) {
          res.status(423).json({
            error: 'Maximum of 5 incorrect verification attempts reached. This code has been invalidated—please sign in again.',
            remainingAttempts: 0,
            sessionInvalidated: true,
          });
          return;
        }
        res.status(400).json({
          error: `Incorrect verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
          remainingAttempts: remaining,
        });
        return;
      }

      const consumed = await cfg.db.consumeOtpSession(session.id);
      if (!consumed) {
        res.status(401).json({ error: 'Verification code is expired or already used. Please sign in again.' });
        return;
      }

      const secStatus = await cfg.db.upsertUserSecurityStatus(session.userId, {
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastLoginAt: new Date().toISOString(),
      });

      const exp = Date.now() + SESSION_DURATION_MS;
      const token = signStaffToken(
        {
          typ: 'aws_staff_session',
          uid: session.userId,
          email: session.email,
          displayName: userName,
          tv: secStatus.tokenVersion,
          exp,
        },
        cfg.signingSecret
      );

      await logEvent(req, {
        userId: session.userId,
        userName,
        email: session.email,
        authMethod: 'EMAIL',
        activityType: 'OTP_VERIFIED',
        activityStatus: 'Success',
        remarks: 'Sign-in two-step verification OTP verified successfully.',
      });
      await logEvent(req, {
        userId: session.userId,
        userName,
        email: session.email,
        authMethod: 'EMAIL',
        activityType: 'LOGIN_SUCCESS',
        activityStatus: 'Success',
        remarks: 'Authenticated with EMAIL primary method (password + email verification OTP).',
      });

      res.json({
        token,
        expiresAt: exp,
        authMethod: 'EMAIL',
        user: {
          uid: session.userId,
          email: session.email,
          displayName: userName,
          emailVerified: true,
          authMethod: 'EMAIL',
        },
      });
    } catch (err) {
      console.error('Login OTP verification error:', err);
      res.status(500).json({ error: 'Unable to verify code right now.' });
    }
  });

  // Forgot Password Step 1: Identify account (anti-enumeration — always returns neutral response)
  app.post('/api/auth/password-reset/request', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 10, 'pwd_reset_req')) return;
    const rawIdentifier =
      typeof req.body?.identifier === 'string'
        ? req.body.identifier
        : typeof req.body?.email === 'string'
          ? req.body.email
          : '';
    const identifier = rawIdentifier.trim().toLowerCase();

    if (!identifier) {
      res.status(400).json({ error: 'Enter your registered email address or username.' });
      return;
    }

    if (!getEmailSender(cfg)) {
      res.status(503).json({
        error:
          'Outbound email delivery (SMTP) is not configured on the server. Configure SMTP_HOST, SMTP_USER, and SMTP_PASS to enable self-service password recovery.',
      });
      return;
    }

    const neutralResponse = {
      message:
        'If an eligible account matches your details, a 6-digit verification code has been sent to the registered and verified email address.',
      expiresInSeconds: OTP_EXPIRY_SECONDS,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      maxAttempts: OTP_MAX_ATTEMPTS,
    };

    try {
      const recoveryId = `rec_${crypto.randomBytes(16).toString('hex')}`;
      const record = await cfg.db.findUserByEmailOrUsername(identifier);
      const userEmail = record ? String(record.data?.email || '').toLowerCase() : '';
      const isEligible = Boolean(
        record &&
          record.authMethod === 'EMAIL' &&
          userEmail &&
          String(record.data?.accountStatus || '') !== 'suspended' &&
          record.passwordHash
      );

      if (!isEligible || !record) {
        // Store dummy recovery session so client flow is indistinguishable from registered accounts
        await cfg.db.createPasswordRecoveryRequest({
          id: recoveryId,
          userId: null,
          identifier,
          email: '',
          otpSessionId: null,
          ipAddress: getClientIp(req),
          userAgent: String(req.headers['user-agent'] || ''),
        });
        await logEvent(req, {
          email: identifier.includes('@') ? identifier : '',
          authMethod: record?.authMethod || '',
          activityType: 'FORGOT_PASSWORD_INITIATED',
          activityStatus: 'Failed',
          remarks:
            record && record.authMethod !== 'EMAIL'
              ? 'Password recovery skipped because account uses AUTHENTICATOR method.'
              : 'Password recovery requested for unrecognized or ineligible identifier.',
        });
        res.json({
          ...neutralResponse,
          recoveryId,
        });
        return;
      }

      const displayName = String(record.data?.displayName || userEmail.split('@')[0]);
      await logEvent(req, {
        userId: record.id,
        userName: displayName,
        email: userEmail,
        authMethod: 'EMAIL',
        activityType: 'FORGOT_PASSWORD_INITIATED',
        activityStatus: 'Success',
        remarks: 'Self-service password recovery initiated.',
      });

      const otpResult = await issueOtpAndSend(req, {
        userId: record.id,
        userName: displayName,
        email: userEmail,
        purpose: 'password_reset',
      });
      if (!otpResult.ok) {
        res.status(otpResult.status).json({ error: otpResult.error });
        return;
      }

      await cfg.db.createPasswordRecoveryRequest({
        id: recoveryId,
        userId: record.id,
        identifier,
        email: userEmail,
        otpSessionId: otpResult.sessionId,
        ipAddress: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
      });

      res.json({
        ...neutralResponse,
        recoveryId,
      });
    } catch (err) {
      console.error('Password reset request error:', err);
      res.status(500).json({ error: 'Unable to initiate password recovery right now.' });
    }
  });

  // Forgot Password Step 2: Resend recovery OTP (60s cooldown, anti-enumeration safe)
  app.post('/api/auth/password-reset/resend', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 10, 'pwd_reset_resend')) return;
    const recoveryId = typeof req.body?.recoveryId === 'string' ? req.body.recoveryId.trim() : '';
    if (!recoveryId) {
      res.status(400).json({ error: 'Recovery session ID is required.' });
      return;
    }

    try {
      const recovery = await cfg.db.getPasswordRecoveryRequest(recoveryId);
      if (!recovery || recovery.status === 'completed' || recovery.status === 'invalidated') {
        res.status(400).json({ error: 'Password recovery session is no longer active. Start again.' });
        return;
      }

      const cooldownRef = recovery.otpSessionId
        ? await cfg.db.getOtpSession(recovery.otpSessionId)
        : null;
      const resendBase = cooldownRef
        ? Date.parse(cooldownRef.resendAvailableAt)
        : Date.parse(recovery.updatedAt) + OTP_RESEND_COOLDOWN_SECONDS * 1000;
      const waitMs = resendBase - Date.now();
      if (waitMs > 0) {
        const waitSec = Math.ceil(waitMs / 1000);
        res.status(429).json({
          error: `Please wait ${waitSec} second${waitSec === 1 ? '' : 's'} before requesting another code.`,
          retryAfterSeconds: waitSec,
        });
        return;
      }

      if (!recovery.userId || !recovery.email) {
        // Uniform neutral response for dummy sessions
        await cfg.db.updatePasswordRecoveryRequest(recovery.id, { status: 'initiated' });
        res.json({
          message: 'If your account is eligible, a new 6-digit verification code has been sent.',
          expiresInSeconds: OTP_EXPIRY_SECONDS,
          resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
          maxAttempts: OTP_MAX_ATTEMPTS,
        });
        return;
      }

      const userDoc = await cfg.db.getDoc(`users/${recovery.userId}`);
      const userName = String(userDoc?.data?.displayName || recovery.email.split('@')[0]);
      const otpResult = await issueOtpAndSend(req, {
        userId: recovery.userId,
        userName,
        email: recovery.email,
        purpose: 'password_reset',
        isResend: true,
      });
      if (!otpResult.ok) {
        res.status(otpResult.status).json({ error: otpResult.error });
        return;
      }

      await cfg.db.updatePasswordRecoveryRequest(recovery.id, {
        otpSessionId: otpResult.sessionId,
        status: 'initiated',
        resetProofHash: null,
        proofExpiresAt: null,
      });

      res.json({
        message: 'If your account is eligible, a new 6-digit verification code has been sent.',
        expiresInSeconds: OTP_EXPIRY_SECONDS,
        resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
    } catch (err) {
      console.error('Password reset resend error:', err);
      res.status(500).json({ error: 'Unable to resend verification code right now.' });
    }
  });

  // Forgot Password Step 3: Verify recovery OTP before unlocking New Password step
  app.post('/api/auth/password-reset/verify-otp', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 20, 'pwd_reset_verify')) return;
    const recoveryId = typeof req.body?.recoveryId === 'string' ? req.body.recoveryId.trim() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s+/g, '') : '';

    if (!recoveryId || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'Enter the 6-digit verification code.' });
      return;
    }

    try {
      const recovery = await cfg.db.getPasswordRecoveryRequest(recoveryId);
      if (!recovery || recovery.status === 'completed' || recovery.status === 'invalidated') {
        res.status(401).json({ error: 'Recovery session expired or invalid. Please start again.' });
        return;
      }

      if (!recovery.userId || !recovery.otpSessionId) {
        res.status(400).json({ error: 'Incorrect or expired verification code.' });
        return;
      }

      const session = await cfg.db.getOtpSession(recovery.otpSessionId);
      const userDoc = await cfg.db.getDoc(`users/${recovery.userId}`);
      const userName = String(userDoc?.data?.displayName || recovery.email.split('@')[0]);

      if (!session || session.purpose !== 'password_reset' || session.consumedAt || session.invalidatedAt) {
        res.status(401).json({ error: 'This verification code is no longer valid. Request a new code.' });
        return;
      }
      if (Date.now() > Date.parse(session.expiresAt)) {
        await cfg.db.invalidateActiveOtpSessions(recovery.userId, 'password_reset');
        await cfg.db.updatePasswordRecoveryRequest(recovery.id, { status: 'expired' });
        await logEvent(req, {
          userId: recovery.userId,
          userName,
          email: recovery.email,
          activityType: 'OTP_EXPIRED',
          activityStatus: 'Failed',
          remarks: 'Expired password recovery OTP submitted after 5-minute validity window.',
        });
        res.status(401).json({ error: 'Verification code has expired. Request a new code to continue.' });
        return;
      }
      if (session.attempts >= session.maxAttempts) {
        await cfg.db.invalidateActiveOtpSessions(recovery.userId, 'password_reset');
        await cfg.db.updatePasswordRecoveryRequest(recovery.id, {
          status: 'invalidated',
          invalidatedAt: new Date().toISOString(),
        });
        res.status(423).json({ error: 'Maximum incorrect verification attempts reached. Start password recovery again.' });
        return;
      }

      const expectedHash = makeOtpHash(cfg.signingSecret, session.id, recovery.userId, code);
      if (!timingSafeHexEqual(expectedHash, session.otpHash)) {
        const updated = await cfg.db.incrementOtpAttempts(session.id);
        const remaining = Math.max(0, session.maxAttempts - updated.attempts);
        await logEvent(req, {
          userId: recovery.userId,
          userName,
          email: recovery.email,
          activityType: 'OTP_INCORRECT',
          activityStatus: 'Failed',
          remarks: updated.invalidated
            ? `Incorrect password recovery OTP (${updated.attempts}/${session.maxAttempts}). Recovery session invalidated.`
            : `Incorrect password recovery OTP (${updated.attempts}/${session.maxAttempts} attempts used).`,
        });

        if (updated.invalidated) {
          await cfg.db.updatePasswordRecoveryRequest(recovery.id, {
            status: 'invalidated',
            invalidatedAt: new Date().toISOString(),
          });
          res.status(423).json({
            error: 'Maximum of 5 incorrect attempts reached. Request a new password recovery session.',
            remainingAttempts: 0,
            sessionInvalidated: true,
          });
          return;
        }
        res.status(400).json({
          error: `Incorrect verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
          remainingAttempts: remaining,
        });
        return;
      }

      const consumed = await cfg.db.consumeOtpSession(session.id);
      if (!consumed) {
        res.status(401).json({ error: 'Verification code is expired or already used.' });
        return;
      }

      const resetProofToken = `rst_${crypto.randomBytes(24).toString('base64url')}`;
      const resetProofHash = makeProofHash(cfg.signingSecret, recovery.id, resetProofToken);
      const proofExpiresAt = new Date(Date.now() + RESET_PROOF_EXPIRY_MS).toISOString();

      await cfg.db.updatePasswordRecoveryRequest(recovery.id, {
        status: 'otp_verified',
        verifiedAt: new Date().toISOString(),
        resetProofHash,
        proofExpiresAt,
      });

      await logEvent(req, {
        userId: recovery.userId,
        userName,
        email: recovery.email,
        activityType: 'OTP_VERIFIED',
        activityStatus: 'Success',
        remarks: 'Password recovery OTP verified successfully.',
      });

      res.json({
        verified: true,
        resetProofToken,
        expiresInSeconds: Math.floor(RESET_PROOF_EXPIRY_MS / 1000),
      });
    } catch (err) {
      console.error('Password reset OTP verify error:', err);
      res.status(500).json({ error: 'Unable to verify recovery code right now.' });
    }
  });

  // Forgot Password Step 4: Set New Password (enforces verified proof, 12-char policy, no reuse, invalidates all sessions)
  app.post('/api/auth/password-reset/confirm', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 15, 'pwd_reset_confirm')) return;
    const recoveryId = typeof req.body?.recoveryId === 'string' ? req.body.recoveryId.trim() : '';
    const resetProofToken = typeof req.body?.resetProofToken === 'string' ? req.body.resetProofToken.trim() : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const confirmPassword =
      typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : undefined;

    if (!recoveryId || !resetProofToken) {
      res.status(401).json({
        error: 'Verified OTP proof is required before creating a new password.',
      });
      return;
    }

    try {
      const recovery = await cfg.db.getPasswordRecoveryRequest(recoveryId);
      if (
        !recovery ||
        !recovery.userId ||
        recovery.status !== 'otp_verified' ||
        !recovery.resetProofHash ||
        !recovery.proofExpiresAt ||
        Date.now() > Date.parse(recovery.proofExpiresAt)
      ) {
        await logEvent(req, {
          userId: recovery?.userId || '',
          email: recovery?.email || '',
          activityType: 'PASSWORD_RESET_FAILED',
          activityStatus: 'Failed',
          remarks: 'Attempted password reset with missing, expired, or unverified recovery proof.',
        });
        res.status(401).json({ error: 'Recovery verification has expired or is invalid. Please start again.' });
        return;
      }

      const providedHash = makeProofHash(cfg.signingSecret, recovery.id, resetProofToken);
      if (!timingSafeHexEqual(providedHash, recovery.resetProofHash)) {
        await logEvent(req, {
          userId: recovery.userId,
          email: recovery.email,
          activityType: 'PASSWORD_RESET_FAILED',
          activityStatus: 'Failed',
          remarks: 'Invalid password reset verification proof submitted.',
        });
        res.status(401).json({ error: 'Invalid recovery verification proof.' });
        return;
      }

      const userRec = await cfg.db.getUserPasswordRecordByEmail(recovery.email);
      if (!userRec || userRec.authMethod !== 'EMAIL') {
        await logEvent(req, {
          userId: recovery.userId,
          email: recovery.email,
          authMethod: userRec?.authMethod || '',
          activityType: 'PASSWORD_RESET_FAILED',
          activityStatus: 'Failed',
          remarks: 'Password reset blocked because account does not use EMAIL authentication.',
        });
        res.status(403).json({ error: 'This account does not use this sign-in method.' });
        return;
      }
      const userName = String(userRec?.data?.displayName || recovery.email.split('@')[0]);

      const pwdError = validateNewPassword(newPassword, confirmPassword, recovery.email);
      if (pwdError) {
        await logEvent(req, {
          userId: recovery.userId,
          userName,
          email: recovery.email,
          authMethod: 'EMAIL',
          activityType: 'PASSWORD_RESET_FAILED',
          activityStatus: 'Failed',
          remarks: `Password reset rejected: ${pwdError}`,
        });
        res.status(400).json({ error: pwdError });
        return;
      }

      if (userRec?.passwordHash && verifyPasswordScrypt(newPassword, userRec.passwordHash)) {
        await logEvent(req, {
          userId: recovery.userId,
          userName,
          email: recovery.email,
          authMethod: 'EMAIL',
          activityType: 'PASSWORD_RESET_FAILED',
          activityStatus: 'Failed',
          remarks: 'Password reset rejected because new password matches current password.',
        });
        res.status(400).json({
          error: 'You cannot reuse your current password. Please choose a different password.',
        });
        return;
      }

      // Hash with scrypt (16-byte random salt, 64-byte derived key), update DB, and revoke all existing sessions
      const pwdHash = hashPasswordScrypt(newPassword);
      await cfg.db.setUserPasswordHash(recovery.userId, recovery.email, pwdHash, userName);
      await cfg.db.invalidateActiveOtpSessions(recovery.userId, 'password_reset');
      await cfg.db.invalidateActiveOtpSessions(recovery.userId, 'login_2fa');
      const secAfter = await cfg.db.incrementUserTokenVersion(recovery.userId);

      await cfg.db.updatePasswordRecoveryRequest(recovery.id, {
        status: 'completed',
        completedAt: new Date().toISOString(),
        invalidatedAt: new Date().toISOString(),
        resetProofHash: null,
      });

      await logEvent(req, {
        userId: recovery.userId,
        userName,
        email: recovery.email,
        authMethod: 'EMAIL',
        activityType: 'PASSWORD_RESET_COMPLETED',
        activityStatus: 'Success',
        remarks: 'Password successfully reset via verified email OTP recovery.',
      });
      await logEvent(req, {
        userId: recovery.userId,
        userName,
        email: recovery.email,
        authMethod: 'EMAIL',
        activityType: 'SESSIONS_INVALIDATED',
        activityStatus: 'Success',
        remarks: `All active sessions invalidated following password reset (token version bumped to ${secAfter.tokenVersion}).`,
      });

      res.json({
        resetCompleted: true,
        message:
          'Your password has been updated and all previous sessions have been signed out. Please sign in with your new password and complete two-step verification.',
      });
    } catch (err) {
      console.error('Password reset confirm error:', err);
      res.status(500).json({ error: 'Unable to reset password right now.' });
    }
  });

  // ============================================================================
  // Lost Authenticator Recovery (Recovery Codes -> Re-bind new TOTP Secret ONLY)
  // Recovery codes can NEVER sign in directly in place of TOTP.
  // ============================================================================
  app.post('/api/auth/authenticator-recovery/start', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 10, 'totp_recovery_start')) return;
    const rawIdentifier = typeof req.body?.identifier === 'string' ? req.body.identifier : '';
    const identifier = rawIdentifier.trim().toLowerCase();
    const recoveryCode = typeof req.body?.recoveryCode === 'string' ? req.body.recoveryCode : '';

    if (!identifier || !recoveryCode.trim()) {
      res.status(400).json({ error: 'Email or username and a valid recovery code are required.' });
      return;
    }

    try {
      const record = await cfg.db.findUserByEmailOrUsername(identifier);
      if (!record) {
        await logEvent(req, {
          email: identifier.includes('@') ? identifier : '',
          authMethod: 'AUTHENTICATOR',
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: 'Authenticator recovery failed for unrecognized identifier.',
        });
        res.status(401).json({ error: 'Invalid credentials or recovery code.' });
        return;
      }

      const email = String(record.data?.email || '').toLowerCase();
      const displayName = String(record.data?.displayName || email.split('@')[0]);

      if (record.authMethod !== 'AUTHENTICATOR') {
        await logEvent(req, {
          userId: record.id,
          userName: displayName,
          email,
          authMethod: 'AUTHENTICATOR',
          activityType: 'LOGIN_METHOD_MISMATCH',
          activityStatus: 'Failed',
          remarks: 'Authenticator recovery rejected because account does not use Authenticator App.',
        });
        res.status(403).json({ error: 'This account does not use this sign-in method.' });
        return;
      }

      if (String(record.data?.accountStatus || '') === 'suspended') {
        res.status(403).json({ error: 'Your account has been suspended by the Super User.' });
        return;
      }

      const codeHash = hashRecoveryCode(cfg.signingSecret, recoveryCode);
      const consumed = await cfg.db.consumeSingleRecoveryCode(record.id, codeHash);
      if (!consumed.ok) {
        await logEvent(req, {
          userId: record.id,
          userName: displayName,
          email,
          authMethod: 'AUTHENTICATOR',
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: 'Invalid or already-used authenticator recovery code submitted.',
        });
        res.status(401).json({ error: 'Invalid credentials or recovery code.' });
        return;
      }

      const { secretBase32, qrDataUrl } = await createTotpSecretAndQr(email);
      const newTotpSecretEnc = encryptTotpSecret(secretBase32, cfg.signingSecret);
      const rebindId = `reb_${crypto.randomBytes(16).toString('hex')}`;
      const expiresAt = new Date(Date.now() + RESET_PROOF_EXPIRY_MS).toISOString();

      await cfg.db.createPasswordRecoveryRequest({
        id: rebindId,
        userId: record.id,
        identifier,
        email,
        otpSessionId: null,
        ipAddress: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
      });
      await cfg.db.updatePasswordRecoveryRequest(rebindId, {
        status: 'otp_verified',
        verifiedAt: new Date().toISOString(),
        resetProofHash: newTotpSecretEnc,
        proofExpiresAt: expiresAt,
      });

      res.json({
        rebindId,
        qrDataUrl,
        secretBase32,
        expiresInSeconds: Math.floor(RESET_PROOF_EXPIRY_MS / 1000),
        remainingRecoveryCodes: consumed.remainingCount,
      });
    } catch (err) {
      console.error('Authenticator recovery start error:', err);
      res.status(500).json({ error: 'Unable to initiate authenticator device recovery.' });
    }
  });

  app.post('/api/auth/authenticator-recovery/complete', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 15, 'totp_recovery_complete')) return;
    const rebindId = typeof req.body?.rebindId === 'string' ? req.body.rebindId.trim() : '';
    const totpCode = typeof req.body?.totpCode === 'string'
      ? req.body.totpCode.replace(/\s+/g, '')
      : typeof req.body?.code === 'string'
        ? req.body.code.replace(/\s+/g, '')
        : '';

    if (!rebindId || !/^\d{6}$/.test(totpCode)) {
      res.status(400).json({ error: 'Enter the 6-digit code from your newly scanned authenticator app.' });
      return;
    }

    try {
      const reqRow = await cfg.db.getPasswordRecoveryRequest(rebindId);
      if (
        !reqRow ||
        !reqRow.userId ||
        reqRow.status !== 'otp_verified' ||
        !reqRow.resetProofHash ||
        !reqRow.proofExpiresAt ||
        Date.now() > Date.parse(reqRow.proofExpiresAt)
      ) {
        res.status(401).json({ error: 'Authenticator re-bind session has expired or is invalid. Please start again.' });
        return;
      }

      const secretBase32 = decryptTotpSecret(reqRow.resetProofHash, cfg.signingSecret);
      if (!secretBase32 || !verifyTotpCode(secretBase32, reqRow.email, totpCode)) {
        res.status(400).json({
          error: 'Invalid 6-digit code for the new QR setup. Check your authenticator clock and try again.',
        });
        return;
      }

      const freshCodes = generateRecoveryCodeSet(cfg.signingSecret, 8);
      const secStatus = await cfg.db.rebindUserTotpAndRecoveryCodes(
        reqRow.userId,
        reqRow.resetProofHash,
        freshCodes.hashes
      );

      await cfg.db.updatePasswordRecoveryRequest(rebindId, {
        status: 'completed',
        completedAt: new Date().toISOString(),
        invalidatedAt: new Date().toISOString(),
        resetProofHash: null,
      });

      const userCred = await cfg.db.getUserCredentialById(reqRow.userId);
      const userName = String(userCred?.data?.displayName || reqRow.email.split('@')[0]);

      await logEvent(req, {
        userId: reqRow.userId,
        userName,
        email: reqRow.email,
        authMethod: 'AUTHENTICATOR',
        activityType: 'TOTP_RECOVERY_REBOUND',
        activityStatus: 'Success',
        remarks: 'Lost authenticator re-bound to a new TOTP secret via single-use recovery code; fresh recovery codes generated.',
      });
      await logEvent(req, {
        userId: reqRow.userId,
        userName,
        email: reqRow.email,
        authMethod: 'AUTHENTICATOR',
        activityType: 'SESSIONS_INVALIDATED',
        activityStatus: 'Success',
        remarks: `Previous sessions invalidated after authenticator re-bind (token version bumped to ${secStatus.tokenVersion}).`,
      });

      res.json({
        rebound: true,
        recoveryCodes: freshCodes.plainCodes,
        message: 'New authenticator bound and previous sessions signed out. Save your new recovery codes and sign in with your authenticator app.',
      });
    } catch (err) {
      console.error('Authenticator recovery complete error:', err);
      res.status(500).json({ error: 'Unable to complete authenticator re-bind.' });
    }
  });

  // ============================================================================
  // Authenticated Account Settings: Change Primary Authentication Method
  // Strictly requires active session + current-method re-auth + new-method verification.
  // Clears the old credential atomically upon confirmation.
  // ============================================================================
  app.post('/api/auth/change-method/verify-current', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 10, 'change_method_start')) return;
    const authRes = await verifyBearerStaffIdentity(req, cfg);
    if (!authRes.ok) {
      res.status(authRes.status).json({ error: authRes.error, code: authRes.code });
      return;
    }

    try {
      const userRec = await cfg.db.getUserCredentialById(authRes.identity.uid);
      if (!userRec) {
        res.status(404).json({ error: 'Account profile not found.' });
        return;
      }

      const fromMethod = userRec.authMethod;
      const toMethod: PrimaryAuthMethod = fromMethod === 'EMAIL' ? 'AUTHENTICATOR' : 'EMAIL';
      const requestedTarget =
        typeof req.body?.targetMethod === 'string' ? req.body.targetMethod.trim().toUpperCase() : '';
      if (requestedTarget && requestedTarget !== toMethod) {
        res.status(400).json({ error: `Your account already uses ${fromMethod}. Switch target must be ${toMethod}.` });
        return;
      }

      const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      const currentTotpCode =
        typeof req.body?.currentTotpCode === 'string' ? req.body.currentTotpCode.replace(/\s+/g, '') : '';
      const userEmail = String(userRec.data?.email || authRes.identity.email).toLowerCase();
      const userName = String(userRec.data?.displayName || authRes.identity.displayName);

      if (fromMethod === 'EMAIL') {
        if (currentTotpCode) {
          res.status(403).json({ error: 'This account does not use this sign-in method.' });
          return;
        }
        if (!currentPassword || !verifyPasswordScrypt(currentPassword, userRec.passwordHash)) {
          await logEvent(req, {
            userId: userRec.id,
            userName,
            email: userEmail,
            authMethod: 'EMAIL',
            activityType: 'LOGIN_FAILED',
            activityStatus: 'Failed',
            remarks: 'Current password re-authentication failed while initiating auth method switch.',
          });
          res.status(401).json({ error: 'Current password is incorrect.' });
          return;
        }
      } else {
        if (currentPassword) {
          res.status(403).json({ error: 'This account does not use this sign-in method.' });
          return;
        }
        const currentSecret = decryptTotpSecret(userRec.totpSecretEnc, cfg.signingSecret);
        if (!currentSecret || !verifyTotpCode(currentSecret, userEmail, currentTotpCode)) {
          await logEvent(req, {
            userId: userRec.id,
            userName,
            email: userEmail,
            authMethod: 'AUTHENTICATOR',
            activityType: 'LOGIN_FAILED',
            activityStatus: 'Failed',
            remarks: 'Current authenticator re-authentication failed while initiating auth method switch.',
          });
          res.status(401).json({ error: 'Current 6-digit authenticator code is incorrect.' });
          return;
        }
      }

      const changeId = `chg_${crypto.randomBytes(16).toString('hex')}`;
      const now = Date.now();

      if (toMethod === 'AUTHENTICATOR') {
        if (typeof req.body?.newPassword === 'string' && req.body.newPassword.length > 0) {
          res.status(400).json({ error: 'Cannot set a password when switching to Authenticator App.' });
          return;
        }
        const { secretBase32, qrDataUrl } = await createTotpSecretAndQr(userEmail);
        const newTotpSecretEnc = encryptTotpSecret(secretBase32, cfg.signingSecret);
        const expiresAt = new Date(now + RESET_PROOF_EXPIRY_MS).toISOString();

        await cfg.db.createMethodChangeRequest({
          id: changeId,
          userId: userRec.id,
          fromMethod,
          toMethod,
          newPasswordHash: '',
          newTotpSecretEnc,
          otpHash: '',
          expiresAt,
          resendAvailableAt: new Date(now).toISOString(),
          ipAddress: getClientIp(req),
          userAgent: String(req.headers['user-agent'] || ''),
        });

        res.json({
          changeId,
          fromMethod,
          toMethod,
          qrDataUrl,
          secretBase32,
          expiresInSeconds: Math.floor(RESET_PROOF_EXPIRY_MS / 1000),
          maxAttempts: OTP_MAX_ATTEMPTS,
        });
        return;
      }

      // Switching AUTHENTICATOR -> EMAIL
      const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
      const confirmPassword =
        typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : undefined;
      const pwdError = validateNewPassword(newPassword, confirmPassword, userEmail);
      if (pwdError) {
        res.status(400).json({ error: pwdError });
        return;
      }

      const sender = getEmailSender(cfg);
      if (!sender) {
        res.status(503).json({
          error:
            'Outbound email delivery (SMTP) is required to verify switching to Email authentication.',
        });
        return;
      }

      const code = String(crypto.randomInt(100_000, 1_000_000));
      const otpHash = makeOtpHash(cfg.signingSecret, changeId, userRec.id, code);
      const expiresAt = new Date(now + OTP_EXPIRY_SECONDS * 1000).toISOString();
      const resendAvailableAt = new Date(now + OTP_RESEND_COOLDOWN_SECONDS * 1000).toISOString();

      await cfg.db.createMethodChangeRequest({
        id: changeId,
        userId: userRec.id,
        fromMethod,
        toMethod,
        newPasswordHash: hashPasswordScrypt(newPassword),
        newTotpSecretEnc: null,
        otpHash,
        expiresAt,
        resendAvailableAt,
        ipAddress: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
      });

      const delivered = await sender(userEmail, code, 'method_change');
      if (!delivered) {
        res.status(503).json({ error: 'Unable to send email verification code right now.' });
        return;
      }

      await logEvent(req, {
        userId: userRec.id,
        userName,
        email: userEmail,
        authMethod: 'EMAIL',
        activityType: 'OTP_GENERATED',
        activityStatus: 'Success',
        remarks: 'Email verification OTP dispatched for authenticated auth method change.',
      });

      res.json({
        changeId,
        fromMethod,
        toMethod,
        maskedEmail: maskEmail(userEmail),
        expiresInSeconds: OTP_EXPIRY_SECONDS,
        resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
    } catch (err) {
      console.error('Change auth method start error:', err);
      res.status(500).json({ error: 'Unable to start authentication method change right now.' });
    }
  });

  app.post('/api/auth/change-method/confirm', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 15, 'change_method_confirm')) return;
    const authRes = await verifyBearerStaffIdentity(req, cfg);
    if (!authRes.ok) {
      res.status(authRes.status).json({ error: authRes.error, code: authRes.code });
      return;
    }

    const changeId = typeof req.body?.changeId === 'string' ? req.body.changeId.trim() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s+/g, '') : '';
    if (!changeId || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'Enter the 6-digit verification code to confirm switching methods.' });
      return;
    }

    try {
      const reqRow = await cfg.db.getMethodChangeRequest(changeId);
      if (
        !reqRow ||
        reqRow.userId !== authRes.identity.uid ||
        reqRow.completedAt ||
        reqRow.invalidatedAt ||
        Date.now() > Date.parse(reqRow.expiresAt)
      ) {
        res.status(401).json({ error: 'Authentication method change session expired or invalid. Please try again.' });
        return;
      }
      if (reqRow.attempts >= reqRow.maxAttempts) {
        res.status(423).json({ error: 'Maximum incorrect verification attempts exceeded.' });
        return;
      }

      const userRec = await cfg.db.getUserCredentialById(authRes.identity.uid);
      if (!userRec) {
        res.status(404).json({ error: 'Account profile not found.' });
        return;
      }
      const userEmail = String(userRec.data?.email || authRes.identity.email).toLowerCase();
      const userName = String(userRec.data?.displayName || authRes.identity.displayName);

      let verified = false;
      if (reqRow.toMethod === 'AUTHENTICATOR') {
        const secretBase32 = decryptTotpSecret(reqRow.newTotpSecretEnc, cfg.signingSecret);
        if (secretBase32) {
          verified = verifyTotpCode(secretBase32, userEmail, code);
        }
      } else {
        const expectedHash = makeOtpHash(cfg.signingSecret, reqRow.id, reqRow.userId, code);
        verified = timingSafeHexEqual(expectedHash, reqRow.otpHash);
      }

      if (!verified) {
        const updated = await cfg.db.incrementMethodChangeAttempts(reqRow.id);
        const remaining = Math.max(0, reqRow.maxAttempts - updated.attempts);
        res.status(updated.invalidated ? 423 : 400).json({
          error: updated.invalidated
            ? 'Maximum verification attempts reached. Please restart the method change.'
            : `Incorrect verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
          remainingAttempts: remaining,
        });
        return;
      }

      const recoverySet =
        reqRow.toMethod === 'AUTHENTICATOR'
          ? generateRecoveryCodeSet(cfg.signingSecret, 8)
          : null;

      const switched = await cfg.db.completeAuthMethodChange({
        changeId: reqRow.id,
        userId: reqRow.userId,
        toMethod: reqRow.toMethod,
        newPasswordHash: reqRow.newPasswordHash,
        newTotpSecretEnc: reqRow.newTotpSecretEnc,
        recoveryCodesHashes: recoverySet ? recoverySet.hashes : [],
      });

      if (!switched.ok) {
        res.status(409).json({ error: switched.reason });
        return;
      }

      const exp = Date.now() + SESSION_DURATION_MS;
      const newToken = signStaffToken(
        {
          typ: 'aws_staff_session',
          uid: reqRow.userId,
          email: userEmail,
          displayName: userName,
          tv: switched.securityStatus.tokenVersion,
          exp,
        },
        cfg.signingSecret
      );

      await logEvent(req, {
        userId: reqRow.userId,
        userName,
        email: userEmail,
        authMethod: reqRow.toMethod,
        activityType: 'AUTH_METHOD_CHANGED',
        activityStatus: 'Success',
        remarks: `Authentication method permanently switched from ${reqRow.fromMethod} to ${reqRow.toMethod}; previous credentials cleared and older sessions invalidated.`,
      });

      res.json({
        changed: true,
        authMethod: reqRow.toMethod,
        twoFactorMethod: reqRow.toMethod === 'AUTHENTICATOR' ? 'totp' : 'email_otp',
        token: newToken,
        expiresAt: exp,
        ...(recoverySet ? { recoveryCodes: recoverySet.plainCodes } : {}),
      });
    } catch (err) {
      console.error('Change auth method confirm error:', err);
      res.status(500).json({ error: 'Unable to complete authentication method change.' });
    }
  });

  // Explicit logout acknowledgement (client clears in-memory session immediately)
  app.post('/api/auth/logout', async (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // Validate current AWS staff session token (verifies tokenVersion against DB!)
  app.get('/api/auth/me', async (req: Request, res: Response) => {
    const authResult = await verifyBearerStaffIdentity(req, cfg);
    if (!authResult.ok) {
      res.status(authResult.status).json({ error: authResult.error, code: authResult.code });
      return;
    }
    res.json({ user: authResult.identity });
  });

  // ============================================================================
  // Super User Governance API — Authentication & Password Recovery History
  // Strictly read-only & restricted to Super User (403 for all other roles).
  // ============================================================================
  app.get('/api/admin/auth-history', async (req: Request, res: Response) => {
    const authCheck = await requireSuperAdmin(req);
    if (!authCheck.ok) {
      res.status(authCheck.status).json({ error: authCheck.error });
      return;
    }

    try {
      const search = typeof req.query.search === 'string' ? req.query.search : '';
      const activityType = typeof req.query.activityType === 'string' ? req.query.activityType : '';
      const rawStatus = typeof req.query.status === 'string' ? req.query.status : '';
      const status = rawStatus === 'Success' || rawStatus === 'Failed' ? rawStatus : '';
      const dateFrom = typeof req.query.dateFrom === 'string' ? req.query.dateFrom : '';
      const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo : '';
      const userId = typeof req.query.userId === 'string' ? req.query.userId : '';
      const limit = Math.min(500, Math.max(1, Number(req.query.limit || 200)));
      const offset = Math.max(0, Number(req.query.offset || 0));

      const result = await cfg.db.queryAuthAuditLogs({
        search,
        activityType,
        status,
        dateFrom,
        dateTo,
        userId,
        limit,
        offset,
      });

      const formattedLogs = result.logs.map((row) => {
        const sl = formatSriLankaDateTime(row.occurredAt);
        return {
          ...row,
          activityLabel:
            AUTH_ACTIVITY_LABELS[row.activityType as AuthActivityType] || row.activityType,
          dateSriLanka: sl.date,
          timeSriLanka: sl.time,
          timezone: 'UTC+05:30',
        };
      });

      res.json({
        logs: formattedLogs,
        total: result.total,
        kpis: result.kpis,
      });
    } catch (err) {
      console.error('Auth history query error:', err);
      res.status(500).json({ error: 'Unable to load authentication history.' });
    }
  });

  app.get('/api/admin/auth-history/export.xlsx', async (req: Request, res: Response) => {
    const authCheck = await requireSuperAdmin(req);
    if (!authCheck.ok) {
      res.status(authCheck.status).json({ error: authCheck.error });
      return;
    }

    try {
      const search = typeof req.query.search === 'string' ? req.query.search : '';
      const activityType = typeof req.query.activityType === 'string' ? req.query.activityType : '';
      const rawStatus = typeof req.query.status === 'string' ? req.query.status : '';
      const status = rawStatus === 'Success' || rawStatus === 'Failed' ? rawStatus : '';
      const dateFrom = typeof req.query.dateFrom === 'string' ? req.query.dateFrom : '';
      const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo : '';
      const userId = typeof req.query.userId === 'string' ? req.query.userId : '';

      const result = await cfg.db.queryAuthAuditLogs({
        search,
        activityType,
        status,
        dateFrom,
        dateTo,
        userId,
        limit: 5000,
        offset: 0,
      });

      const wb = new ExcelJS.Workbook();
      wb.creator = 'UConnect — Ultra Aluminium Pvt Ltd';
      wb.created = new Date();
      const ws = wb.addWorksheet('Auth & Recovery History');
      ws.columns = [
        { header: 'User ID', key: 'userId', width: 28 },
        { header: 'User Name', key: 'userName', width: 24 },
        { header: 'Email', key: 'email', width: 30 },
        { header: 'Auth Method', key: 'authMethod', width: 16 },
        { header: 'Activity Type', key: 'activityType', width: 28 },
        { header: 'Activity Status', key: 'activityStatus', width: 14 },
        { header: 'Date (UTC+05:30)', key: 'dateSriLanka', width: 18 },
        { header: 'Time (UTC+05:30)', key: 'timeSriLanka', width: 16 },
        { header: 'IP Address', key: 'ipAddress', width: 18 },
        { header: 'Device / Browser', key: 'deviceBrowser', width: 24 },
        { header: 'Remarks', key: 'remarks', width: 52 },
      ];

      ws.getRow(1).font = { bold: true };
      for (const row of result.logs) {
        const sl = formatSriLankaDateTime(row.occurredAt);
        ws.addRow({
          userId: row.userId || '—',
          userName: row.userName || '—',
          email: row.email || '—',
          authMethod: row.authMethod || '—',
          activityType:
            AUTH_ACTIVITY_LABELS[row.activityType as AuthActivityType] || row.activityType,
          activityStatus: row.activityStatus,
          dateSriLanka: sl.date,
          timeSriLanka: sl.time,
          ipAddress: row.ipAddress || 'unknown',
          deviceBrowser: row.deviceBrowser || 'Unknown device',
          remarks: row.remarks || '',
        });
      }

      const buf = Buffer.from(await wb.xlsx.writeBuffer());
      const stamp = formatSriLankaDateTime(new Date()).date;
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="auth-recovery-history-${stamp}.xlsx"`
      );
      res.send(buf);
    } catch (err) {
      console.error('Auth history export error:', err);
      res.status(500).json({ error: 'Unable to export authentication history.' });
    }
  });
}
