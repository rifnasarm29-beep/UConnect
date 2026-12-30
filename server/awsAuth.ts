import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import type { Express, Request, Response } from 'express';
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
  tokenVersion: number;
}

export type AuthEmailPurpose = 'login_2fa' | 'password_reset';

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

  // Auth status: checks whether Super Admin first-run password has been claimed and email delivery readiness
  app.get('/api/auth/status', async (_req: Request, res: Response) => {
    try {
      const superUserRec = await cfg.db.getUserPasswordRecordByEmail(cfg.salesAdminEmail);
      const superAdminPasswordConfigured = Boolean(
        superUserRec?.passwordHash && superUserRec.passwordHash.startsWith('scrypt$')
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

  // First-Run Super Admin Setup (one-time claim — enforces 12-char policy & mandatory 2FA OTP)
  app.post('/api/auth/claim-super-admin', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 10)) return;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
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

    const pwdError = validateNewPassword(password, undefined, email);
    if (pwdError) {
      res.status(400).json({ error: pwdError });
      return;
    }

    if (!getEmailSender(cfg)) {
      res.status(503).json({
        error:
          'Outbound email delivery (SMTP) is required for mandatory two-step verification before completing Super Admin setup.',
      });
      return;
    }

    try {
      const existing = await cfg.db.getUserPasswordRecordByEmail(email);
      if (existing?.passwordHash && existing.passwordHash.startsWith('scrypt$')) {
        res.status(409).json({ error: 'Super Admin password has already been claimed. Please sign in normally.' });
        return;
      }

      const uid = existing?.id || makeUidFromEmail(email);
      const pwdHash = hashPasswordScrypt(password);
      await cfg.db.setUserPasswordHash(uid, email, pwdHash, displayName);
      await cfg.db.upsertUserSecurityStatus(uid, {
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastPasswordChangedAt: new Date().toISOString(),
      });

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
        challengeId: otpResult.sessionId,
        maskedEmail: otpResult.maskedEmail,
        expiresInSeconds: otpResult.expiresInSeconds,
        resendCooldownSeconds: otpResult.resendCooldownSeconds,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
    } catch (err) {
      console.error('Super Admin claim error:', err);
      res.status(500).json({ error: 'Failed to initialize Super Admin password.' });
    }
  });

  // Register a new staff account directly in AWS PostgreSQL (enforces 12-char policy & mandatory 2FA OTP)
  app.post('/api/auth/register', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res, 10)) return;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 100) : '';

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Valid corporate email address is required.' });
      return;
    }
    if (email === cfg.salesAdminEmail.toLowerCase()) {
      res.status(403).json({ error: 'Use Super Admin Setup or Sign In for the designated Super User email.' });
      return;
    }
    const pwdError = validateNewPassword(password, undefined, email);
    if (pwdError) {
      res.status(400).json({ error: pwdError });
      return;
    }
    if (!getEmailSender(cfg)) {
      res.status(503).json({
        error:
          'Outbound email delivery (SMTP) is required for mandatory two-step verification before registering an account.',
      });
      return;
    }

    try {
      const existing = await cfg.db.getUserPasswordRecordByEmail(email);
      if (existing && existing.passwordHash && existing.passwordHash.startsWith('scrypt$')) {
        res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
        return;
      }

      const uid = existing?.id || makeUidFromEmail(email);
      const pwdHash = hashPasswordScrypt(password);
      const safeName = displayName || email.split('@')[0];
      await cfg.db.setUserPasswordHash(uid, email, pwdHash, safeName);
      await cfg.db.upsertUserSecurityStatus(uid, {
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastPasswordChangedAt: new Date().toISOString(),
      });

      const otpResult = await issueOtpAndSend(req, {
        userId: uid,
        userName: String(existing?.data?.displayName || safeName),
        email,
        purpose: 'login_2fa',
      });
      if (!otpResult.ok) {
        res.status(otpResult.status).json({ error: otpResult.error });
        return;
      }

      res.json({
        mfaRequired: true,
        challengeId: otpResult.sessionId,
        maskedEmail: otpResult.maskedEmail,
        expiresInSeconds: otpResult.expiresInSeconds,
        resendCooldownSeconds: otpResult.resendCooldownSeconds,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
    } catch (err) {
      console.error('Staff registration error:', err);
      res.status(500).json({ error: 'Failed to create staff account.' });
    }
  });

  // Step 1: Sign in with Email or Username + Password -> ALWAYS triggers mandatory Email OTP 2FA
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

    if (!identifier || !password) {
      res.status(400).json({ error: 'Email or username and password are required.' });
      return;
    }

    try {
      const record = await cfg.db.findUserByEmailOrUsername(identifier);
      if (!record || !record.passwordHash) {
        await logEvent(req, {
          email: identifier.includes('@') ? identifier : '',
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: `Failed login attempt for unrecognized identifier (${identifier.slice(0, 64)}).`,
        });
        res.status(401).json({ error: 'Invalid email/username or password.' });
        return;
      }

      const uid = record.id;
      const email = String(record.data?.email || (identifier.includes('@') ? identifier : '')).toLowerCase();
      const displayName = String(record.data?.displayName || email.split('@')[0] || 'User');

      // Check account suspension
      if (String(record.data?.accountStatus || '') === 'suspended') {
        await logEvent(req, {
          userId: uid,
          userName: displayName,
          email,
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
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: `Login blocked while account is temporarily locked (~${remainingMin} min remaining).`,
        });
        res.status(423).json({
          error: `Account is temporarily locked due to excessive failed attempts. Try again in ${remainingMin} minute${remainingMin === 1 ? '' : 's'}.`,
        });
        return;
      }

      // Verify password against stored scrypt hash
      if (!verifyPasswordScrypt(password, record.passwordHash)) {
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
            activityType: 'LOGIN_FAILED',
            activityStatus: 'Failed',
            remarks: `Invalid password (${nextAttempts}/${MAX_FAILED_LOGIN_ATTEMPTS} consecutive failures).`,
          });
          await logEvent(req, {
            userId: uid,
            userName: displayName,
            email,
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
          activityType: 'LOGIN_FAILED',
          activityStatus: 'Failed',
          remarks: `Invalid password (${nextAttempts}/${MAX_FAILED_LOGIN_ATTEMPTS} attempts before temporary lock).`,
        });
        res.status(401).json({ error: 'Invalid email/username or password.' });
        return;
      }

      // Reset consecutive failed password counter on valid password; still do NOT issue session token!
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

      const userDoc = await cfg.db.getDoc(`users/${prev.userId}`);
      const userName = String(userDoc?.data?.displayName || prev.email.split('@')[0]);
      if (String(userDoc?.data?.accountStatus || '') === 'suspended') {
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

      const userDoc = await cfg.db.getDoc(`users/${session.userId}`);
      const userName = String(userDoc?.data?.displayName || session.email.split('@')[0]);

      if (String(userDoc?.data?.accountStatus || '') === 'suspended') {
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
        activityType: 'OTP_VERIFIED',
        activityStatus: 'Success',
        remarks: 'Sign-in two-step verification OTP verified successfully.',
      });
      await logEvent(req, {
        userId: session.userId,
        userName,
        email: session.email,
        activityType: 'LOGIN_SUCCESS',
        activityStatus: 'Success',
        remarks: 'Authenticated with password and mandatory email OTP.',
      });

      res.json({
        token,
        expiresAt: exp,
        user: {
          uid: session.userId,
          email: session.email,
          displayName: userName,
          emailVerified: true,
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
          activityType: 'FORGOT_PASSWORD_INITIATED',
          activityStatus: 'Failed',
          remarks: 'Password recovery requested for unrecognized or ineligible identifier.',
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
      const userName = String(userRec?.data?.displayName || recovery.email.split('@')[0]);

      const pwdError = validateNewPassword(newPassword, confirmPassword, recovery.email);
      if (pwdError) {
        await logEvent(req, {
          userId: recovery.userId,
          userName,
          email: recovery.email,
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
        activityType: 'PASSWORD_RESET_COMPLETED',
        activityStatus: 'Success',
        remarks: 'Password successfully reset via verified email OTP recovery.',
      });
      await logEvent(req, {
        userId: recovery.userId,
        userName,
        email: recovery.email,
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
