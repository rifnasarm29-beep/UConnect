import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { isDatabaseConnectionError, type AwsDatabaseService } from './awsDb.ts';

export interface StaffAuthIdentity {
  uid: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
  authSource: 'aws_password';
}

export interface AwsAuthConfig {
  db: AwsDatabaseService;
  signingSecret: string;
  salesAdminEmail: string;
  superAdminResetKey?: string;
  sendPasswordResetEmail?: (toEmail: string, code: string) => Promise<boolean>;
}

function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPasswordScrypt(password: string, storedHash: string): boolean {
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
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      typ?: string;
      uid?: string;
      email?: string;
      displayName?: string;
      exp?: number;
    };
    if (parsed.typ !== 'aws_staff_session' || !parsed.uid || !parsed.email) return null;
    if (typeof parsed.exp === 'number' && Date.now() > parsed.exp) return null;
    return {
      uid: parsed.uid,
      email: parsed.email,
      displayName: parsed.displayName || parsed.email,
      exp: Number(parsed.exp || 0),
    };
  } catch {
    return null;
  }
}

export async function verifyBearerStaffIdentity(
  req: Request,
  cfg: AwsAuthConfig
): Promise<{ ok: true; identity: StaffAuthIdentity } | { ok: false; status: number; error: string }> {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) {
    return { ok: false, status: 401, error: 'Authentication token is required.' };
  }

  if (token.startsWith('aws_staff_')) {
    const verified = verifyStaffToken(token, cfg.signingSecret);
    if (!verified) {
      return { ok: false, status: 401, error: 'Invalid or expired staff session token.' };
    }
    return {
      ok: true,
      identity: {
        uid: verified.uid,
        email: verified.email,
        displayName: verified.displayName,
        emailVerified: true,
        authSource: 'aws_password',
      },
    };
  }

  return { ok: false, status: 401, error: 'Invalid or expired AWS staff session token.' };
}

export function mountAwsAuthRoutes(app: Express, cfg: AwsAuthConfig) {
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();

  function checkRateLimit(req: Request, res: Response): boolean {
    const key = `${req.ip || 'unknown'}:${req.path}`;
    const now = Date.now();
    const bucket = loginAttempts.get(key);
    if (!bucket || now > bucket.resetAt) {
      loginAttempts.set(key, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (bucket.count >= 25) {
      res.status(429).json({ error: 'Too many authentication attempts. Please wait a minute.' });
      return false;
    }
    bucket.count += 1;
    return true;
  }

  function signResetChallenge(payload: {
    typ: 'pwd_reset';
    email: string;
    codeHash: string;
    exp: number;
  }): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', cfg.signingSecret)
      .update(`aws-pwd-reset:${encoded}`)
      .digest('base64url');
    return `${encoded}.${sig}`;
  }

  function verifyResetChallenge(token: string): {
    email: string;
    codeHash: string;
    exp: number;
  } | null {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return null;
    const expectedSig = crypto
      .createHmac('sha256', cfg.signingSecret)
      .update(`aws-pwd-reset:${encoded}`)
      .digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
        typ?: string;
        email?: string;
        codeHash?: string;
        exp?: number;
      };
      if (parsed.typ !== 'pwd_reset' || !parsed.email || !parsed.codeHash) return null;
      if (typeof parsed.exp === 'number' && Date.now() > parsed.exp) return null;
      return {
        email: parsed.email,
        codeHash: parsed.codeHash,
        exp: Number(parsed.exp || 0),
      };
    } catch {
      return null;
    }
  }

  // Auth status: checks whether Super Admin first-run password has been claimed in AWS DB
  app.get('/api/auth/status', async (_req: Request, res: Response) => {
    try {
      const superUserRec = await cfg.db.getUserPasswordRecordByEmail(cfg.salesAdminEmail);
      const superAdminPasswordConfigured = Boolean(
        superUserRec?.passwordHash && superUserRec.passwordHash.startsWith('scrypt$')
      );
      const smtpConfigured = Boolean(
        process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS
      );
      const superAdminResetKeyConfigured = Boolean(
        (cfg.superAdminResetKey || '').trim().length >= 12
      );
      res.json({
        databaseMode: cfg.db.getMode(),
        superAdminEmail: cfg.salesAdminEmail,
        superAdminPasswordConfigured,
        passwordResetEmailEnabled: smtpConfigured,
        superAdminResetKeyConfigured,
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

  // First-Run Super Admin Setup (one-time claim — locks permanently once set)
  app.post('/api/auth/claim-super-admin', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res)) return;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 100) : 'Super User';

    if (email !== cfg.salesAdminEmail.toLowerCase()) {
      res.status(403).json({ error: `First-run claim is restricted to designated Super User (${cfg.salesAdminEmail}).` });
      return;
    }
    if (password.length < 8 || password.length > 128) {
      res.status(400).json({ error: 'Super Admin password must be between 8 and 128 characters.' });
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
      await cfg.db.setUserPasswordHash(uid, email, pwdHash, displayName || 'Super User');

      const exp = Date.now() + 12 * 60 * 60 * 1000;
      const token = signStaffToken({ typ: 'aws_staff_session', uid, email, displayName, exp }, cfg.signingSecret);
      res.json({
        token,
        expiresAt: exp,
        user: {
          uid,
          email,
          displayName: String(existing?.data?.displayName || displayName || 'Super User'),
          emailVerified: true,
        },
      });
    } catch (err) {
      console.error('Super Admin claim error:', err);
      res.status(500).json({ error: 'Failed to initialize Super Admin password.' });
    }
  });

  // Register a new staff account directly in AWS PostgreSQL
  app.post('/api/auth/register', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res)) return;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 100) : '';

    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Valid corporate email address is required.' });
      return;
    }
    if (email === cfg.salesAdminEmail.toLowerCase()) {
      res.status(403).json({ error: 'Use Super Admin Setup or Sign In for the designated Super User email.' });
      return;
    }
    if (password.length < 6 || password.length > 128) {
      res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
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

      const exp = Date.now() + 12 * 60 * 60 * 1000;
      const token = signStaffToken({ typ: 'aws_staff_session', uid, email, displayName: safeName, exp }, cfg.signingSecret);
      res.json({
        token,
        expiresAt: exp,
        user: {
          uid,
          email,
          displayName: String(existing?.data?.displayName || safeName),
          emailVerified: true,
        },
      });
    } catch (err) {
      console.error('Staff registration error:', err);
      res.status(500).json({ error: 'Failed to create staff account.' });
    }
  });

  // Sign in with Email + Password against AWS PostgreSQL
  app.post('/api/auth/login', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res)) return;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    try {
      const record = await cfg.db.getUserPasswordRecordByEmail(email);
      if (!record || !record.passwordHash || !verifyPasswordScrypt(password, record.passwordHash)) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }

      if (String(record.data?.accountStatus || '') === 'suspended') {
        res.status(403).json({ error: 'Your account has been suspended by the Super User.' });
        return;
      }

      const uid = record.id;
      const displayName = String(record.data?.displayName || email.split('@')[0]);
      const exp = Date.now() + 12 * 60 * 60 * 1000;
      const token = signStaffToken({ typ: 'aws_staff_session', uid, email, displayName, exp }, cfg.signingSecret);

      res.json({
        token,
        expiresAt: exp,
        user: {
          uid,
          email,
          displayName,
          emailVerified: true,
        },
      });
    } catch (err) {
      console.error('Staff login error:', err);
      res.status(500).json({ error: 'Unable to sign in right now.' });
    }
  });

  // Request a 6-digit password reset code via real outbound SMTP
  app.post('/api/auth/password-reset/request', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res)) return;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Enter a valid corporate email address.' });
      return;
    }

    if (!cfg.sendPasswordResetEmail) {
      res.status(400).json({
        error:
          'Outbound SMTP email is not configured on the server. Configure SMTP_* environment variables or use SUPER_ADMIN_RESET_KEY for Super Admin recovery.',
      });
      return;
    }

    try {
      const record = await cfg.db.getUserPasswordRecordByEmail(email);
      const isSuperAdminEmail = email === cfg.salesAdminEmail.toLowerCase();
      if (!record && !isSuperAdminEmail) {
        res.status(404).json({ error: 'No staff account found for this email address.' });
        return;
      }

      const code = String(crypto.randomInt(100_000, 1_000_000));
      const codeHash = crypto
        .createHmac('sha256', cfg.signingSecret)
        .update(`${email}:${code}`)
        .digest('hex');

      const sent = await cfg.sendPasswordResetEmail(email, code);
      if (!sent) {
        res.status(400).json({
          error:
            'Outbound SMTP email is not configured on the server. Configure SMTP_* environment variables or use SUPER_ADMIN_RESET_KEY for Super Admin recovery.',
        });
        return;
      }

      const challengeToken = signResetChallenge({
        typ: 'pwd_reset',
        email,
        codeHash,
        exp: Date.now() + 10 * 60 * 1000,
      });

      res.json({
        sent: true,
        challengeToken,
        expiresInSeconds: 600,
      });
    } catch (err) {
      console.error('Password reset request error:', err);
      res.status(500).json({ error: 'Unable to send password reset code right now.' });
    }
  });

  // Confirm password reset using SMTP 6-digit OTP or Super Admin recovery key
  app.post('/api/auth/password-reset/confirm', async (req: Request, res: Response) => {
    if (!checkRateLimit(req, res)) return;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s+/g, '') : '';
    const challengeToken = typeof req.body?.challengeToken === 'string' ? req.body.challengeToken : '';
    const recoveryKey = typeof req.body?.recoveryKey === 'string' ? req.body.recoveryKey.trim() : '';

    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Valid email address is required.' });
      return;
    }

    const isSuperAdminEmail = email === cfg.salesAdminEmail.toLowerCase();
    const minLen = isSuperAdminEmail ? 8 : 6;
    if (newPassword.length < minLen || newPassword.length > 128) {
      res.status(400).json({ error: `New password must be between ${minLen} and 128 characters.` });
      return;
    }

    let verifiedMethod: 'email_otp' | 'recovery_key' | null = null;

    if (recoveryKey) {
      const configuredKey = (cfg.superAdminResetKey || '').trim();
      if (!isSuperAdminEmail || configuredKey.length < 12) {
        res.status(403).json({
          error: 'Recovery key reset is not enabled for this account or server.',
        });
        return;
      }
      const providedBuf = Buffer.from(recoveryKey, 'utf8');
      const expectedBuf = Buffer.from(configuredKey, 'utf8');
      if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        res.status(401).json({ error: 'Invalid Super Admin recovery key.' });
        return;
      }
      verifiedMethod = 'recovery_key';
    } else if (/^\d{6}$/.test(code) && challengeToken) {
      const challenge = verifyResetChallenge(challengeToken);
      if (!challenge || challenge.email !== email) {
        res.status(401).json({ error: 'Reset verification session expired or mismatched. Request a new code.' });
        return;
      }
      const attemptHash = crypto
        .createHmac('sha256', cfg.signingSecret)
        .update(`${email}:${code}`)
        .digest('hex');
      const a = Buffer.from(attemptHash, 'utf8');
      const b = Buffer.from(challenge.codeHash, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        res.status(400).json({ error: 'Incorrect 6-digit password reset code.' });
        return;
      }
      verifiedMethod = 'email_otp';
    }

    if (!verifiedMethod) {
      res.status(400).json({
        error: 'Provide a valid 6-digit email reset code or Super Admin recovery key.',
      });
      return;
    }

    try {
      const existing = await cfg.db.getUserPasswordRecordByEmail(email);
      if (!existing && !isSuperAdminEmail) {
        res.status(404).json({ error: 'No staff account found for this email address.' });
        return;
      }

      const uid = existing?.id || makeUidFromEmail(email);
      const displayName = String(
        existing?.data?.displayName || (isSuperAdminEmail ? 'Super User' : email.split('@')[0])
      );
      const pwdHash = hashPasswordScrypt(newPassword);
      await cfg.db.setUserPasswordHash(uid, email, pwdHash, displayName);

      const exp = Date.now() + 12 * 60 * 60 * 1000;
      const token = signStaffToken({ typ: 'aws_staff_session', uid, email, displayName, exp }, cfg.signingSecret);
      res.json({
        token,
        expiresAt: exp,
        user: {
          uid,
          email,
          displayName,
          emailVerified: true,
        },
      });
    } catch (err) {
      console.error('Password reset confirm error:', err);
      res.status(500).json({ error: 'Unable to reset password right now.' });
    }
  });

  // Validate current AWS staff session token
  app.get('/api/auth/me', async (req: Request, res: Response) => {
    const authResult = await verifyBearerStaffIdentity(req, cfg);
    if (!authResult.ok) {
      res.status(authResult.status).json({ error: authResult.error });
      return;
    }
    res.json({ user: authResult.identity });
  });
}
