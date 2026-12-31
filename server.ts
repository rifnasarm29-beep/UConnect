import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import nodemailer from 'nodemailer';
import * as OTPAuth from 'otpauth';
import QRCode from 'qrcode';
import {
  buildOrdersExcelArrayBuffer,
  buildSingleOrderPdfArrayBuffer,
  type OrderDocumentPayload,
} from './src/lib/orderDocBuilder.ts';
import { AwsDatabaseService } from './server/awsDb.ts';
import {
  mountAwsAuthRoutes,
  verifyBearerStaffIdentity,
  type AwsAuthConfig,
} from './server/awsAuth.ts';
import { mountAwsDataRoutes } from './server/dataRoutes.ts';
import { mountAdminExportRoute } from './server/exportZip.ts';
import { mountPortalRoutes } from './server/portalRoutes.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const HAS_VITE_CONFIG = fs.existsSync(path.resolve(__dirname, 'vite.config.ts'));
const USE_STATIC_BUILD = IS_PROD || process.env.SERVE_STATIC === 'true' || !HAS_VITE_CONFIG;
const SALES_ADMIN_EMAIL = process.env.SALES_ADMIN_EMAIL || 'rifnasarm29@gmail.com';

function normalizeOriginUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return null;
  }
}

const DEFAULT_ALLOWED_CORS_ORIGINS = [
  'https://uconnect.amplify.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

const ALLOWED_CORS_ORIGINS: Set<string> = (() => {
  const origins = new Set<string>();
  const rawList = [
    ...DEFAULT_ALLOWED_CORS_ORIGINS,
    process.env.APP_URL,
    process.env.PUBLIC_APP_URL,
    ...(process.env.ALLOWED_ORIGINS || '').split(','),
  ];
  for (const item of rawList) {
    const norm = normalizeOriginUrl(item);
    if (norm) origins.add(norm);
  }
  return origins;
})();

async function authorizeSalesOrderApiRequest(
  req: Request,
  awsAuthCfg: AwsAuthConfig
): Promise<{
  ok: true;
  uid: string;
  email: string;
} | {
  ok: false;
  status: number;
  error: string;
}> {
  const authRes = await verifyBearerStaffIdentity(req, awsAuthCfg);
  if (!authRes.ok) {
    return authRes;
  }
  const staff = authRes.identity;
  if (staff.email.toLowerCase() === SALES_ADMIN_EMAIL.toLowerCase()) {
    return { ok: true, uid: staff.uid, email: staff.email };
  }

  try {
    const userDoc = await awsAuthCfg.db.getDoc(`users/${staff.uid}`);
    if (!userDoc) {
      return { ok: false, status: 403, error: 'Account profile not authorized for Sales Orders.' };
    }
    const fields = userDoc.data || {};
    const accountStatus = fields.accountStatus;
    const twoFactorVerified = fields.twoFactorVerified;
    const role = String(fields.role || '');
    const canAccessSalesOrder = fields.canAccessSalesOrder;

    if (accountStatus !== 'active' || twoFactorVerified !== true) {
      return { ok: false, status: 403, error: 'Account is suspended or 2FA verification is incomplete.' };
    }
    const hasSalesAccess =
      typeof canAccessSalesOrder === 'boolean'
        ? canAccessSalesOrder
        : role === 'manager' || role === 'operator';
    if (!hasSalesAccess || role === 'viewer') {
      return { ok: false, status: 403, error: 'You do not have permission to manage Sales Orders.' };
    }

    return { ok: true, uid: staff.uid, email: staff.email };
  } catch {
    return { ok: false, status: 500, error: 'Failed to verify Sales Order authorization.' };
  }
}

// Stateless HMAC signing secret configured via OTP_SIGNING_SECRET (in-memory random fallback for local preview)
const SIGNING_SECRET = (() => {
  const configured = (process.env.OTP_SIGNING_SECRET || '').trim();
  if (configured.length >= 16) {
    return configured;
  }
  console.warn(
    'OTP_SIGNING_SECRET is not set (or <16 chars); using an ephemeral random signing secret for this server process.'
  );
  return crypto.randomBytes(32).toString('hex');
})();

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

const rateLimitStore = new Map<string, RateLimitBucket>();

function rateLimit2FA(req: Request, res: Response, next: NextFunction) {
  const key = `${req.ip || 'unknown'}:${req.path}`;
  const now = Date.now();
  const existing = rateLimitStore.get(key);

  if (!existing || now > existing.resetAt) {
    rateLimitStore.set(key, { count: 1, resetAt: now + 60_000 });
    next();
    return;
  }

  if (existing.count >= 20) {
    res.status(429).json({
      error: 'Too many verification attempts. Please wait a minute and try again.',
    });
    return;
  }

  existing.count += 1;
  next();
}

function signPayload(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', SIGNING_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

function verifySignedPayload<T extends Record<string, unknown>>(token: string): T | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, signature] = parts;
  if (!encoded || !signature) return null;

  const expectedSig = crypto
    .createHmac('sha256', SIGNING_SECRET)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T;
    if (typeof parsed.exp === 'number' && Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function createProofToken(uid: string, email: string, method: 'totp' | 'email_otp'): string {
  const token = signPayload({
    typ: 'v2fa_proof',
    uid,
    email: email.toLowerCase(),
    method,
    iat: Date.now(),
    exp: Date.now() + 30 * 60 * 1000,
    nonce: crypto.randomBytes(8).toString('hex'),
  });
  return `v2fa_${crypto.createHash('sha256').update(token).digest('hex').slice(0, 48)}`;
}

async function sendSmtpEmail(
  toEmail: string,
  code: string,
  purpose: '2fa' | 'login_2fa' | 'password_reset' | 'signup_verify' | 'method_change' = 'login_2fa'
): Promise<boolean> {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) {
    return false;
  }

  const port = Number(process.env.SMTP_PORT || 587);
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  const subject =
    purpose === 'password_reset'
      ? 'UConnect — Password Recovery Verification Code'
      : purpose === 'signup_verify'
        ? 'UConnect — Complete Your Account Registration'
        : purpose === 'method_change'
          ? 'UConnect — Confirm Primary Authentication Method Change'
          : 'UConnect — Sign-In Verification Code (2FA)';
  const heading =
    purpose === 'password_reset'
      ? 'Ultra Aluminium Pvt Ltd — Password Recovery'
      : purpose === 'signup_verify'
        ? 'Ultra Aluminium Pvt Ltd — Account Sign-Up Verification'
        : purpose === 'method_change'
          ? 'Ultra Aluminium Pvt Ltd — Authentication Method Switch'
          : 'Ultra Aluminium Pvt Ltd — Two-Step Verification';
  const lead =
    purpose === 'password_reset'
      ? 'Use the single-use 6-digit verification code below to verify your identity and reset your UConnect password:'
      : purpose === 'signup_verify'
        ? 'Use the single-use 6-digit verification code below to confirm your email address and create your UConnect staff account:'
        : purpose === 'method_change'
          ? 'Use the single-use 6-digit verification code below to complete switching your UConnect primary sign-in method:'
          : 'Use the single-use 6-digit verification code below to complete your sign-in to UConnect:';

  await transporter.sendMail({
    from: process.env.SMTP_FROM || `UConnect — Ultra Aluminium <${user}>`,
    to: toEmail,
    subject,
    text: `Your verification code is: ${code}\n\nThis code is single-use and expires in 5 minutes. If you did not request this code, ignore this email and contact your Super User immediately.`,
    html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:8px;">
      <h2 style="margin:0 0 12px;color:#0f172a;">${heading}</h2>
      <p style="color:#475569;font-size:14px;line-height:1.5;">${lead}</p>
      <div style="margin:20px 0;padding:16px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:6px;text-align:center;font-family:monospace;font-size:28px;font-weight:700;letter-spacing:6px;color:#0f172a;">${code}</div>
      <p style="color:#64748b;font-size:12px;">This single-use verification code expires in <strong>5 minutes</strong>. Never share this code with anyone.</p>
    </div>`,
  });

  return true;
}

async function startServer() {
  const awsDb = new AwsDatabaseService(__dirname);
  await awsDb.init();

  const hasSmtpConfigured = Boolean(
    process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS
  );
  const awsAuthCfg: AwsAuthConfig = {
    db: awsDb,
    signingSecret: SIGNING_SECRET,
    salesAdminEmail: SALES_ADMIN_EMAIL,
    sendAuthEmail: hasSmtpConfigured
      ? (toEmail: string, code: string, purpose) => sendSmtpEmail(toEmail, code, purpose)
      : undefined,
    sendPasswordResetEmail: hasSmtpConfigured
      ? (toEmail: string, code: string) => sendSmtpEmail(toEmail, code, 'password_reset')
      : undefined,
  };

  let initialPortalStore = await awsDb.loadPortalStoreFromDb();
  if (!initialPortalStore && awsDb.getMode() === 'aws-rds-postgresql') {
    const localPortalDir = (process.env.PORTAL_DATA_DIR || '').trim()
      ? path.resolve((process.env.PORTAL_DATA_DIR || '').trim())
      : path.resolve(__dirname, '.portal-data');
    const localPortalFile = path.join(localPortalDir, 'portal-store.json');
    if (fs.existsSync(localPortalFile)) {
      try {
        initialPortalStore = JSON.parse(fs.readFileSync(localPortalFile, 'utf8')) as Record<string, unknown>;
        awsDb.queueSavePortalStoreToDb(initialPortalStore);
      } catch {
        // Ignore corrupt seed file
      }
    }
  }

  const app = express();

  const rawTrustProxy = (process.env.TRUST_PROXY_HOPS || '').trim().toLowerCase();
  const trustProxySetting: boolean | number =
    rawTrustProxy === 'true'
      ? true
      : /^\d+$/.test(rawTrustProxy) && Number(rawTrustProxy) > 0
        ? Number(rawTrustProxy)
        : 1;
  app.set('trust proxy', trustProxySetting);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '15mb' }));

  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (err && err.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Invalid JSON request payload.' });
      return;
    }
    next(err);
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-XSS-Protection', '0');

    const requestOrigin = normalizeOriginUrl(req.headers.origin);
    if (requestOrigin && ALLOWED_CORS_ORIGINS.has(requestOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      res.setHeader('Access-Control-Max-Age', '86400');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    } else if (req.method === 'OPTIONS') {
      res.status(403).json({ error: 'CORS origin not allowed.' });
      return;
    }

    next();
  });

  // Health Check for AWS ALB / App Runner / ECS and Cloud Run readiness probes
  const healthHandler = async (_req: Request, res: Response) => {
    const dbHealth = await awsDb.checkHealth();
    const httpStatus = dbHealth.connected ? 200 : 503;
    res.status(httpStatus).json({
      status: dbHealth.status,
      service: 'uconnect',
      connected: dbHealth.connected,
      database: dbHealth.database,
      engine: dbHealth.engine,
      clusterIdentifier: dbHealth.clusterIdentifier,
      awsAccountId: dbHealth.awsAccountId,
      awsRegion: dbHealth.awsRegion,
      latencyMs: dbHealth.latencyMs,
      tableCount: dbHealth.tableCount,
      schemaReady: dbHealth.schemaReady,
      sslEnabled: dbHealth.sslEnabled,
      ...(dbHealth.serverVersion ? { serverVersion: dbHealth.serverVersion } : {}),
      ...(dbHealth.error ? { error: dbHealth.error } : {}),
      timestamp: new Date().toISOString(),
    });
  };
  app.get('/api/health', healthHandler);
  app.get('/healthz', healthHandler);

  mountAwsAuthRoutes(app, awsAuthCfg);
  mountAwsDataRoutes(app, awsAuthCfg, awsDb);
  mountAdminExportRoute(app, awsAuthCfg, awsDb, __dirname);

  // Step 2A: Generate TOTP Secret + QR Code for Authenticator Apps (strictly AUTHENTICATOR method)
  app.post('/api/2fa/totp/setup', rateLimit2FA, async (req: Request, res: Response) => {
    const authRes = await verifyBearerStaffIdentity(req, awsAuthCfg);
    if (!authRes.ok) {
      res.status(authRes.status).json({ error: authRes.error });
      return;
    }
    if (authRes.identity.authMethod !== 'AUTHENTICATOR') {
      res.status(403).json({ error: 'This account does not use this sign-in method.' });
      return;
    }
    const uid = authRes.identity.uid;
    const email = authRes.identity.email.toLowerCase();

    try {
      const secret = new OTPAuth.Secret({ size: 20 });
      const totp = new OTPAuth.TOTP({
        issuer: 'UConnect',
        label: email,
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret,
      });

      const otpauthUri = totp.toString();
      const qrDataUrl = await QRCode.toDataURL(otpauthUri, {
        width: 220,
        margin: 1,
        color: {
          dark: '#0F172A',
          light: '#FFFFFF',
        },
      });

      const setupToken = signPayload({
        typ: 'totp_setup',
        uid,
        email,
        secretBase32: secret.base32,
        exp: Date.now() + 15 * 60 * 1000,
      });

      res.json({
        secretBase32: secret.base32,
        qrDataUrl,
        setupToken,
        expiresInSeconds: 900,
      });
    } catch (err) {
      console.error('TOTP setup error:', err);
      res.status(500).json({ error: 'Failed to initialize authenticator setup.' });
    }
  });

  // Step 2A Verify: Validate 6-digit TOTP token from Authenticator App (strictly AUTHENTICATOR method)
  app.post('/api/2fa/totp/verify', rateLimit2FA, async (req: Request, res: Response) => {
    const authRes = await verifyBearerStaffIdentity(req, awsAuthCfg);
    if (!authRes.ok) {
      res.status(authRes.status).json({ error: authRes.error });
      return;
    }
    if (authRes.identity.authMethod !== 'AUTHENTICATOR') {
      res.status(403).json({ error: 'This account does not use this sign-in method.' });
      return;
    }
    const uid = authRes.identity.uid;
    const email = authRes.identity.email.toLowerCase();
    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s+/g, '') : '';
    const setupToken = typeof req.body?.setupToken === 'string' ? req.body.setupToken : '';

    if (!uid || !email || !/^\d{6}$/.test(code) || !setupToken) {
      res.status(400).json({ error: 'Please enter a valid 6-digit authenticator code.' });
      return;
    }

    const payload = verifySignedPayload<{
      typ: string;
      uid: string;
      email: string;
      secretBase32: string;
      exp: number;
    }>(setupToken);

    if (!payload || payload.typ !== 'totp_setup' || payload.uid !== uid || payload.email !== email) {
      res.status(401).json({ error: 'Verification session expired or mismatched. Please regenerate the QR code.' });
      return;
    }

    const totp = new OTPAuth.TOTP({
      issuer: 'UConnect',
      label: email,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(payload.secretBase32),
    });

    const delta = totp.validate({ token: code, window: 1 });
    if (delta === null) {
      res.status(400).json({ error: 'Invalid 6-digit code. Check your authenticator clock and try again.' });
      return;
    }

    const proofToken = createProofToken(uid, email, 'totp');
    res.json({
      verified: true,
      method: 'totp',
      proofToken,
    });
  });

  // Step 2B: Issue 6-digit Email Verification Code (strictly EMAIL method)
  app.post('/api/2fa/email/send', rateLimit2FA, async (req: Request, res: Response) => {
    const authRes = await verifyBearerStaffIdentity(req, awsAuthCfg);
    if (!authRes.ok) {
      res.status(authRes.status).json({ error: authRes.error });
      return;
    }
    if (authRes.identity.authMethod !== 'EMAIL') {
      res.status(403).json({ error: 'This account does not use this sign-in method.' });
      return;
    }
    const uid = authRes.identity.uid;
    const email = authRes.identity.email.toLowerCase();

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = crypto
      .createHmac('sha256', SIGNING_SECRET)
      .update(`${uid}:${email}:${code}`)
      .digest('hex');

    const challengeToken = signPayload({
      typ: 'email_otp',
      uid,
      email,
      codeHash,
      exp: Date.now() + 10 * 60 * 1000,
    });

    try {
      const sentViaSmtp = await sendSmtpEmail(email, code);
      if (sentViaSmtp) {
        res.json({
          sent: true,
          deliveryMode: 'smtp',
          challengeToken,
          expiresInSeconds: 600,
        });
        return;
      }

      if (IS_PROD) {
        res.status(503).json({
          error:
            'Outbound email delivery (SMTP) is not configured on the server. Verification codes cannot be sent without SMTP.',
        });
        return;
      }

      // Non-production fallback only when SMTP is absent
      res.status(503).json({
        error:
          'Outbound email delivery (SMTP) is not configured. Configure SMTP_HOST, SMTP_USER, and SMTP_PASS to receive email verification codes.',
      });
    } catch (err) {
      console.error('Email OTP dispatch error:', err);
      res.status(500).json({ error: 'Failed to dispatch verification email.' });
    }
  });

  // Step 2B Verify: Validate 6-digit Email OTP (strictly EMAIL method)
  app.post('/api/2fa/email/verify', rateLimit2FA, async (req: Request, res: Response) => {
    const authRes = await verifyBearerStaffIdentity(req, awsAuthCfg);
    if (!authRes.ok) {
      res.status(authRes.status).json({ error: authRes.error });
      return;
    }
    if (authRes.identity.authMethod !== 'EMAIL') {
      res.status(403).json({ error: 'This account does not use this sign-in method.' });
      return;
    }
    const uid = authRes.identity.uid;
    const email = authRes.identity.email.toLowerCase();
    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s+/g, '') : '';
    const challengeToken = typeof req.body?.challengeToken === 'string' ? req.body.challengeToken : '';

    if (!uid || !email || !/^\d{6}$/.test(code) || !challengeToken) {
      res.status(400).json({ error: 'Please enter the 6-digit verification code.' });
      return;
    }

    const payload = verifySignedPayload<{
      typ: string;
      uid: string;
      email: string;
      codeHash: string;
      exp: number;
    }>(challengeToken);

    if (!payload || payload.typ !== 'email_otp' || payload.uid !== uid || payload.email !== email) {
      res.status(401).json({ error: 'Verification code expired or invalid. Please request a new code.' });
      return;
    }

    const expectedHash = crypto
      .createHmac('sha256', SIGNING_SECRET)
      .update(`${uid}:${email}:${code}`)
      .digest('hex');

    const actualBuf = Buffer.from(payload.codeHash, 'utf8');
    const expectedBuf = Buffer.from(expectedHash, 'utf8');
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      res.status(400).json({ error: 'Incorrect verification code. Please check and try again.' });
      return;
    }

    const proofToken = createProofToken(uid, email, 'email_otp');
    res.json({
      verified: true,
      method: 'email_otp',
      proofToken,
    });
  });

  // Sales Order Confirmation Notification: Generate PDF + Excel and dispatch SMTP emails
  app.post('/api/orders/notify', async (req: Request, res: Response) => {
    const authCheck = await authorizeSalesOrderApiRequest(req, awsAuthCfg);
    if (!authCheck.ok) {
      res.status(authCheck.status).json({ error: authCheck.error });
      return;
    }

    const body = req.body as Partial<OrderDocumentPayload> | undefined;
    if (!body?.order?.orderNumber || !Array.isArray(body.lines)) {
      res.status(400).json({ error: 'Confirmed sales order header and line items are required.' });
      return;
    }

    const series = body.order.series;
    if (series !== 'PR' && series !== 'NB') {
      res.status(400).json({ error: 'Sales order series must be explicitly set to PR or NB.' });
      return;
    }
    if (
      (body.order.orderNumber.startsWith('PR-') && series !== 'PR') ||
      (body.order.orderNumber.startsWith('NB-') && series !== 'NB')
    ) {
      res.status(400).json({
        error: `Order number ${body.order.orderNumber} does not match declared series ${series}.`,
      });
      return;
    }

    const payload: OrderDocumentPayload = {
      order: body.order,
      lines: body.lines,
    };

    try {
      const pdfBuf = Buffer.from(buildSingleOrderPdfArrayBuffer(payload));
      const xlsxBuf = Buffer.from(await buildOrdersExcelArrayBuffer([payload]));

      const host = process.env.SMTP_HOST;
      const user = process.env.SMTP_USER;
      const pass = process.env.SMTP_PASS;
      const execEmail = payload.order.createdByEmail;
      const adminEmail = SALES_ADMIN_EMAIL;

      if (!host || !user || !pass) {
        res.json({
          notified: false,
          deliveryMode: 'smtp_unconfigured',
          recipients: {
            salesExecutive: execEmail,
            salesAdmin: adminEmail,
          },
          attachmentsGenerated: {
            pdfBytes: pdfBuf.byteLength,
            xlsxBytes: xlsxBuf.byteLength,
          },
        });
        return;
      }

      const port = Number(process.env.SMTP_PORT || 587);
      const transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
      });

      const fromAddr = process.env.SMTP_FROM || `UConnect — Ultra Aluminium <${user}>`;
      const orderNo = payload.order.orderNumber;
      const discountPct = Number(payload.order.discountPercentage || 0).toFixed(2);

      // 1. Send PDF to Sales Executive
      if (execEmail && execEmail.includes('@')) {
        await transporter.sendMail({
          from: fromAddr,
          to: execEmail,
          subject: `Sales Order Confirmed: ${orderNo} — ${payload.order.customerName}`,
          text: `Sales Order ${orderNo} has been confirmed and submitted for Sales Administrator review.\n\nCustomer: ${payload.order.customerName}\nOrder Date: ${payload.order.orderDate || ''}\nTotal Items: ${payload.lines.length}\nTotal Weight: ${Number(payload.order.totalWeight || 0).toFixed(2)} kg\nOrder Discount: ${discountPct}%\n\nPlease find the Sales Order PDF attached.`,
          attachments: [
            {
              filename: `SalesOrder_${orderNo}.pdf`,
              content: pdfBuf,
              contentType: 'application/pdf',
            },
          ],
        });
      }

      // 2. Send PDF + Excel to Sales Administrator
      if (adminEmail && adminEmail.includes('@')) {
        await transporter.sendMail({
          from: fromAddr,
          to: adminEmail,
          subject: `[Admin Review Required] Sales Order ${orderNo} — ${payload.order.customerName}`,
          text: `A new Sales Order (${orderNo}) has been confirmed by ${payload.order.salesExecutiveName || execEmail}.\n\nCustomer: ${payload.order.customerName}\nTotal Line Items: ${payload.lines.length}\nTotal Weight: ${Number(payload.order.totalWeight || 0).toFixed(2)} kg\nOrder Discount: ${discountPct}%\n\nBoth PDF and Excel (.xlsx) files are attached for Delivery Date scheduling and final confirmation.`,
          attachments: [
            {
              filename: `SalesOrder_${orderNo}.pdf`,
              content: pdfBuf,
              contentType: 'application/pdf',
            },
            {
              filename: `SalesOrder_${orderNo}.xlsx`,
              content: xlsxBuf,
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            },
          ],
        });
      }

      res.json({
        notified: true,
        deliveryMode: 'smtp',
        recipients: {
          salesExecutive: execEmail,
          salesAdmin: adminEmail,
        },
        attachmentsGenerated: {
          pdfBytes: pdfBuf.byteLength,
          xlsxBytes: xlsxBuf.byteLength,
        },
      });
    } catch (err) {
      console.error('Sales order notification error:', err);
      res.status(500).json({ error: 'Failed to generate or dispatch order notifications.' });
    }
  });

  // Customer Portal & 5-Level / 7-Region RBAC API
  mountPortalRoutes(app, {
    baseDir: __dirname,
    signingSecret: SIGNING_SECRET,
    salesAdminEmail: SALES_ADMIN_EMAIL,
    awsDb,
    awsAuth: awsAuthCfg,
    initialPortalStore,
  });

  // Return JSON 404 for unknown API endpoints instead of SPA index.html
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (!USE_STATIC_BUILD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const primaryDist = path.resolve(__dirname, 'dist');
    const amplifyStatic = path.resolve(__dirname, '../../static');
    const distDir = fs.existsSync(primaryDist) ? primaryDist : amplifyStatic;
    app.use(
      '/assets',
      express.static(path.join(distDir, 'assets'), {
        maxAge: '1y',
        immutable: true,
        fallthrough: false,
      })
    );
    app.use((err: Error & { status?: number; code?: string }, _req: Request, res: Response, next: NextFunction) => {
      if (err && (err.status === 404 || err.code === 'ENOENT')) {
        res.status(404).send('Asset not found.');
        return;
      }
      next(err);
    });
    app.use(
      express.static(distDir, {
        index: false,
        maxAge: '1h',
      })
    );
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build artifacts not found. Run npm run build first.');
      }
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`UConnect server listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down HTTP server gracefully...`);
    server.close(() => {
      void awsDb.close().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
