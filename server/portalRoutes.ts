import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express, NextFunction, Request, Response } from 'express';
import nodemailer from 'nodemailer';
import { verifyBearerStaffIdentity, type AwsAuthConfig } from './awsAuth.ts';
import type { AwsDatabaseService } from './awsDb.ts';
import type { CustomerDirectoryLookupEntry } from './outstandingEngine.ts';
import { mountOutstandingRoutes } from './outstandingRoutes.ts';

export type RegionCode = 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'R7';
export const REGION_CODES: RegionCode[] = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'];

export type OrderSeries = 'PR' | 'NB';
export type CustomerOrderStatus =
  | 'submitted'
  | 'pending_review'
  | 'under_review'
  | 'approved'
  | 'pending_payment'
  | 'payment_confirmed'
  | 'processing'
  | 'production_warehouse'
  | 'ready_for_delivery'
  | 'dispatched'
  | 'completed'
  | 'rejected'
  | 'cancelled';

const STAGE_LABELS: Record<CustomerOrderStatus, string> = {
  submitted: 'Submitted',
  pending_review: 'Pending Review',
  under_review: 'Under Review',
  approved: 'Approved',
  pending_payment: 'Pending Payment',
  payment_confirmed: 'Payment Confirmed',
  processing: 'Processing',
  production_warehouse: 'Production / Warehouse',
  ready_for_delivery: 'Ready for Delivery',
  dispatched: 'Dispatched',
  completed: 'Completed',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

const VALID_CUSTOMER_ORDER_STATUSES = new Set<string>(Object.keys(STAGE_LABELS));

const MSG_CUSTOMER_NOT_REGISTERED =
  'Contact the company and get registered to become an Ultra Aluminium Dealer.';
const MSG_EMAIL_MISMATCH =
  'The email address does not match our registered customer information. Please contact Ultra Aluminium for assistance.';
const MSG_SELF_REG_DISABLED =
  'Public self-registration and password login are disabled. Customer accounts are managed by Ultra Aluminium staff and use one-time email OTP login.';

interface SyncedCustomerMaster {
  dealerId: string;
  dealerName: string;
  businessName?: string;
  region: string;
  mc: string;
  asm: string;
  cluster: string;
  email: string;
  phone: string;
  address: string;
  taxId?: string;
  assignedSalesExecUid?: string;
  assignedSalesExecName?: string;
  assignedSalesExecEmail?: string;
  customerLoginStatus?: 'active' | 'inactive';
  emailAuthorized?: boolean;
  phoneAuthorized?: boolean;
  isActive: boolean;
}

interface SyncedItemMaster {
  itemCode: string;
  itemName: string;
  description: string;
  itemSeries: 'PR' | 'NB' | '';
  alumexCode: string;
  swisstekCode: string;
  unitWeight: number;
  weightUnit: string;
  isActive: boolean;
}

interface SyncedConversion {
  otherItemCode: string;
  ultraItemCode: string;
  itemSeries: 'PR' | 'NB' | '';
  isActive: boolean;
}

interface SyncedStockItem {
  itemCode: string;
  availableStock: number;
  stockDate: string;
}

interface StoredActivationToken {
  tokenHash: string;
  customerAccountId: string;
  customerCode: string;
  otpHash: string;
  otpExpiresAt?: number;
  tempPasswordHash?: string;
  tempPasswordVerifiedAt?: string;
  pendingPhone?: string;
  pendingEmail?: string;
  pendingVerifyMethod?: 'email_otp' | 'sms_otp';
  activeLinkEncrypted?: string;
  expiresAt: number;
  failedAttempts: number;
  maxAttempts: number;
  createdAt: string;
  createdByUid: string;
  createdByEmail: string;
  usedAt?: string;
  invalidatedAt?: string;
  invalidatedReason?: string;
}

interface StoredCustomerAccount {
  customerAccountId: string;
  customerCode: string;
  customerName: string;
  companyName: string;
  email: string;
  emailVerified: boolean;
  emailAuthorized?: boolean;
  phone: string;
  phoneNorm: string;
  phoneVerified: boolean;
  phoneAuthorized?: boolean;
  taxId?: string;
  preferredVerificationMethod: 'email_otp' | 'sms_otp';
  shippingAddress: string;
  region: string;
  assignedSalesExecUid: string;
  assignedSalesExecName: string;
  assignedSalesExecEmail: string;
  assignedAsmName: string;
  assignedAsmEmail: string;
  customerLoginStatus?: 'active' | 'inactive';
  accountStatus: 'pending_approval' | 'active' | 'suspended';
  masterMatchStatus: 'matched_authorized_contact' | 'matched_pending_verification' | 'manual_review';
  passwordHash: string;
  passwordEncrypted?: string;
  tempPasswordEncrypted?: string;
  tempPasswordTokenHash?: string;
  tempPasswordReplaced?: boolean;
  verifyChangedBy?: string;
  verifyChangedAt?: string;
  changeRequested?: boolean;
  changeRequestedAt?: string;
  onboardingStatus?: 'new' | 'invited' | 'verified' | 'active';
  activatedAt?: string;
  passwordUpdatedAt?: string;
  failedLoginAttempts: number;
  lockedUntil: number;
  sessionVersion: number;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
  statusUpdatedBy?: string;
  statusUpdatedAt?: string;
}

interface StoredOrderLine {
  lineNumber: number;
  itemCode: string;
  itemName: string;
  sourceCode?: string;
  alumexCode?: string;
  swisstekCode?: string;
  series: OrderSeries;
  orderedQuantity: number;
  approvedQuantity: number;
  unitWeight: number;
  totalWeight: number;
}

interface StoredOrderStatusHistory {
  id: string;
  status: CustomerOrderStatus;
  label: string;
  remarks: string;
  updatedByName: string;
  updatedByRole: string;
  timestamp: string;
}

interface StoredCustomerOrder {
  orderRef: string;
  customerAccountId: string;
  customerCode: string;
  customerName: string;
  companyName: string;
  customerEmail: string;
  customerPhone: string;
  region: string;
  assignedSalesExecUid: string;
  assignedSalesExecName: string;
  assignedSalesExecEmail: string;
  assignedAsmName: string;
  series: OrderSeries;
  lines: StoredOrderLine[];
  totalOrderedQuantity: number;
  totalApprovedQuantity: number;
  totalWeight: number;
  remarks: string;
  currentStatus: CustomerOrderStatus;
  statusRemarks: string;
  statusHistory: StoredOrderStatusHistory[];
  internalOrderNumber?: string;
  internalOrderId?: string;
  isSuperUserTest?: boolean;
  orderTag?: 'SUPER USER TEST ORDER';
  testBadge?: 'SUPER USER TEST';
  testActorUid?: string;
  testActorEmail?: string;
  testActorName?: string;
  orderDate?: string;
  deliveryDate?: string;
  createdAt: string;
  updatedAt: string;
}

interface StoredNotification {
  id: string;
  audience: 'customer' | 'internal';
  customerAccountId?: string;
  region?: string;
  targetRole?: 'all' | 'operator' | 'asm' | 'manager' | 'super_admin';
  targetSalesExecEmail?: string;
  type:
    | 'registration'
    | 'account_activation'
    | 'order_submitted'
    | 'order_status_update'
    | 'payment_update'
    | 'dispatch_update'
    | 'review_required'
    | 'verification_change_request';
  title: string;
  message: string;
  relatedRef?: string;
  isRead: boolean;
  createdAt: string;
}

interface StoredSecurityLog {
  id: string;
  eventType: string;
  actorType: 'customer' | 'internal' | 'anonymous';
  actorId: string;
  actorLabel: string;
  ip: string;
  summary: string;
  timestamp: string;
}

interface StoredSettings {
  portalEnabled: boolean;
  requireManualCustomerApproval: boolean;
  idleTimeoutMinutes: number;
  maxLoginAttempts: number;
  otpExpiryMinutes: number;
  publicPortalUrl?: string;
  updatedBy?: string;
  updatedAt?: string;
}

interface PortalStoreData {
  customers: Record<string, StoredCustomerAccount>;
  orders: Record<string, StoredCustomerOrder>;
  orderCounters: { PR: number; NB: number; year: number };
  testOrders: Record<string, StoredCustomerOrder>;
  testOrderCounters: { PR: number; NB: number; year: number };
  activationTokens: Record<string, StoredActivationToken>;
  notifications: StoredNotification[];
  securityLogs: StoredSecurityLog[];
  settings: StoredSettings;
  syncedCustomers: Record<string, SyncedCustomerMaster>;
  syncedItems: Record<string, SyncedItemMaster>;
  syncedConversions: Record<string, SyncedConversion>;
  syncedStock: Record<string, SyncedStockItem>;
  lastMasterSyncAt?: string;
  revokedSessions: Record<string, number>;
  sessionActivity: Record<string, number>;
  usedOtpChallenges: Record<string, number>;
}

export interface InternalAuthContext {
  uid: string;
  email: string;
  displayName: string;
  role: 'super_admin' | 'master_user' | 'manager' | 'asm' | 'operator' | 'viewer';
  isSuperAdmin: boolean;
  primaryRegion: RegionCode | '';
  authorizedRegions: RegionCode[];
  canAccessSalesOrder: boolean;
  canManageOutstanding?: boolean;
}

export interface PortalRoutesConfig {
  baseDir: string;
  signingSecret: string;
  salesAdminEmail: string;
  awsDb?: AwsDatabaseService;
  awsAuth?: AwsAuthConfig;
  initialPortalStore?: Record<string, unknown> | null;
}

const DEFAULT_SETTINGS: StoredSettings = {
  portalEnabled: true,
  requireManualCustomerApproval: false,
  idleTimeoutMinutes: 30,
  maxLoginAttempts: 5,
  otpExpiryMinutes: 10,
};

function normalizeEmail(raw: unknown): string {
  return String(raw || '').trim().toLowerCase().slice(0, 160);
}

function normalizePhone(raw: unknown): string {
  return String(raw || '').replace(/[^\d+]/g, '').trim().slice(0, 24);
}

function normalizePhoneDigits(raw: unknown): string {
  return String(raw || '').replace(/\D/g, '').slice(-10);
}

function normalizeCode(raw: unknown): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-')
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 40);
}

function sanitizeText(raw: unknown, maxLen: number): string {
  return String(raw || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeRegion(raw: unknown): RegionCode | '' {
  const s = String(raw || '').trim().toUpperCase();
  if ((REGION_CODES as string[]).includes(s)) return s as RegionCode;
  const m = s.match(/\bR([1-7])\b/);
  if (m) return `R${m[1]}` as RegionCode;
  return '';
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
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

function maskEmail(email: string): string {
  const clean = normalizeEmail(email);
  if (!clean || !clean.includes('@')) return '';
  const [local, domain] = clean.split('@');
  if (!local || !domain) return '';
  const vis = local.length <= 2 ? local[0] || '' : local.slice(0, 2);
  return `${vis}${'*'.repeat(Math.max(2, Math.min(6, local.length - vis.length)))}@${domain}`;
}

function maskPhone(phone: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 4) return '';
  return `${'•'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hashTempPasswordToken(tempPwd: string, secret: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`cust-temp-pwd:${String(tempPwd || '').trim()}`)
    .digest('hex');
}

function hashActivationOtp(tokenHash: string, otp: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(`activation:${tokenHash}:${otp}`).digest('hex');
}

function verifyHexEqual(aHex: string, bHex: string): boolean {
  if (!aHex || !bHex || aHex.length !== bHex.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(aHex, 'utf8'), Buffer.from(bHex, 'utf8'));
  } catch {
    return false;
  }
}

function isSafeHttpBaseUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function isPreviewProxyHost(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return /^ais-(?:dev|pre)-/i.test(parsed.hostname);
  } catch {
    return /^https?:\/\/ais-(?:dev|pre)-/i.test(urlStr);
  }
}

function extractInviteTokenFromLink(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const qTok = parsed.searchParams.get('invite') || parsed.searchParams.get('activate');
    if (qTok) return qTok;
    const m = (parsed.hash || '').match(/(?:invite|activate)[=/]([^&#]+)/i);
    if (!m?.[1]) return null;
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  } catch {
    return null;
  }
}

function rewriteInviteUrlWithBase(rawUrl: string, publicBase?: string): string {
  const token = extractInviteTokenFromLink(rawUrl);
  const safeBase = publicBase ? isSafeHttpBaseUrl(publicBase) : null;
  if (!token || !safeBase) return rawUrl;
  return `${safeBase}/?invite=${encodeURIComponent(token)}`;
}

function deriveAesKey(secret: string, scope: string): Buffer {
  return crypto.createHash('sha256').update(`uconnect:${scope}:${secret}`).digest();
}

function encryptSecretValue(plain: string, secret: string, scope: string): string {
  const key = deriveAesKey(secret, scope);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `aes256gcm$${iv.toString('base64url')}$${tag.toString('base64url')}$${enc.toString('base64url')}`;
}

function decryptSecretValue(stored: string | undefined, secret: string, scope: string): string | null {
  if (!stored || !stored.startsWith('aes256gcm$')) return null;
  const parts = stored.split('$');
  if (parts.length !== 4) return null;
  try {
    const key = deriveAesKey(secret, scope);
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const data = Buffer.from(parts[3], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function toPublicCustomer(
  acc: StoredCustomerAccount,
  activationMeta?: {
    activationStatus: 'not_sent' | 'pending_activation' | 'expired' | 'activated';
    activationExpiresAt?: string;
    activeInviteUrl?: string;
  },
  options?: { includeActiveInviteUrl?: boolean }
) {
  const hasPassword = Boolean(acc.passwordHash && acc.passwordHash.startsWith('scrypt$'));
  const hasTempPassword = Boolean(acc.tempPasswordEncrypted || acc.tempPasswordTokenHash);
  const tempPasswordStatus: 'active' | 'replaced' | undefined = hasTempPassword
    ? acc.tempPasswordReplaced === false
      ? 'active'
      : acc.tempPasswordReplaced === true || hasPassword
        ? 'replaced'
        : 'active'
    : undefined;
  const derivedOnboarding: 'new' | 'invited' | 'verified' | 'active' =
    hasPassword || acc.onboardingStatus === 'active'
      ? 'active'
      : acc.onboardingStatus === 'verified'
        ? 'verified'
        : activationMeta?.activationStatus === 'pending_activation' || acc.onboardingStatus === 'invited'
          ? 'invited'
          : 'new';

  return {
    customerAccountId: acc.customerAccountId,
    customerCode: acc.customerCode,
    customerName: acc.customerName,
    companyName: acc.companyName,
    email: acc.email,
    emailVerified: acc.emailVerified,
    phone: acc.phone,
    phoneVerified: acc.phoneVerified,
    preferredVerificationMethod: acc.preferredVerificationMethod || 'email_otp',
    shippingAddress: acc.shippingAddress,
    region: acc.region,
    assignedSalesExecUid: acc.assignedSalesExecUid,
    assignedSalesExecName: acc.assignedSalesExecName,
    assignedSalesExecEmail: acc.assignedSalesExecEmail,
    assignedAsmName: acc.assignedAsmName,
    assignedAsmEmail: acc.assignedAsmEmail,
    taxId: acc.taxId || '',
    emailAuthorized: acc.emailAuthorized ?? acc.emailVerified,
    phoneAuthorized: acc.phoneAuthorized ?? acc.phoneVerified,
    customerLoginStatus: acc.customerLoginStatus || (acc.accountStatus === 'active' ? 'active' : 'inactive'),
    accountStatus: acc.accountStatus,
    masterMatchStatus: acc.masterMatchStatus,
    hasPassword,
    hasTempPassword,
    tempPasswordStatus,
    verifyChangedBy: acc.verifyChangedBy,
    verifyChangedAt: acc.verifyChangedAt,
    changeRequested: Boolean(acc.changeRequested),
    changeRequestedAt: acc.changeRequestedAt,
    activatedAt: acc.activatedAt,
    passwordUpdatedAt: acc.passwordUpdatedAt,
    activationStatus: activationMeta?.activationStatus ?? (acc.activatedAt || hasPassword ? 'activated' : 'not_sent'),
    onboardingStatus: derivedOnboarding,
    activationExpiresAt: activationMeta?.activationExpiresAt,
    ...(options?.includeActiveInviteUrl && activationMeta?.activeInviteUrl
      ? { activeInviteUrl: activationMeta.activeInviteUrl }
      : {}),
    createdAt: acc.createdAt,
    updatedAt: acc.updatedAt,
    lastLoginAt: acc.lastLoginAt,
    statusUpdatedBy: acc.statusUpdatedBy,
    statusUpdatedAt: acc.statusUpdatedAt,
  };
}

type SignedInviteTokenPayload = {
  typ: 'cust_invite';
  jti: string;
  cid: string;
  cc: string;
  cn: string;
  co: string;
  rg?: string;
  se?: string;
  em?: string;
  ph?: string;
  ad?: string;
  vm?: 'email_otp' | 'sms_otp';
  tp: string;
  iat: number;
  exp: number;
};

function createSignedToken(payload: Record<string, unknown>, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySignedTokenAllowExpired<T extends { exp?: number }>(
  token: string,
  secret: string
): { validSig: boolean; expired: boolean; payload: T | null } {
  if (!token || typeof token !== 'string') {
    return { validSig: false, expired: false, payload: null };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { validSig: false, expired: false, payload: null };
  }
  const [encoded, sig] = parts;
  if (!encoded || !sig) {
    return { validSig: false, expired: false, payload: null };
  }
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { validSig: false, expired: false, payload: null };
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T;
    const expired = typeof parsed.exp === 'number' && Date.now() > parsed.exp;
    return { validSig: true, expired, payload: parsed };
  } catch {
    return { validSig: false, expired: false, payload: null };
  }
}

function verifySignedToken<T extends Record<string, unknown>>(token: string, secret: string): T | null {
  const check = verifySignedTokenAllowExpired<T>(token, secret);
  if (!check.validSig || check.expired) return null;
  return check.payload;
}

async function sendPortalEmail(subject: string, toEmail: string, textBody: string, htmlBody?: string): Promise<boolean> {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass || !toEmail || !toEmail.includes('@')) {
    return false;
  }
  const port = Number(process.env.SMTP_PORT || 587);
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });
  await transporter.sendMail({
    from: process.env.SMTP_FROM || `UConnect — Ultra Aluminium <${user}>`,
    to: toEmail,
    subject,
    text: textBody,
    html: htmlBody,
  });
  return true;
}

async function sendPortalSms(toPhone: string, message: string): Promise<boolean> {
  const webhookUrl = process.env.SMS_WEBHOOK_URL;
  if (!webhookUrl || !toPhone) return false;
  try {
    const parsedUrl = new URL(webhookUrl);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') return false;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (process.env.SMS_WEBHOOK_TOKEN) {
      headers.Authorization = `Bearer ${process.env.SMS_WEBHOOK_TOKEN}`;
    }
    const res = await fetch(parsedUrl.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: toPhone, message }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function mountPortalRoutes(app: Express, cfg: PortalRoutesConfig) {
  const configuredDataDir = (process.env.PORTAL_DATA_DIR || '').trim();
  let dataDir = configuredDataDir
    ? path.resolve(configuredDataDir)
    : path.resolve(cfg.baseDir, '.portal-data');
  let storePath = path.join(dataDir, 'portal-store.json');

  function mergeParsedStore(parsed: Partial<PortalStoreData>): PortalStoreData {
    return {
      customers: parsed.customers || {},
      orders: parsed.orders || {},
      orderCounters: parsed.orderCounters || { PR: 0, NB: 0, year: new Date().getFullYear() },
      testOrders: parsed.testOrders || {},
      testOrderCounters: parsed.testOrderCounters || { PR: 0, NB: 0, year: new Date().getFullYear() },
      activationTokens: parsed.activationTokens || {},
      notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
      securityLogs: Array.isArray(parsed.securityLogs) ? parsed.securityLogs : [],
      settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
      syncedCustomers: parsed.syncedCustomers || {},
      syncedItems: parsed.syncedItems || {},
      syncedConversions: parsed.syncedConversions || {},
      syncedStock: parsed.syncedStock || {},
      lastMasterSyncAt: parsed.lastMasterSyncAt,
      revokedSessions: parsed.revokedSessions || {},
      sessionActivity: parsed.sessionActivity || {},
      usedOtpChallenges: parsed.usedOtpChallenges || {},
    };
  }

  function ensureStoreLoaded(): PortalStoreData {
    if (cfg.initialPortalStore && typeof cfg.initialPortalStore === 'object') {
      return mergeParsedStore(cfg.initialPortalStore as Partial<PortalStoreData>);
    }
    try {
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }
      if (fs.existsSync(storePath)) {
        const raw = fs.readFileSync(storePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PortalStoreData>;
        return mergeParsedStore(parsed);
      }
    } catch (err) {
      console.error('Failed to read portal store, initializing clean store:', err);
    }
    return mergeParsedStore({});
  }

  let store: PortalStoreData = ensureStoreLoaded();

  function saveStore() {
    // Trim revoked/activity/used-OTP maps & cap log arrays so disk/DB payload stays compact
    const now = Date.now();
    for (const [sid, exp] of Object.entries(store.revokedSessions)) {
      if (exp < now) delete store.revokedSessions[sid];
    }
    for (const [cid, exp] of Object.entries(store.usedOtpChallenges)) {
      if (exp < now) delete store.usedOtpChallenges[cid];
    }
    for (const [sid, lastTs] of Object.entries(store.sessionActivity)) {
      if (now - lastTs > 12 * 60 * 60 * 1000) delete store.sessionActivity[sid];
    }
    if (store.securityLogs.length > 500) {
      store.securityLogs = store.securityLogs.slice(0, 500);
    }
    if (store.notifications.length > 600) {
      store.notifications = store.notifications.slice(0, 600);
    }
    if (cfg.awsDb) {
      cfg.awsDb.queueSavePortalStoreToDb(store as unknown as Record<string, unknown>);
    }
    if (!cfg.awsDb || cfg.awsDb.getMode() !== 'aws-rds-postgresql') {
      const writeFallbackFile = (dirPath: string, filePath: string) => {
        if (!fs.existsSync(dirPath)) {
          fs.mkdirSync(dirPath, { recursive: true });
        }
        const tmpPath = `${filePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
        fs.renameSync(tmpPath, filePath);
      };
      try {
        writeFallbackFile(dataDir, storePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
          try {
            dataDir = path.join(os.tmpdir(), 'uconnect-portal-data');
            storePath = path.join(dataDir, 'portal-store.json');
            writeFallbackFile(dataDir, storePath);
            return;
          } catch (fallbackErr) {
            console.error('Failed to write fallback temp portal store:', fallbackErr);
          }
        }
        console.error('Failed to write local portal store fallback:', err);
      }
    }
  }

  // Rate-limiting & OTP resend guards
  const ipBuckets = new Map<string, { count: number; resetAt: number }>();
  const otpCooldowns = new Map<string, { lastSentAt: number; hourlyCount: number; hourResetAt: number }>();
  const otpAttempts = new Map<string, number>();

  function getClientIp(req: Request): string {
    return (req.ip || req.socket.remoteAddress || 'unknown').slice(0, 64);
  }

  function rateLimitPortal(maxPerMin = 30) {
    return (req: Request, res: Response, next: NextFunction) => {
      const key = `${getClientIp(req)}:${req.path}`;
      const now = Date.now();
      const cur = ipBuckets.get(key);
      if (!cur || now > cur.resetAt) {
        ipBuckets.set(key, { count: 1, resetAt: now + 60_000 });
        next();
        return;
      }
      if (cur.count >= maxPerMin) {
        res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
        return;
      }
      cur.count += 1;
      next();
    };
  }

  function pushSecurityLog(entry: Omit<StoredSecurityLog, 'id' | 'timestamp'>) {
    store.securityLogs.unshift({
      ...entry,
      id: `SL-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      timestamp: new Date().toISOString(),
    });
  }

  function pushNotification(entry: Omit<StoredNotification, 'id' | 'isRead' | 'createdAt'>) {
    const notif: StoredNotification = {
      ...entry,
      id: `NT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      isRead: false,
      createdAt: new Date().toISOString(),
    };
    store.notifications.unshift(notif);
    return notif;
  }

  function nextOrderRef(series: OrderSeries): string {
    const currentYear = new Date().getFullYear();
    if (store.orderCounters.year !== currentYear) {
      store.orderCounters = { PR: 0, NB: 0, year: currentYear };
    }
    store.orderCounters[series] = (store.orderCounters[series] || 0) + 1;
    return `CO-${series}-${currentYear}-${String(store.orderCounters[series]).padStart(4, '0')}`;
  }

  function findCustomerByEmailOrPhone(identifier: string): StoredCustomerAccount | null {
    const raw = identifier.trim();
    if (!raw) return null;
    if (raw.includes('@')) {
      const email = normalizeEmail(raw);
      return Object.values(store.customers).find((c) => c.email === email) || null;
    }
    const digits = normalizePhoneDigits(raw);
    if (digits.length < 7) return null;
    return Object.values(store.customers).find((c) => c.phoneNorm === digits) || null;
  }

  function computeCustomerKpis(customerAccountId: string) {
    const myOrders = Object.values(store.orders).filter((o) => o.customerAccountId === customerAccountId);
    let pending = 0;
    let processing = 0;
    let completed = 0;
    let rejectedCancelled = 0;
    for (const o of myOrders) {
      if (['submitted', 'pending_review', 'under_review', 'pending_payment'].includes(o.currentStatus)) {
        pending += 1;
      } else if (
        ['approved', 'payment_confirmed', 'processing', 'production_warehouse', 'ready_for_delivery', 'dispatched'].includes(
          o.currentStatus
        )
      ) {
        processing += 1;
      } else if (o.currentStatus === 'completed') {
        completed += 1;
      } else if (o.currentStatus === 'rejected' || o.currentStatus === 'cancelled') {
        rejectedCancelled += 1;
      }
    }
    return {
      totalOrders: myOrders.length,
      pendingOrders: pending,
      processingOrders: processing,
      completedOrders: completed,
      rejectedCancelledOrders: rejectedCancelled,
    };
  }

  function resolveEffectivePortalBaseUrl(requestedBase: string | null, req: Request): string {
    if (requestedBase && !isPreviewProxyHost(requestedBase)) {
      return requestedBase;
    }
    const configuredPublic = store.settings.publicPortalUrl
      ? isSafeHttpBaseUrl(store.settings.publicPortalUrl)
      : null;
    if (configuredPublic) {
      return configuredPublic;
    }
    const envPublic = process.env.PUBLIC_APP_URL
      ? isSafeHttpBaseUrl(process.env.PUBLIC_APP_URL)
      : null;
    if (envPublic) {
      return envPublic;
    }
    return (
      requestedBase ||
      isSafeHttpBaseUrl(process.env.APP_URL || '') ||
      `${req.protocol}://${req.get('host')}`
    );
  }

  function getActivationMeta(acc: StoredCustomerAccount): {
    activationStatus: 'not_sent' | 'pending_activation' | 'expired' | 'activated';
    activationExpiresAt?: string;
    activeInviteUrl?: string;
  } {
    const tokens = Object.values(store.activationTokens)
      .filter((t) => t.customerAccountId === acc.customerAccountId || t.customerCode === acc.customerCode)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const latestActive = tokens.find((t) => !t.usedAt && !t.invalidatedAt);
    if (latestActive) {
      if (Date.now() <= latestActive.expiresAt) {
        const decryptedRaw = decryptSecretValue(latestActive.activeLinkEncrypted, cfg.signingSecret, 'invite-link') || undefined;
        const decryptedUrl = decryptedRaw
          ? rewriteInviteUrlWithBase(decryptedRaw, store.settings.publicPortalUrl)
          : undefined;
        return {
          activationStatus: 'pending_activation',
          activationExpiresAt: new Date(latestActive.expiresAt).toISOString(),
          activeInviteUrl: decryptedUrl,
        };
      }
      return {
        activationStatus: 'expired',
        activationExpiresAt: new Date(latestActive.expiresAt).toISOString(),
      };
    }
    if (acc.activatedAt || (acc.passwordHash && acc.passwordHash.startsWith('scrypt$'))) {
      return { activationStatus: 'activated' };
    }
    if (tokens.some((t) => !t.usedAt && Date.now() > t.expiresAt)) {
      return { activationStatus: 'expired' };
    }
    return { activationStatus: 'not_sent' };
  }

  function nextTestOrderRef(series: OrderSeries): string {
    const currentYear = new Date().getFullYear();
    if (store.testOrderCounters.year !== currentYear) {
      store.testOrderCounters = { PR: 0, NB: 0, year: currentYear };
    }
    store.testOrderCounters[series] = (store.testOrderCounters[series] || 0) + 1;
    return `TEST-${series}-${currentYear}-${String(store.testOrderCounters[series]).padStart(4, '0')}`;
  }

  function getOrBuildTestCustomer(customerCode: string): StoredCustomerAccount | null {
    const clean = normalizeCode(customerCode);
    if (!clean) return null;
    const existing = findPortalCustomerByCode(clean);
    if (existing) return existing;
    const master = store.syncedCustomers[clean];
    if (!master) return null;
    const nowIso = new Date().toISOString();
    return {
      customerAccountId: `CUST-${clean}`,
      customerCode: clean,
      customerName: master.dealerName || clean,
      companyName: master.businessName || master.dealerName || clean,
      email: master.email || '',
      emailVerified: Boolean(master.emailAuthorized),
      emailAuthorized: Boolean(master.emailAuthorized),
      phone: master.phone || '',
      phoneNorm: normalizePhoneDigits(master.phone),
      phoneVerified: Boolean(master.phoneAuthorized),
      phoneAuthorized: Boolean(master.phoneAuthorized),
      taxId: master.taxId || '',
      preferredVerificationMethod: 'email_otp',
      shippingAddress: master.address || '',
      region: normalizeRegion(master.region) || master.region || '',
      assignedSalesExecUid: master.assignedSalesExecUid || '',
      assignedSalesExecName: master.assignedSalesExecName || 'Assigned Sales Team',
      assignedSalesExecEmail: master.assignedSalesExecEmail || '',
      assignedAsmName: master.asm || '',
      assignedAsmEmail: '',
      customerLoginStatus: master.customerLoginStatus || 'inactive',
      accountStatus: master.customerLoginStatus === 'active' ? 'active' : 'suspended',
      masterMatchStatus: 'matched_pending_verification',
      passwordHash: '',
      failedLoginAttempts: 0,
      lockedUntil: 0,
      sessionVersion: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  function ensurePortalCustomerAccountForActivation(customerCode: string, actorEmail: string): StoredCustomerAccount | null {
    const clean = normalizeCode(customerCode);
    if (!clean) return null;
    const existing = findPortalCustomerByCode(clean);
    if (existing) return existing;
    const master = store.syncedCustomers[clean];
    if (!master) return null;
    const nowIso = new Date().toISOString();
    const customerAccountId = `CUST-${clean}`;
    const created: StoredCustomerAccount = {
      customerAccountId,
      customerCode: clean,
      customerName: master.dealerName || clean,
      companyName: master.businessName || master.dealerName || clean,
      email: master.email || '',
      emailVerified: Boolean(master.emailAuthorized),
      emailAuthorized: Boolean(master.emailAuthorized),
      phone: master.phone || '',
      phoneNorm: normalizePhoneDigits(master.phone),
      phoneVerified: Boolean(master.phoneAuthorized),
      phoneAuthorized: Boolean(master.phoneAuthorized),
      taxId: master.taxId || '',
      preferredVerificationMethod: 'email_otp',
      shippingAddress: master.address || master.businessName || master.dealerName || clean,
      region: normalizeRegion(master.region) || master.region || '',
      assignedSalesExecUid: master.assignedSalesExecUid || '',
      assignedSalesExecName: master.assignedSalesExecName || 'Assigned Sales Team',
      assignedSalesExecEmail: master.assignedSalesExecEmail || '',
      assignedAsmName: master.asm || '',
      assignedAsmEmail: '',
      customerLoginStatus: master.customerLoginStatus || 'inactive',
      accountStatus: master.customerLoginStatus === 'active' ? 'active' : 'pending_approval',
      masterMatchStatus: 'matched_pending_verification',
      passwordHash: '',
      failedLoginAttempts: 0,
      lockedUntil: 0,
      sessionVersion: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      statusUpdatedBy: actorEmail,
      statusUpdatedAt: nowIso,
    };
    store.customers[customerAccountId] = created;
    return created;
  }

  function requireCustomerAuth(req: Request): {
    ok: true;
    customer: StoredCustomerAccount;
    sid: string;
    exp: number;
    sessionType: 'customer' | 'super_user_test';
    testActor?: { uid: string; email: string; displayName: string };
  } | {
    ok: false;
    status: number;
    error: string;
  } {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim();
    if (!token) {
      return { ok: false, status: 401, error: 'Customer authentication token is required.' };
    }
    const payload = verifySignedToken<{
      typ: string;
      sid: string;
      customerAccountId: string;
      customerCode?: string;
      sv: number;
      exp: number;
      sessionType?: 'customer' | 'super_user_test';
      testActorUid?: string;
      testActorEmail?: string;
      testActorName?: string;
    }>(token, cfg.signingSecret);

    if (!payload || !payload.sid || !payload.customerAccountId) {
      return { ok: false, status: 401, error: 'Session expired or invalid. Please sign in again.' };
    }
    if (store.revokedSessions[payload.sid]) {
      return { ok: false, status: 401, error: 'Session has been signed out. Please sign in again.' };
    }

    // Super User Customer View / Test Mode Session
    if (payload.typ === 'super_user_test_session' && payload.sessionType === 'super_user_test') {
      if (
        !payload.testActorUid ||
        !payload.testActorEmail ||
        payload.testActorEmail.toLowerCase() !== cfg.salesAdminEmail.toLowerCase()
      ) {
        return { ok: false, status: 403, error: 'Unauthorized test mode session.' };
      }
      const customer =
        store.customers[payload.customerAccountId] ||
        (payload.customerCode ? getOrBuildTestCustomer(payload.customerCode) : null);
      if (!customer) {
        return { ok: false, status: 404, error: 'Selected customer account not found.' };
      }
      const now = Date.now();
      store.sessionActivity[payload.sid] = now;
      return {
        ok: true,
        customer,
        sid: payload.sid,
        exp: payload.exp,
        sessionType: 'super_user_test',
        testActor: {
          uid: payload.testActorUid,
          email: payload.testActorEmail,
          displayName: payload.testActorName || 'Super User',
        },
      };
    }

    if (payload.typ !== 'customer_session') {
      return { ok: false, status: 401, error: 'Session expired or invalid. Please sign in again.' };
    }

    const customer = store.customers[payload.customerAccountId];
    if (!customer) {
      return { ok: false, status: 401, error: 'Customer account not found.' };
    }
    if (customer.sessionVersion !== payload.sv) {
      return { ok: false, status: 401, error: 'Your session is no longer valid. Please sign in again.' };
    }
    if (customer.accountStatus === 'suspended' || customer.customerLoginStatus === 'inactive') {
      return { ok: false, status: 403, error: 'Your customer login access is currently inactive. Please contact Ultra Aluminium for assistance.' };
    }
    if (customer.accountStatus !== 'active') {
      return { ok: false, status: 403, error: 'Your customer account is pending verification and activation.' };
    }

    // Server-side idle timeout enforcement
    const now = Date.now();
    const idleLimitMs = Math.max(5, store.settings.idleTimeoutMinutes || 30) * 60_000;
    const lastActive = store.sessionActivity[payload.sid];
    if (lastActive && now - lastActive > idleLimitMs) {
      store.revokedSessions[payload.sid] = payload.exp;
      saveStore();
      return { ok: false, status: 401, error: 'Session timed out due to inactivity. Please sign in again.' };
    }
    store.sessionActivity[payload.sid] = now;
    return { ok: true, customer, sid: payload.sid, exp: payload.exp, sessionType: 'customer' };
  }

  async function requireInternalAuth(req: Request): Promise<{
    ok: true;
    user: InternalAuthContext;
  } | {
    ok: false;
    status: number;
    error: string;
  }> {
    if (!cfg.awsAuth || !cfg.awsDb) {
      return { ok: false, status: 500, error: 'Server auth configuration unavailable.' };
    }
    try {
      const authRes = await verifyBearerStaffIdentity(req, cfg.awsAuth);
      if (!authRes.ok) {
        return authRes;
      }
      const staff = authRes.identity;
      const isSuperAdmin = staff.email.toLowerCase() === cfg.salesAdminEmail.toLowerCase();
      if (isSuperAdmin) {
        return {
          ok: true,
          user: {
            uid: staff.uid,
            email: staff.email,
            displayName: staff.displayName || 'Super User',
            role: 'super_admin',
            isSuperAdmin: true,
            primaryRegion: '',
            authorizedRegions: [...REGION_CODES],
            canAccessSalesOrder: true,
          },
        };
      }

      const userRecord = await cfg.awsDb.getDoc(`users/${staff.uid}`);
      if (!userRecord) {
        return { ok: false, status: 403, error: 'Internal user profile not found or unauthorized.' };
      }
      const fields = userRecord.data || {};
      const accountStatus = String(fields.accountStatus || '');
      const twoFactorVerified = fields.twoFactorVerified === true;
      const rawRole = String(fields.role || 'viewer');
      const role = (['super_admin', 'master_user', 'manager', 'asm', 'operator', 'viewer'].includes(rawRole)
        ? rawRole
        : 'viewer') as InternalAuthContext['role'];

      if (accountStatus !== 'active' || !twoFactorVerified) {
        return { ok: false, status: 403, error: 'Account is suspended or 2-step verification is incomplete.' };
      }

      const rawPrimary = String(fields.primaryRegion || '');
      const primaryRegion = normalizeRegion(rawPrimary);
      const rawAuthRegions = fields.authorizedRegions;
      const regionSet = new Set<RegionCode>();
      if (primaryRegion) regionSet.add(primaryRegion);
      if (Array.isArray(rawAuthRegions)) {
        for (const r of rawAuthRegions) {
          const norm = normalizeRegion(r);
          if (norm) regionSet.add(norm);
        }
      }
      const authorizedRegions: RegionCode[] =
        role === 'manager' && regionSet.size === 0 && !Array.isArray(rawAuthRegions)
          ? [...REGION_CODES]
          : Array.from(regionSet).sort();

      const explicitSales = fields.canAccessSalesOrder;
      const canAccessSalesOrder =
        typeof explicitSales === 'boolean'
          ? explicitSales
          : role === 'manager' || role === 'asm' || role === 'operator';
      const canManageOutstanding =
        typeof fields.canManageOutstanding === 'boolean'
          ? fields.canManageOutstanding
          : role === 'manager';

      return {
        ok: true,
        user: {
          uid: staff.uid,
          email: staff.email,
          displayName: String(fields.displayName || staff.displayName || staff.email),
          role,
          isSuperAdmin: false,
          primaryRegion,
          authorizedRegions,
          canAccessSalesOrder,
          canManageOutstanding,
        },
      };
    } catch {
      return { ok: false, status: 500, error: 'Unable to verify internal staff authorization.' };
    }
  }

  function canInternalUserSeeRecord(
    user: InternalAuthContext,
    record: {
      region?: string;
      assignedSalesExecUid?: string;
      assignedSalesExecEmail?: string;
      assignedSalesExecName?: string;
      assignedAsmName?: string;
      assignedAsmEmail?: string;
    }
  ): boolean {
    if (user.isSuperAdmin || user.role === 'master_user') return true;
    const recRegion = normalizeRegion(record.region);
    if (user.role === 'manager') {
      if (user.authorizedRegions.length === REGION_CODES.length) return true;
      if (!recRegion) return true;
      return user.authorizedRegions.includes(recRegion);
    }
    if (user.role === 'asm') {
      if (recRegion && user.authorizedRegions.includes(recRegion)) return true;
      const myName = user.displayName.trim().toLowerCase();
      const myEmail = user.email.trim().toLowerCase();
      if (record.assignedAsmEmail && record.assignedAsmEmail.toLowerCase() === myEmail) return true;
      if (myName && record.assignedAsmName && record.assignedAsmName.toLowerCase() === myName) return true;
      return false;
    }
    if (user.role === 'operator') {
      // Sales Executives only see customers/orders assigned to them within their authorized regions
      const regionAllowed =
        user.authorizedRegions.length === 0
          ? !recRegion
          : recRegion !== '' && user.authorizedRegions.includes(recRegion);
      const myUid = user.uid;
      const myEmail = user.email.toLowerCase();
      const myName = user.displayName.trim().toLowerCase();
      const assignedMatch =
        (record.assignedSalesExecUid && record.assignedSalesExecUid === myUid) ||
        (record.assignedSalesExecEmail && record.assignedSalesExecEmail.toLowerCase() === myEmail) ||
        (myName && record.assignedSalesExecName && record.assignedSalesExecName.toLowerCase() === myName);
      if (assignedMatch && (user.authorizedRegions.length === 0 || !recRegion || user.authorizedRegions.includes(recRegion))) {
        return true;
      }
      return regionAllowed && !record.assignedSalesExecUid && !record.assignedSalesExecEmail && !record.assignedSalesExecName;
    }
    return false;
  }

  function resolveItemFromSyncedMaster(rawCode: string, series: OrderSeries): {
    item: SyncedItemMaster;
    sourceCode?: string;
  } | null {
    const clean = normalizeCode(rawCode);
    if (!clean) return null;

    const allItems = Object.values(store.syncedItems);
    const activeSeriesMatches = (it: SyncedItemMaster) => it.isActive && it.itemSeries === series;

    // 1. Direct Ultra Item Code
    const direct = store.syncedItems[clean];
    if (direct && activeSeriesMatches(direct)) return { item: direct };

    // 2. Alumex / Swisstek alias on Item Master
    const aliasMatch = allItems.find(
      (it) =>
        activeSeriesMatches(it) &&
        (normalizeCode(it.alumexCode) === clean || normalizeCode(it.swisstekCode) === clean)
    );
    if (aliasMatch) return { item: aliasMatch, sourceCode: clean };

    // 3. Conversion Master fallback
    const conv = store.syncedConversions[clean];
    if (conv && conv.isActive) {
      const mapped = store.syncedItems[normalizeCode(conv.ultraItemCode)];
      if (mapped && activeSeriesMatches(mapped)) {
        return { item: mapped, sourceCode: conv.otherItemCode };
      }
    }
    return null;
  }

  function findPortalCustomerByCode(code: string): StoredCustomerAccount | null {
    const clean = normalizeCode(code);
    if (!clean) return null;
    return Object.values(store.customers).find((c) => c.customerCode === clean) || null;
  }

  function upsertPortalCustomerFromMaster(
    master: SyncedCustomerMaster,
    actorEmail = 'customer_master_sync'
  ): StoredCustomerAccount | null {
    const code = normalizeCode(master.dealerId);
    if (!code) return null;
    const nowIso = new Date().toISOString();
    const existing = findPortalCustomerByCode(code);
    const hasEmail = Boolean(master.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(master.email));
    const loginRequestedActive =
      master.isActive &&
      master.customerLoginStatus === 'active' &&
      master.emailAuthorized !== false &&
      hasEmail;

    if (existing) {
      const emailChanged = hasEmail && master.email !== existing.email;
      const prevActive = existing.accountStatus === 'active';
      existing.customerName = master.dealerName || existing.customerName;
      existing.companyName = master.businessName || master.dealerName || existing.companyName;
      if (master.email) existing.email = master.email;
      if (master.phone) {
        existing.phone = master.phone;
        existing.phoneNorm = normalizePhoneDigits(master.phone);
      }
      if (master.address) existing.shippingAddress = master.address;
      if (master.taxId !== undefined) existing.taxId = master.taxId;
      existing.region = normalizeRegion(master.region) || master.region || existing.region;
      if (master.assignedSalesExecUid !== undefined && master.assignedSalesExecUid) {
        existing.assignedSalesExecUid = master.assignedSalesExecUid;
      }
      if (master.assignedSalesExecName !== undefined && master.assignedSalesExecName) {
        existing.assignedSalesExecName = master.assignedSalesExecName;
      }
      if (master.assignedSalesExecEmail !== undefined && master.assignedSalesExecEmail) {
        existing.assignedSalesExecEmail = master.assignedSalesExecEmail;
      }
      if (master.asm) existing.assignedAsmName = master.asm;
      if (master.emailAuthorized !== undefined) {
        existing.emailAuthorized = master.emailAuthorized;
        existing.emailVerified = master.emailAuthorized;
      }
      if (master.phoneAuthorized !== undefined) {
        existing.phoneAuthorized = master.phoneAuthorized;
        existing.phoneVerified = master.phoneAuthorized;
      }
      if (master.customerLoginStatus !== undefined) {
        existing.customerLoginStatus = master.customerLoginStatus;
        if (!master.isActive || master.customerLoginStatus === 'inactive') {
          existing.accountStatus = 'suspended';
        } else if (loginRequestedActive) {
          existing.accountStatus = 'active';
          existing.masterMatchStatus = 'matched_authorized_contact';
        }
      } else if (!master.isActive) {
        existing.accountStatus = 'suspended';
        existing.customerLoginStatus = 'inactive';
      }

      if (emailChanged || (prevActive && existing.accountStatus !== 'active')) {
        existing.sessionVersion = (existing.sessionVersion || 1) + 1;
      }
      existing.statusUpdatedBy = actorEmail;
      existing.statusUpdatedAt = nowIso;
      existing.updatedAt = nowIso;
      return existing;
    }

    // Also include active Customer Master records that do not yet have contact details
    // so staff/Super User can send them a one-time onboarding link to fill profile, verify 2FA & set password.
    if (!master.isActive && !loginRequestedActive) {
      return null;
    }

    const customerAccountId = `CUST-${code}`;
    const created: StoredCustomerAccount = {
      customerAccountId,
      customerCode: code,
      customerName: master.dealerName || code,
      companyName: master.businessName || master.dealerName || code,
      email: hasEmail ? master.email : '',
      emailVerified: loginRequestedActive ? master.emailAuthorized !== false : false,
      emailAuthorized: loginRequestedActive ? master.emailAuthorized !== false : false,
      phone: master.phone || '',
      phoneNorm: normalizePhoneDigits(master.phone),
      phoneVerified: Boolean(master.phoneAuthorized),
      phoneAuthorized: Boolean(master.phoneAuthorized),
      taxId: master.taxId || '',
      preferredVerificationMethod: 'sms_otp',
      shippingAddress: master.address || master.businessName || master.dealerName || code,
      region: normalizeRegion(master.region) || master.region || '',
      assignedSalesExecUid: master.assignedSalesExecUid || '',
      assignedSalesExecName: master.assignedSalesExecName || 'Assigned Sales Team',
      assignedSalesExecEmail: master.assignedSalesExecEmail || '',
      assignedAsmName: master.asm || '',
      assignedAsmEmail: '',
      customerLoginStatus: loginRequestedActive ? 'active' : 'inactive',
      accountStatus: loginRequestedActive ? 'active' : 'pending_approval',
      masterMatchStatus: loginRequestedActive ? 'matched_authorized_contact' : 'matched_pending_verification',
      passwordHash: '',
      onboardingStatus: 'new',
      failedLoginAttempts: 0,
      lockedUntil: 0,
      sessionVersion: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      statusUpdatedBy: actorEmail,
      statusUpdatedAt: nowIso,
    };
    store.customers[customerAccountId] = created;
    return created;
  }

  // =========================================================================
  // PUBLIC CUSTOMER ACTIVATION LINK, OTP LOGIN & PASSWORD LOGIN ENDPOINTS
  // =========================================================================

  // Minimal-PII searchable customer directory (NEVER exposes full email/phone/address/TIN/staff info!)
  app.get('/api/portal/auth/customers', rateLimitPortal(60), (req: Request, res: Response) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const byCode = new Map<
      string,
      {
        customerCode: string;
        customerName: string;
        businessName: string;
        region: string;
        preferredVerificationMethod: 'email_otp' | 'sms_otp';
        hasPassword: boolean;
        emailHint: string;
        phoneHint: string;
      }
    >();

    for (const m of Object.values(store.syncedCustomers)) {
      if (!m.isActive) continue;
      const code = normalizeCode(m.dealerId);
      if (!code) continue;
      const acc = findPortalCustomerByCode(code);
      byCode.set(code, {
        customerCode: code,
        customerName: sanitizeText(acc?.customerName || m.dealerName, 120),
        businessName: sanitizeText(acc?.companyName || m.businessName || m.dealerName, 120),
        region: sanitizeText(normalizeRegion(acc?.region || m.region) || m.region, 40),
        preferredVerificationMethod: acc?.preferredVerificationMethod || 'email_otp',
        hasPassword: Boolean(acc?.passwordHash && acc.passwordHash.startsWith('scrypt$')),
        emailHint: maskEmail(acc?.email || m.email),
        phoneHint: maskPhone(acc?.phone || m.phone),
      });
    }

    // Fallback for any portal account created directly before a full master sync
    for (const c of Object.values(store.customers)) {
      if (c.accountStatus === 'suspended' && c.customerLoginStatus === 'inactive') continue;
      const code = normalizeCode(c.customerCode);
      if (!code || byCode.has(code)) continue;
      byCode.set(code, {
        customerCode: code,
        customerName: sanitizeText(c.customerName, 120),
        businessName: sanitizeText(c.companyName || c.customerName, 120),
        region: sanitizeText(normalizeRegion(c.region) || c.region, 40),
        preferredVerificationMethod: c.preferredVerificationMethod || 'email_otp',
        hasPassword: Boolean(c.passwordHash && c.passwordHash.startsWith('scrypt$')),
        emailHint: maskEmail(c.email),
        phoneHint: maskPhone(c.phone),
      });
    }

    const filtered = Array.from(byCode.values())
      .filter((item) => {
        if (!q) return true;
        return (
          item.businessName.toLowerCase().includes(q) ||
          item.customerName.toLowerCase().includes(q) ||
          item.customerCode.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => a.businessName.localeCompare(b.businessName))
      .slice(0, 50);

    res.json({ customers: filtered });
  });

  function resolveInviteRecord(rawToken: string):
    | {
        ok: true;
        tokenHash: string;
        record: StoredActivationToken;
        customer: StoredCustomerAccount | null;
        signedPayload: SignedInviteTokenPayload | null;
      }
    | { ok: false; status: number; error: string } {
    const cleaned = String(rawToken || '').trim();
    if (!cleaned || cleaned.length < 16) {
      return {
        ok: false,
        status: 400,
        error: 'This one-time link is not valid. Ask the Super User for a new link.',
      };
    }

    const tokenHash = sha256Hex(cleaned);
    const sigCheck = verifySignedTokenAllowExpired<SignedInviteTokenPayload>(cleaned, cfg.signingSecret);
    const signedPayload =
      sigCheck.validSig && sigCheck.payload?.typ === 'cust_invite' ? sigCheck.payload : null;

    let record = store.activationTokens[tokenHash];

    if (!record) {
      if (!signedPayload) {
        return {
          ok: false,
          status: 404,
          error: 'This one-time link is not valid. Ask the Super User for a new link.',
        };
      }
      if (sigCheck.expired) {
        return {
          ok: false,
          status: 410,
          error: 'This one-time link has expired. Ask the Super User for a new link.',
        };
      }

      const code = normalizeCode(signedPayload.cc);
      const nowIso = new Date().toISOString();
      let cust =
        store.customers[signedPayload.cid] ||
        findPortalCustomerByCode(code) ||
        ensurePortalCustomerAccountForActivation(code, 'signed_invite_sync');

      if (!cust) {
        cust = {
          customerAccountId: signedPayload.cid || `CUST-${code}`,
          customerCode: code,
          customerName: sanitizeText(signedPayload.cn || code, 120),
          companyName: sanitizeText(signedPayload.co || signedPayload.cn || code, 120),
          email: normalizeEmail(signedPayload.em),
          emailVerified: false,
          emailAuthorized: false,
          phone: normalizePhone(signedPayload.ph),
          phoneNorm: normalizePhoneDigits(signedPayload.ph),
          phoneVerified: false,
          phoneAuthorized: false,
          taxId: '',
          preferredVerificationMethod:
            signedPayload.vm === 'email_otp' ? 'email_otp' : 'sms_otp',
          shippingAddress: sanitizeText(signedPayload.ad || signedPayload.co || code, 250),
          region: normalizeRegion(signedPayload.rg) || signedPayload.rg || '',
          assignedSalesExecUid: '',
          assignedSalesExecName: sanitizeText(signedPayload.se || 'Assigned Sales Team', 120),
          assignedSalesExecEmail: '',
          assignedAsmName: '',
          assignedAsmEmail: '',
          customerLoginStatus: 'inactive',
          accountStatus: 'pending_approval',
          masterMatchStatus: 'matched_pending_verification',
          passwordHash: '',
          tempPasswordTokenHash: signedPayload.tp,
          tempPasswordReplaced: false,
          onboardingStatus: 'invited',
          failedLoginAttempts: 0,
          lockedUntil: 0,
          sessionVersion: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
          statusUpdatedBy: 'signed_invite_link',
          statusUpdatedAt: nowIso,
        };
        store.customers[cust.customerAccountId] = cust;
      } else {
        if (!cust.tempPasswordTokenHash && signedPayload.tp) {
          cust.tempPasswordTokenHash = signedPayload.tp;
        }
        if (cust.tempPasswordReplaced === undefined) {
          cust.tempPasswordReplaced = false;
        }
      }

      record = {
        tokenHash,
        customerAccountId: cust.customerAccountId,
        customerCode: cust.customerCode,
        otpHash: '',
        tempPasswordHash: signedPayload.tp,
        expiresAt: signedPayload.exp,
        failedAttempts: 0,
        maxAttempts: Math.max(3, store.settings.maxLoginAttempts || 5),
        createdAt: new Date(signedPayload.iat || Date.now()).toISOString(),
        createdByUid: 'signed_invite',
        createdByEmail: 'signed_invite',
      };
      store.activationTokens[tokenHash] = record;
      saveStore();
    }

    if (record.usedAt) {
      return {
        ok: false,
        status: 410,
        error: 'This one-time link was already used. You can sign in or close this window.',
      };
    }
    if (record.invalidatedAt) {
      return {
        ok: false,
        status: 410,
        error: 'This one-time link has been replaced by a newer link. Please use the latest link sent to you.',
      };
    }
    if (Date.now() > record.expiresAt) {
      return {
        ok: false,
        status: 410,
        error: 'This one-time link has expired. Ask the Super User for a new link.',
      };
    }
    if (record.failedAttempts >= record.maxAttempts) {
      return {
        ok: false,
        status: 429,
        error: 'Too many invalid attempts for this link. Ask the Super User or staff for a new link.',
      };
    }

    const customer =
      store.customers[record.customerAccountId] ||
      findPortalCustomerByCode(record.customerCode) ||
      null;

    return { ok: true, tokenHash, record, customer, signedPayload };
  }

  // One-Time Link Step 0: Validate link token ONLY (NEVER expose phone/email/verification details before Temporary Password!)
  app.get('/api/portal/auth/activate/inspect', rateLimitPortal(30), (req: Request, res: Response) => {
    const rawToken = String(req.query.token || '').trim();
    const resolved = resolveInviteRecord(rawToken);
    if (!resolved.ok) {
      res.status(resolved.status).json({ error: resolved.error });
      return;
    }
    const { record, customer, signedPayload } = resolved;
    const master = store.syncedCustomers[record.customerCode];
    const hasTempGate = Boolean(
      record.tempPasswordHash ||
        customer?.tempPasswordEncrypted ||
        customer?.tempPasswordTokenHash ||
        signedPayload?.tp
    );

    res.json({
      valid: true,
      requiresTempPassword: hasTempGate,
      customerCode: record.customerCode,
      customerName: sanitizeText(
        customer?.customerName || master?.dealerName || signedPayload?.cn || '',
        120
      ),
      companyName: sanitizeText(
        customer?.companyName ||
          master?.businessName ||
          master?.dealerName ||
          signedPayload?.co ||
          record.customerCode,
        120
      ),
      onboardingStatus: customer?.onboardingStatus || 'invited',
      expiresAt: new Date(record.expiresAt).toISOString(),
      remainingAttempts: Math.max(0, record.maxAttempts - record.failedAttempts),
    });
  });

  // One-Time Link Step 1: Verify Temporary Password -> ONLY THEN reveal Verification Source details
  app.post('/api/portal/auth/activate/verify-temp-password', rateLimitPortal(25), (req: Request, res: Response) => {
    const rawToken = String(req.body?.token || '').trim();
    const tempPassword = String(req.body?.tempPassword || '').trim();
    const resolved = resolveInviteRecord(rawToken);
    if (!resolved.ok) {
      res.status(resolved.status).json({ error: resolved.error });
      return;
    }
    const { tokenHash, record, customer, signedPayload } = resolved;

    if (!tempPassword) {
      res.status(400).json({ error: 'Enter your temporary password.' });
      return;
    }

    const candidateHash = hashTempPasswordToken(tempPassword, cfg.signingSecret);
    const decryptedStoredTemp = decryptSecretValue(
      customer?.tempPasswordEncrypted,
      cfg.signingSecret,
      'customer-temp-pwd'
    );
    const expectedHash =
      record.tempPasswordHash ||
      signedPayload?.tp ||
      customer?.tempPasswordTokenHash ||
      (decryptedStoredTemp ? hashTempPasswordToken(decryptedStoredTemp, cfg.signingSecret) : '');

    const isTempValid = expectedHash
      ? verifyHexEqual(expectedHash, candidateHash)
      : Boolean(
          decryptedStoredTemp !== null &&
            decryptedStoredTemp.length === tempPassword.length &&
            verifyHexEqual(
              Buffer.from(decryptedStoredTemp, 'utf8').toString('hex'),
              Buffer.from(tempPassword, 'utf8').toString('hex')
            )
        );

    if (!isTempValid) {
      record.failedAttempts += 1;
      pushSecurityLog({
        eventType: 'activation_temp_pwd_failed',
        actorType: 'anonymous',
        actorId: record.customerCode,
        actorLabel: `${record.customerCode} (temp password)`,
        ip: getClientIp(req),
        summary: `Invalid temporary password attempt (${record.failedAttempts}/${record.maxAttempts})`,
      });
      saveStore();
      res.status(400).json({
        error: `Incorrect temporary password. Ask Ultra Aluminium staff for your temporary password and try again. (${Math.max(0, record.maxAttempts - record.failedAttempts)} attempt(s) remaining.)`,
      });
      return;
    }

    record.failedAttempts = 0;
    record.tempPasswordVerifiedAt = new Date().toISOString();
    saveStore();

    const tempPasswordProofToken = createSignedToken(
      {
        typ: 'activation_temp_pwd',
        th: tokenHash,
        cid: record.customerAccountId,
        cc: record.customerCode,
        exp: Date.now() + 30 * 60_000,
      },
      cfg.signingSecret
    );

    const master = store.syncedCustomers[record.customerCode];
    res.json({
      verified: true,
      tempPasswordProofToken,
      customerCode: record.customerCode,
      customerName: sanitizeText(
        customer?.customerName || master?.dealerName || signedPayload?.cn || '',
        120
      ),
      companyName: sanitizeText(
        customer?.companyName || master?.businessName || signedPayload?.co || record.customerCode,
        120
      ),
      phone: record.pendingPhone || customer?.phone || master?.phone || signedPayload?.ph || '',
      email: record.pendingEmail || customer?.email || master?.email || signedPayload?.em || '',
      shippingAddress:
        customer?.shippingAddress || master?.address || signedPayload?.ad || '',
      preferredVerificationMethod:
        record.pendingVerifyMethod ||
        customer?.preferredVerificationMethod ||
        signedPayload?.vm ||
        'sms_otp',
    });
  });

  // One-Time Link Step 2 -> Step 3: Save profile contact details & send 2-step verification OTP
  app.post('/api/portal/auth/activate/send-otp', rateLimitPortal(20), async (req: Request, res: Response) => {
    const rawToken = String(req.body?.token || '').trim();
    const tempPasswordProofToken = String(req.body?.tempPasswordProofToken || '').trim();
    const phone = normalizePhone(req.body?.phone);
    const phoneNorm = normalizePhoneDigits(phone);
    const email = normalizeEmail(req.body?.email);
    const rawMethod = String(req.body?.verifyMethod || req.body?.preferredVerificationMethod || 'sms_otp').toLowerCase();
    const verifyMethod: 'email_otp' | 'sms_otp' =
      rawMethod === 'email' || rawMethod === 'email_otp' ? 'email_otp' : 'sms_otp';

    const resolved = resolveInviteRecord(rawToken);
    if (!resolved.ok) {
      res.status(resolved.status).json({ error: resolved.error });
      return;
    }
    const { tokenHash, record } = resolved;

    const tempProof = verifySignedToken<{
      typ: string;
      th: string;
      exp: number;
    }>(tempPasswordProofToken, cfg.signingSecret);
    if (!tempProof || tempProof.typ !== 'activation_temp_pwd' || tempProof.th !== tokenHash) {
      res.status(401).json({
        error: 'Please enter and verify your temporary password first.',
      });
      return;
    }

    if (!/^\+?\d{7,15}$/.test(phone) || phoneNorm.length < 7) {
      res.status(400).json({ error: 'Enter a valid contact number: 7 to 15 digits, with country code.' });
      return;
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      res.status(400).json({ error: 'Enter a valid email address.' });
      return;
    }

    // Prevent claiming another customer's email/phone
    const emailConflict = Object.values(store.customers).find(
      (c) => c.customerCode !== record.customerCode && c.email && normalizeEmail(c.email) === email
    );
    if (emailConflict) {
      res.status(409).json({ error: 'This email address is already linked to another customer account.' });
      return;
    }
    const phoneConflict = Object.values(store.customers).find(
      (c) => c.customerCode !== record.customerCode && c.phoneNorm && c.phoneNorm === phoneNorm
    );
    if (phoneConflict) {
      res.status(409).json({ error: 'This contact number is already linked to another customer account.' });
      return;
    }

    const customer =
      store.customers[record.customerAccountId] ||
      ensurePortalCustomerAccountForActivation(record.customerCode, 'customer_onboarding');
    if (customer) {
      customer.phone = phone;
      customer.phoneNorm = phoneNorm;
      customer.email = email;
      customer.preferredVerificationMethod = verifyMethod;
      customer.updatedAt = new Date().toISOString();
      const synced = store.syncedCustomers[customer.customerCode];
      if (synced) {
        synced.phone = phone;
        synced.email = email;
      }
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashActivationOtp(tokenHash, otp, cfg.signingSecret);
    const otpExp = Date.now() + 5 * 60_000;
    record.pendingPhone = phone;
    record.pendingEmail = email;
    record.pendingVerifyMethod = verifyMethod;
    record.otpHash = otpHash;
    record.otpExpiresAt = otpExp;
    record.failedAttempts = 0;

    const otpChallengeToken = createSignedToken(
      {
        typ: 'activation_otp_challenge',
        th: tokenHash,
        otpHash,
        ph: phone,
        em: email,
        vm: verifyMethod,
        exp: otpExp,
      },
      cfg.signingSecret
    );

    let deliveryMode: 'smtp' | 'sms' | 'sandbox_direct' = 'sandbox_direct';
    if (verifyMethod === 'email_otp') {
      try {
        const sent = await sendPortalEmail(
          `Your Ultra Aluminium Verification Code (${record.customerCode})`,
          email,
          `Your 6-digit two-step verification code is: ${otp}\n\nThis code expires in 5 minutes.`
        );
        if (sent) deliveryMode = 'smtp';
      } catch {
        deliveryMode = 'sandbox_direct';
      }
    } else {
      try {
        const sent = await sendPortalSms(
          phone,
          `Ultra Aluminium 2-step verification code: ${otp}. Valid for 5 minutes.`
        );
        if (sent) deliveryMode = 'sms';
      } catch {
        deliveryMode = 'sandbox_direct';
      }
    }

    pushSecurityLog({
      eventType: 'otp_sent',
      actorType: 'customer',
      actorId: record.customerAccountId,
      actorLabel: `${record.customerCode} (onboarding)`,
      ip: getClientIp(req),
      summary: `Sent onboarding 2-step verification OTP via ${verifyMethod === 'sms_otp' ? 'Contact number' : 'Email'}`,
    });
    saveStore();

    res.json({
      sent: true,
      channel: verifyMethod,
      deliveryMode,
      otpChallengeToken,
      maskedDestination: verifyMethod === 'email_otp' ? maskEmail(email) : maskPhone(phone),
      expiresInSeconds: 300,
      ...(deliveryMode === 'sandbox_direct' ? { verificationCodePreview: otp } : {}),
    });
  });

  // One-Time Link Step 3: Verify 6-digit 2-step OTP and unlock the Password Setup Modal
  app.post('/api/portal/auth/activate/verify-otp', rateLimitPortal(20), (req: Request, res: Response) => {
    const rawToken = String(req.body?.token || '').trim();
    const tempPasswordProofToken = String(req.body?.tempPasswordProofToken || '').trim();
    const otpChallengeToken = String(req.body?.otpChallengeToken || '').trim();
    const otp = String(req.body?.otp || '').replace(/\s+/g, '');

    if (!rawToken || rawToken.length < 16 || !/^\d{6}$/.test(otp)) {
      res.status(400).json({ error: 'Enter the 6-digit code.' });
      return;
    }

    const resolved = resolveInviteRecord(rawToken);
    if (!resolved.ok) {
      res.status(resolved.status).json({ error: resolved.error });
      return;
    }
    const { tokenHash, record } = resolved;

    const tempProof = verifySignedToken<{ typ: string; th: string; exp: number }>(
      tempPasswordProofToken,
      cfg.signingSecret
    );
    if (!tempProof || tempProof.typ !== 'activation_temp_pwd' || tempProof.th !== tokenHash) {
      res.status(401).json({ error: 'Please verify your temporary password first.' });
      return;
    }

    const challenge = otpChallengeToken
      ? verifySignedToken<{
          typ: string;
          th: string;
          otpHash: string;
          ph: string;
          em: string;
          vm: 'email_otp' | 'sms_otp';
          exp: number;
        }>(otpChallengeToken, cfg.signingSecret)
      : null;

    const activeOtpHash =
      record.otpHash ||
      (challenge && challenge.typ === 'activation_otp_challenge' && challenge.th === tokenHash
        ? challenge.otpHash
        : '');

    if (!activeOtpHash) {
      res.status(400).json({ error: 'Request a verification code first.' });
      return;
    }
    if (record.otpExpiresAt && Date.now() > record.otpExpiresAt) {
      res.status(400).json({ error: 'The code has expired. Send a new code.' });
      return;
    }

    const expectedOtpHash = hashActivationOtp(tokenHash, otp, cfg.signingSecret);
    if (!verifyHexEqual(activeOtpHash, expectedOtpHash)) {
      record.failedAttempts += 1;
      pushSecurityLog({
        eventType: 'activation_otp_failed',
        actorType: 'anonymous',
        actorId: record.customerCode,
        actorLabel: `${record.customerCode} (activation)`,
        ip: getClientIp(req),
        summary: `Invalid onboarding OTP attempt (${record.failedAttempts}/${record.maxAttempts})`,
      });
      saveStore();
      res.status(400).json({
        error: `The code is wrong. Check it and try again. (${Math.max(0, record.maxAttempts - record.failedAttempts)} attempt(s) remaining.)`,
      });
      return;
    }

    const pendingPhone = record.pendingPhone || challenge?.ph || '';
    const pendingEmail = record.pendingEmail || challenge?.em || '';
    const pendingMethod: 'email_otp' | 'sms_otp' =
      record.pendingVerifyMethod || challenge?.vm || 'sms_otp';

    if (pendingPhone) record.pendingPhone = pendingPhone;
    if (pendingEmail) record.pendingEmail = pendingEmail;
    record.pendingVerifyMethod = pendingMethod;

    const customer = store.customers[record.customerAccountId] || findPortalCustomerByCode(record.customerCode);
    const master = store.syncedCustomers[record.customerCode];
    if (!customer && !master) {
      res.status(404).json({ error: MSG_CUSTOMER_NOT_REGISTERED });
      return;
    }

    if (customer) {
      if (pendingPhone) {
        customer.phone = pendingPhone;
        customer.phoneNorm = normalizePhoneDigits(pendingPhone);
      }
      if (pendingEmail) {
        customer.email = pendingEmail;
      }
      customer.onboardingStatus = 'verified';
      customer.preferredVerificationMethod = pendingMethod;
      if (pendingMethod === 'email_otp') {
        customer.emailVerified = true;
        customer.emailAuthorized = true;
      } else {
        customer.phoneVerified = true;
        customer.phoneAuthorized = true;
      }
      customer.updatedAt = new Date().toISOString();
    }
    saveStore();

    const activationProofToken = createSignedToken(
      {
        typ: 'activation_proof',
        th: tokenHash,
        customerAccountId: record.customerAccountId,
        customerCode: record.customerCode,
        ph: pendingPhone || customer?.phone || master?.phone || '',
        em: pendingEmail || customer?.email || master?.email || '',
        vm: pendingMethod,
        exp: Date.now() + 15 * 60_000,
      },
      cfg.signingSecret
    );

    res.json({
      verified: true,
      activationProofToken,
      profile: {
        customerCode: record.customerCode,
        customerName: customer?.customerName || master?.dealerName || '',
        companyName: customer?.companyName || master?.businessName || master?.dealerName || '',
        email: pendingEmail || customer?.email || master?.email || '',
        phone: pendingPhone || customer?.phone || master?.phone || '',
        shippingAddress: customer?.shippingAddress || master?.address || '',
        taxId: customer?.taxId || master?.taxId || '',
        region: customer?.region || master?.region || '',
        preferredVerificationMethod: pendingMethod,
      },
    });
  });

  // One-Time Link Step 4: Simple password setup modal (>= 6 chars), activate & consume link immediately
  app.post('/api/portal/auth/activate/set-password', rateLimitPortal(15), (req: Request, res: Response) => {
    const proofToken = String(req.body?.activationProofToken || '').trim();
    const rawInviteToken = String(req.body?.token || '').trim();
    const password = String(req.body?.password || '');

    if (!proofToken) {
      res.status(400).json({ error: 'Verification session missing. Please verify your 2-step code again.' });
      return;
    }
    const proof = verifySignedToken<{
      typ: string;
      th: string;
      customerAccountId: string;
      customerCode: string;
      ph?: string;
      em?: string;
      vm?: 'email_otp' | 'sms_otp';
      exp: number;
    }>(proofToken, cfg.signingSecret);

    if (!proof || proof.typ !== 'activation_proof' || !proof.th) {
      res.status(401).json({ error: 'Verification session expired. Please open your one-time link again.' });
      return;
    }

    if (rawInviteToken && !store.activationTokens[proof.th]) {
      resolveInviteRecord(rawInviteToken);
    }

    const record = store.activationTokens[proof.th];
    if (record && (record.usedAt || record.invalidatedAt || Date.now() > record.expiresAt)) {
      res.status(410).json({ error: 'This one-time link has expired or has already been used.' });
      return;
    }
    if (!record && !proof.customerCode) {
      res.status(410).json({ error: 'This one-time link has expired or has already been used.' });
      return;
    }

    if (password.length < 6 || password.length > 128) {
      res.status(400).json({ error: 'Use at least 6 characters.' });
      return;
    }

    const custAccountId = record?.customerAccountId || proof.customerAccountId;
    const custCode = record?.customerCode || proof.customerCode;
    const customer =
      store.customers[custAccountId] ||
      findPortalCustomerByCode(custCode) ||
      ensurePortalCustomerAccountForActivation(custCode, 'customer_onboarding');
    if (!customer) {
      res.status(404).json({ error: MSG_CUSTOMER_NOT_REGISTERED });
      return;
    }

    const nowIso = new Date().toISOString();
    const finalPhone = record?.pendingPhone || proof.ph || customer.phone;
    const finalEmail = record?.pendingEmail || proof.em || customer.email;
    if (finalPhone) {
      customer.phone = finalPhone;
      customer.phoneNorm = normalizePhoneDigits(finalPhone);
    }
    if (finalEmail) {
      customer.email = finalEmail;
    }
    const method: 'email_otp' | 'sms_otp' =
      record?.pendingVerifyMethod || proof.vm || customer.preferredVerificationMethod || 'sms_otp';
    customer.preferredVerificationMethod = method;
    customer.passwordHash = hashPassword(password);
    customer.passwordEncrypted = encryptSecretValue(password, cfg.signingSecret, 'customer-pwd');
    customer.tempPasswordReplaced = true;
    customer.passwordUpdatedAt = nowIso;
    customer.activatedAt = nowIso;
    customer.onboardingStatus = 'active';
    customer.emailVerified = true;
    customer.emailAuthorized = true;
    customer.phoneVerified = true;
    customer.phoneAuthorized = true;
    customer.customerLoginStatus = 'active';
    customer.accountStatus = 'active';
    customer.masterMatchStatus = 'matched_authorized_contact';
    customer.failedLoginAttempts = 0;
    customer.lockedUntil = 0;
    customer.sessionVersion = (customer.sessionVersion || 1) + 1;
    customer.lastLoginAt = nowIso;
    customer.updatedAt = nowIso;

    const synced = store.syncedCustomers[customer.customerCode];
    if (synced) {
      synced.dealerName = customer.customerName;
      synced.businessName = customer.companyName;
      synced.email = customer.email;
      synced.phone = customer.phone;
      synced.address = customer.shippingAddress;
      synced.emailAuthorized = true;
      synced.phoneAuthorized = true;
      synced.customerLoginStatus = 'active';
    }

    if (record) {
      record.usedAt = nowIso;
      delete record.activeLinkEncrypted;
    }
    for (const t of Object.values(store.activationTokens)) {
      if (t.tokenHash !== proof.th && t.customerCode === custCode && !t.usedAt && !t.invalidatedAt) {
        t.invalidatedAt = nowIso;
        t.invalidatedReason = 'account_activated';
        delete t.activeLinkEncrypted;
      }
    }

    const sid = crypto.randomBytes(16).toString('hex');
    const exp = Date.now() + 8 * 60 * 60_000;
    store.sessionActivity[sid] = Date.now();
    const sessionToken = createSignedToken(
      {
        typ: 'customer_session',
        sessionType: 'customer',
        sid,
        customerAccountId: customer.customerAccountId,
        sv: customer.sessionVersion,
        exp,
      },
      cfg.signingSecret
    );

    pushSecurityLog({
      eventType: 'account_activated',
      actorType: 'customer',
      actorId: customer.customerAccountId,
      actorLabel: `${customer.customerCode} (${customer.email})`,
      ip: getClientIp(req),
      summary: `Customer completed onboarding, verified 2-step via ${method === 'sms_otp' ? 'Contact number' : 'Email'}, and set password`,
    });
    saveStore();

    res.json({
      sessionToken,
      sessionType: 'customer' as const,
      expiresAt: exp,
      idleTimeoutMinutes: store.settings.idleTimeoutMinutes || 30,
      customer: toPublicCustomer(customer, getActivationMeta(customer)),
      kpis: computeCustomerKpis(customer.customerAccountId),
    });
  });

  // Backward-compatible complete endpoint (accepts simple passwords >= 6 chars)
  app.post('/api/portal/auth/activate/complete', rateLimitPortal(15), (req: Request, res: Response) => {
    const proofToken = String(req.body?.activationProofToken || '').trim();
    const password = String(req.body?.password || '');
    const confirmPassword = req.body?.confirmPassword !== undefined ? String(req.body.confirmPassword) : password;
    const preferredMethod: 'email_otp' | 'sms_otp' =
      req.body?.preferredVerificationMethod === 'sms_otp' ? 'sms_otp' : 'email_otp';

    if (!proofToken) {
      res.status(400).json({ error: 'Activation verification session missing. Please re-verify your OTP.' });
      return;
    }
    const proof = verifySignedToken<{
      typ: string;
      th: string;
      customerAccountId: string;
      customerCode: string;
      exp: number;
    }>(proofToken, cfg.signingSecret);

    if (!proof || proof.typ !== 'activation_proof' || !proof.th) {
      res.status(401).json({ error: 'Activation session expired. Please open your activation link and verify OTP again.' });
      return;
    }

    const record = store.activationTokens[proof.th];
    if (!record || record.usedAt || record.invalidatedAt || Date.now() > record.expiresAt) {
      res.status(410).json({ error: 'This activation link has expired or has already been used.' });
      return;
    }

    if (password.length < 6 || password.length > 128) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }
    if (password !== confirmPassword) {
      res.status(400).json({ error: 'Password and confirm password do not match.' });
      return;
    }

    const customerName = sanitizeText(req.body?.customerName, 120);
    const companyName = sanitizeText(req.body?.companyName, 120);
    const email = normalizeEmail(req.body?.email);
    const phone = normalizePhone(req.body?.phone);
    const phoneNorm = normalizePhoneDigits(phone);
    const shippingAddress = sanitizeText(req.body?.shippingAddress, 250);

    if (customerName.length < 2) {
      res.status(400).json({ error: 'Please enter your contact person name (minimum 2 characters).' });
      return;
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    if (phoneNorm.length < 7) {
      res.status(400).json({ error: 'Please enter a valid mobile / contact number.' });
      return;
    }

    const emailConflict = Object.values(store.customers).find(
      (c) => c.customerCode !== record.customerCode && normalizeEmail(c.email) === email
    );
    if (emailConflict) {
      res.status(409).json({ error: 'This email address is already linked to another customer account.' });
      return;
    }
    const phoneConflict = Object.values(store.customers).find(
      (c) => c.customerCode !== record.customerCode && c.phoneNorm && c.phoneNorm === phoneNorm
    );
    if (phoneConflict) {
      res.status(409).json({ error: 'This contact number is already linked to another customer account.' });
      return;
    }

    const customer =
      store.customers[record.customerAccountId] ||
      ensurePortalCustomerAccountForActivation(record.customerCode, 'customer_activation');
    if (!customer) {
      res.status(404).json({ error: MSG_CUSTOMER_NOT_REGISTERED });
      return;
    }

    const nowIso = new Date().toISOString();
    customer.customerName = customerName;
    if (companyName.length >= 2) customer.companyName = companyName;
    customer.email = email;
    customer.phone = phone;
    customer.phoneNorm = phoneNorm;
    if (shippingAddress) customer.shippingAddress = shippingAddress;
    customer.preferredVerificationMethod = preferredMethod;
    customer.passwordHash = hashPassword(password);
    customer.passwordEncrypted = encryptSecretValue(password, cfg.signingSecret, 'customer-pwd');
    customer.passwordUpdatedAt = nowIso;
    customer.activatedAt = nowIso;
    customer.onboardingStatus = 'active';
    customer.emailVerified = true;
    customer.emailAuthorized = true;
    customer.phoneVerified = true;
    customer.phoneAuthorized = true;
    customer.customerLoginStatus = 'active';
    customer.accountStatus = 'active';
    customer.masterMatchStatus = 'matched_authorized_contact';
    customer.failedLoginAttempts = 0;
    customer.lockedUntil = 0;
    customer.sessionVersion = (customer.sessionVersion || 1) + 1;
    customer.lastLoginAt = nowIso;
    customer.updatedAt = nowIso;

    const synced = store.syncedCustomers[customer.customerCode];
    if (synced) {
      synced.dealerName = customer.customerName;
      synced.businessName = customer.companyName;
      synced.email = customer.email;
      synced.phone = customer.phone;
      synced.address = customer.shippingAddress;
      synced.emailAuthorized = true;
      synced.phoneAuthorized = true;
      synced.customerLoginStatus = 'active';
    }

    record.usedAt = nowIso;
    delete record.activeLinkEncrypted;
    for (const t of Object.values(store.activationTokens)) {
      if (t.tokenHash !== record.tokenHash && t.customerCode === record.customerCode && !t.usedAt && !t.invalidatedAt) {
        t.invalidatedAt = nowIso;
        t.invalidatedReason = 'account_activated';
        delete t.activeLinkEncrypted;
      }
    }

    const sid = crypto.randomBytes(16).toString('hex');
    const exp = Date.now() + 8 * 60 * 60_000;
    store.sessionActivity[sid] = Date.now();
    const sessionToken = createSignedToken(
      {
        typ: 'customer_session',
        sessionType: 'customer',
        sid,
        customerAccountId: customer.customerAccountId,
        sv: customer.sessionVersion,
        exp,
      },
      cfg.signingSecret
    );

    pushSecurityLog({
      eventType: 'account_activated',
      actorType: 'customer',
      actorId: customer.customerAccountId,
      actorLabel: `${customer.customerCode} (${customer.email})`,
      ip: getClientIp(req),
      summary: `Customer activated account, set password, confirmed details, and chose ${preferredMethod === 'sms_otp' ? 'Mobile OTP' : 'Email OTP'}`,
    });
    saveStore();

    res.json({
      sessionToken,
      sessionType: 'customer' as const,
      expiresAt: exp,
      idleTimeoutMinutes: store.settings.idleTimeoutMinutes || 30,
      customer: toPublicCustomer(customer, getActivationMeta(customer)),
      kpis: computeCustomerKpis(customer.customerAccountId),
    });
  });

  // Step 2: Validate customer + authorized email OR mobile number, then send single-use OTP
  app.post('/api/portal/auth/otp-login/send', rateLimitPortal(15), async (req: Request, res: Response) => {
    if (!store.settings.portalEnabled) {
      res.status(503).json({ error: 'Customer Portal is temporarily unavailable for maintenance.' });
      return;
    }

    const customerCode = normalizeCode(req.body?.customerCode);
    const requestedChannel: 'email_otp' | 'sms_otp' | null =
      req.body?.channel === 'sms_otp' ? 'sms_otp' : req.body?.channel === 'email_otp' ? 'email_otp' : null;
    const email = normalizeEmail(req.body?.email);
    const phone = normalizePhone(req.body?.phone);
    const phoneDigits = normalizePhoneDigits(phone);

    if (!customerCode || customerCode.length < 2) {
      res.status(404).json({ error: MSG_CUSTOMER_NOT_REGISTERED });
      return;
    }

    const master = store.syncedCustomers[customerCode];
    let account = findPortalCustomerByCode(customerCode);

    if ((!master && !account) || (master && !master.isActive)) {
      pushSecurityLog({
        eventType: 'login_failed',
        actorType: 'anonymous',
        actorId: customerCode,
        actorLabel: `${customerCode} (${email || phone || 'no-contact'})`,
        ip: getClientIp(req),
        summary: 'OTP login rejected: customer not registered or inactive in Customer Master',
      });
      saveStore();
      res.status(404).json({ error: MSG_CUSTOMER_NOT_REGISTERED });
      return;
    }

    const channel: 'email_otp' | 'sms_otp' =
      requestedChannel || account?.preferredVerificationMethod || 'email_otp';

    if (channel === 'email_otp') {
      const expectedEmail = normalizeEmail(account?.email || master?.email);
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !expectedEmail || email !== expectedEmail) {
        pushSecurityLog({
          eventType: 'login_failed',
          actorType: 'anonymous',
          actorId: customerCode,
          actorLabel: `${customerCode} (${email || 'invalid-email'})`,
          ip: getClientIp(req),
          summary: `OTP login rejected: entered email did not match registered email for ${customerCode}`,
        });
        saveStore();
        res.status(401).json({ error: MSG_EMAIL_MISMATCH });
        return;
      }
    } else {
      const expectedDigits = normalizePhoneDigits(account?.phone || master?.phone);
      if (phoneDigits.length < 7 || !expectedDigits || phoneDigits !== expectedDigits) {
        pushSecurityLog({
          eventType: 'login_failed',
          actorType: 'anonymous',
          actorId: customerCode,
          actorLabel: `${customerCode} (${phone || 'invalid-phone'})`,
          ip: getClientIp(req),
          summary: `OTP login rejected: entered mobile number did not match registered number for ${customerCode}`,
        });
        saveStore();
        res.status(401).json({
          error: 'The mobile number does not match our registered customer information. Please contact Ultra Aluminium for assistance.',
        });
        return;
      }
    }

    const masterBlocksLogin =
      master &&
      ((master.customerLoginStatus !== undefined && master.customerLoginStatus !== 'active') ||
        (channel === 'email_otp' && master.emailAuthorized === false) ||
        (channel === 'sms_otp' && master.phoneAuthorized === false));
    const accountBlocksLogin =
      account &&
      (account.accountStatus !== 'active' ||
        account.customerLoginStatus === 'inactive' ||
        (channel === 'email_otp' && account.emailAuthorized === false) ||
        (channel === 'sms_otp' && account.phoneAuthorized === false));

    if (masterBlocksLogin || accountBlocksLogin || (!account && !master?.customerLoginStatus)) {
      pushSecurityLog({
        eventType: 'login_failed',
        actorType: 'customer',
        actorId: account?.customerAccountId || customerCode,
        actorLabel: `${customerCode} (${channel === 'email_otp' ? email : phone})`,
        ip: getClientIp(req),
        summary: `OTP login blocked: customer login access inactive for ${customerCode}`,
      });
      saveStore();
      res.status(403).json({
        error: 'Your customer login access is currently inactive. Please contact Ultra Aluminium for assistance.',
      });
      return;
    }

    if (!account && master) {
      account = upsertPortalCustomerFromMaster(master, 'otp_login_sync');
    }
    if (!account || account.accountStatus !== 'active') {
      res.status(403).json({
        error: 'Your customer login access is currently inactive. Please contact Ultra Aluminium for assistance.',
      });
      return;
    }

    const identifierKey = channel === 'email_otp' ? email : phoneDigits;
    const rateKey = `login_otp:${customerCode}:${channel}:${identifierKey}`;
    const now = Date.now();
    const bucket = otpCooldowns.get(rateKey);
    if (bucket) {
      if (now - bucket.lastSentAt < 60_000) {
        const waitSec = Math.ceil((60_000 - (now - bucket.lastSentAt)) / 1000);
        res.status(429).json({ error: `Please wait ${waitSec}s before requesting another OTP.` });
        return;
      }
      if (now < bucket.hourResetAt && bucket.hourlyCount >= 5) {
        res.status(429).json({ error: 'Maximum OTP resend limit reached (5 per hour). Please try again later.' });
        return;
      }
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const expiryMins = Math.min(30, Math.max(3, store.settings.otpExpiryMinutes || 10));
    const challengeId = crypto.randomBytes(12).toString('hex');
    const codeHash = crypto
      .createHmac('sha256', cfg.signingSecret)
      .update(`${challengeId}:portal_login_otp:${customerCode}:${channel}:${identifierKey}:${code}`)
      .digest('hex');

    const challengeToken = createSignedToken(
      {
        typ: 'portal_login_otp',
        cid: challengeId,
        customerCode,
        channel,
        identifierKey,
        codeHash,
        exp: now + expiryMins * 60_000,
      },
      cfg.signingSecret
    );

    const nextHourly = bucket && now < bucket.hourResetAt ? bucket.hourlyCount + 1 : 1;
    otpCooldowns.set(rateKey, {
      lastSentAt: now,
      hourlyCount: nextHourly,
      hourResetAt: bucket && now < bucket.hourResetAt ? bucket.hourResetAt : now + 60 * 60_000,
    });

    let deliveryMode: 'smtp' | 'sms' | 'sandbox_direct' = 'sandbox_direct';
    if (channel === 'email_otp') {
      const delivered = await sendPortalEmail(
        `UConnect Customer Portal — Login OTP (${code})`,
        email,
        `Your Ultra Aluminium Customer Portal one-time login code is ${code}. It expires in ${expiryMins} minutes. Do not share this code.`,
        `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;">
          <h2 style="margin:0 0 8px;color:#0f172a;">Ultra Aluminium Customer Portal</h2>
          <p style="color:#475569;font-size:14px;">Use the 6-digit One-Time Password (OTP) below to sign in to <strong>${account.companyName} (${account.customerCode})</strong>:</p>
          <div style="margin:20px 0;padding:16px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;text-align:center;font-family:monospace;font-size:28px;font-weight:700;letter-spacing:6px;color:#0f172a;">${code}</div>
          <p style="color:#64748b;font-size:12px;">Valid for ${expiryMins} minutes and single use only. Do not share this code with anyone.</p>
        </div>`
      );
      if (delivered) deliveryMode = 'smtp';
    } else {
      const delivered = await sendPortalSms(
        account.phone || phone,
        `Ultra Aluminium Portal OTP: ${code}. Valid for ${expiryMins} min. Do not share.`
      );
      if (delivered) deliveryMode = 'sms';
    }

    pushSecurityLog({
      eventType: 'otp_sent',
      actorType: 'customer',
      actorId: account.customerAccountId,
      actorLabel: `${customerCode} (${channel === 'email_otp' ? email : maskPhone(phone)})`,
      ip: getClientIp(req),
      summary: `Sent single-use ${channel === 'sms_otp' ? 'Mobile SMS' : 'Email'} login OTP for ${account.companyName} (${deliveryMode})`,
    });
    saveStore();

    res.json({
      sent: true,
      channel,
      deliveryMode,
      challengeToken,
      expiresInSeconds: expiryMins * 60,
      resendCooldownSeconds: 60,
      remainingHourlyResends: Math.max(0, 5 - nextHourly),
      ...(deliveryMode === 'sandbox_direct' ? { verificationCodePreview: code } : {}),
    });
  });

  // Step 3: Verify single-use Email/SMS OTP and issue fresh in-memory Bearer session token
  app.post('/api/portal/auth/otp-login/verify', rateLimitPortal(25), (req: Request, res: Response) => {
    if (!store.settings.portalEnabled) {
      res.status(503).json({ error: 'Customer Portal is temporarily unavailable for maintenance.' });
      return;
    }

    const customerCode = normalizeCode(req.body?.customerCode);
    const channel: 'email_otp' | 'sms_otp' = req.body?.channel === 'sms_otp' ? 'sms_otp' : 'email_otp';
    const email = normalizeEmail(req.body?.email);
    const phoneDigits = normalizePhoneDigits(req.body?.phone);
    const challengeToken = String(req.body?.challengeToken || '');
    const code = String(req.body?.code || '').replace(/\s+/g, '');

    if (!challengeToken || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'Please enter the 6-digit verification OTP.' });
      return;
    }

    const payload = verifySignedToken<{
      typ: string;
      cid: string;
      customerCode: string;
      channel?: 'email_otp' | 'sms_otp';
      email?: string;
      identifierKey?: string;
      codeHash: string;
      exp: number;
    }>(challengeToken, cfg.signingSecret);

    if (!payload || payload.typ !== 'portal_login_otp' || !payload.cid) {
      res.status(401).json({ error: 'Verification OTP expired or invalid. Please request a new code.' });
      return;
    }
    if (store.usedOtpChallenges[payload.cid]) {
      res.status(401).json({ error: 'This OTP has already been used. Please request a new OTP to sign in.' });
      return;
    }

    const expectedChannel = payload.channel || 'email_otp';
    const submittedKey = expectedChannel === 'sms_otp' ? phoneDigits : email;
    const expectedKey = payload.identifierKey || payload.email || '';
    if (payload.customerCode !== customerCode || expectedChannel !== channel || expectedKey !== submittedKey) {
      res.status(401).json({
        error: expectedChannel === 'sms_otp'
          ? 'The mobile number does not match our registered customer information.'
          : MSG_EMAIL_MISMATCH,
      });
      return;
    }

    const fails = otpAttempts.get(payload.cid) || 0;
    const maxAttempts = Math.max(3, store.settings.maxLoginAttempts || 5);
    if (fails >= maxAttempts) {
      res.status(429).json({ error: 'Too many invalid attempts for this OTP. Please request a new verification code.' });
      return;
    }

    const expectedHash = crypto
      .createHmac('sha256', cfg.signingSecret)
      .update(`${payload.cid}:portal_login_otp:${payload.customerCode}:${expectedChannel}:${expectedKey}:${code}`)
      .digest('hex');

    if (!verifyHexEqual(payload.codeHash, expectedHash)) {
      otpAttempts.set(payload.cid, fails + 1);
      pushSecurityLog({
        eventType: 'otp_failed',
        actorType: 'customer',
        actorId: customerCode,
        actorLabel: `${customerCode} (${expectedChannel === 'sms_otp' ? maskPhone(submittedKey) : submittedKey})`,
        ip: getClientIp(req),
        summary: `Invalid login OTP attempt (${fails + 1}/${maxAttempts})`,
      });
      saveStore();
      res.status(400).json({ error: 'Incorrect OTP code. Please check and try again.' });
      return;
    }

    const master = store.syncedCustomers[customerCode];
    const customer = findPortalCustomerByCode(customerCode);
    if (!customer || (master && !master.isActive)) {
      res.status(404).json({ error: MSG_CUSTOMER_NOT_REGISTERED });
      return;
    }
    if (expectedChannel === 'email_otp' && normalizeEmail(customer.email) !== email) {
      res.status(401).json({ error: MSG_EMAIL_MISMATCH });
      return;
    }
    if (expectedChannel === 'sms_otp' && normalizePhoneDigits(customer.phone) !== phoneDigits) {
      res.status(401).json({ error: 'The mobile number does not match our registered customer information.' });
      return;
    }
    if (
      customer.accountStatus !== 'active' ||
      customer.customerLoginStatus === 'inactive' ||
      (expectedChannel === 'email_otp' && customer.emailAuthorized === false) ||
      (expectedChannel === 'sms_otp' && customer.phoneAuthorized === false) ||
      (master && master.customerLoginStatus === 'inactive')
    ) {
      res.status(403).json({
        error: 'Your customer login access is currently inactive. Please contact Ultra Aluminium for assistance.',
      });
      return;
    }

    otpAttempts.delete(payload.cid);
    store.usedOtpChallenges[payload.cid] = payload.exp || Date.now() + 15 * 60_000;

    const now = Date.now();
    customer.failedLoginAttempts = 0;
    customer.lockedUntil = 0;
    if (expectedChannel === 'email_otp') customer.emailVerified = true;
    else customer.phoneVerified = true;
    customer.lastLoginAt = new Date().toISOString();

    const sid = crypto.randomBytes(16).toString('hex');
    const exp = now + 8 * 60 * 60_000;
    store.sessionActivity[sid] = now;

    const sessionToken = createSignedToken(
      {
        typ: 'customer_session',
        sessionType: 'customer',
        sid,
        customerAccountId: customer.customerAccountId,
        sv: customer.sessionVersion,
        exp,
      },
      cfg.signingSecret
    );

    pushSecurityLog({
      eventType: 'otp_verified',
      actorType: 'customer',
      actorId: customer.customerAccountId,
      actorLabel: `${customer.customerCode} (${customer.email})`,
      ip: getClientIp(req),
      summary: `Verified single-use ${expectedChannel === 'sms_otp' ? 'Mobile SMS' : 'Email'} login OTP`,
    });
    pushSecurityLog({
      eventType: 'login_success',
      actorType: 'customer',
      actorId: customer.customerAccountId,
      actorLabel: `${customer.customerCode} (${customer.email})`,
      ip: getClientIp(req),
      summary: `Customer signed in via ${expectedChannel === 'sms_otp' ? 'Mobile OTP' : 'Email OTP'} (${customer.companyName})`,
    });
    saveStore();

    res.json({
      sessionToken,
      sessionType: 'customer' as const,
      expiresAt: exp,
      idleTimeoutMinutes: store.settings.idleTimeoutMinutes || 30,
      customer: toPublicCustomer(customer, getActivationMeta(customer)),
      kpis: computeCustomerKpis(customer.customerAccountId),
    });
  });

  // Password login (available only after customer sets password via staff-issued activation link)
  app.post('/api/portal/auth/password-login', rateLimitPortal(20), (req: Request, res: Response) => {
    if (!store.settings.portalEnabled) {
      res.status(503).json({ error: 'Customer Portal is temporarily unavailable for maintenance.' });
      return;
    }

    const customerCode = normalizeCode(req.body?.customerCode);
    const identifier = String(req.body?.identifier || '').trim();
    const password = String(req.body?.password || '');

    if (!customerCode || !identifier || !password) {
      res.status(400).json({ error: 'Enter your registered email/mobile and password.' });
      return;
    }

    const customer = findPortalCustomerByCode(customerCode);
    const master = store.syncedCustomers[customerCode];
    if (!customer || (master && !master.isActive)) {
      res.status(404).json({ error: MSG_CUSTOMER_NOT_REGISTERED });
      return;
    }

    const idMatches = identifier.includes('@')
      ? normalizeEmail(identifier) === normalizeEmail(customer.email)
      : normalizePhoneDigits(identifier).length >= 7 &&
        normalizePhoneDigits(identifier) === normalizePhoneDigits(customer.phone);

    if (!idMatches) {
      res.status(401).json({ error: 'The email or mobile number does not match this customer account.' });
      return;
    }

    if (customer.accountStatus !== 'active' || customer.customerLoginStatus === 'inactive') {
      res.status(403).json({
        error: 'Your customer login access is currently inactive. Please contact Ultra Aluminium for assistance.',
      });
      return;
    }

    if (!customer.passwordHash || !customer.passwordHash.startsWith('scrypt$')) {
      res.status(400).json({
        error: 'No password has been set up for this account yet. Sign in using OTP or ask Ultra Aluminium staff for an activation link.',
      });
      return;
    }

    const now = Date.now();
    if (customer.lockedUntil && now < customer.lockedUntil) {
      const waitMin = Math.ceil((customer.lockedUntil - now) / 60_000);
      res.status(429).json({
        error: `Account temporarily locked due to too many failed attempts. Try again in ${waitMin} minute(s) or sign in with OTP.`,
      });
      return;
    }

    if (!verifyPassword(password, customer.passwordHash)) {
      customer.failedLoginAttempts = (customer.failedLoginAttempts || 0) + 1;
      const maxAttempts = Math.max(3, store.settings.maxLoginAttempts || 5);
      if (customer.failedLoginAttempts >= maxAttempts) {
        customer.lockedUntil = now + 15 * 60_000;
        pushSecurityLog({
          eventType: 'login_locked',
          actorType: 'customer',
          actorId: customer.customerAccountId,
          actorLabel: `${customer.customerCode} (${customer.email})`,
          ip: getClientIp(req),
          summary: `Account locked for 15m after ${customer.failedLoginAttempts} failed password attempts`,
        });
      } else {
        pushSecurityLog({
          eventType: 'login_failed',
          actorType: 'customer',
          actorId: customer.customerAccountId,
          actorLabel: `${customer.customerCode} (${customer.email})`,
          ip: getClientIp(req),
          summary: `Invalid password attempt (${customer.failedLoginAttempts}/${maxAttempts})`,
        });
      }
      saveStore();
      res.status(401).json({ error: 'Incorrect password. Please try again or sign in with OTP.' });
      return;
    }

    customer.failedLoginAttempts = 0;
    customer.lockedUntil = 0;
    customer.lastLoginAt = new Date().toISOString();

    const sid = crypto.randomBytes(16).toString('hex');
    const exp = now + 8 * 60 * 60_000;
    store.sessionActivity[sid] = now;

    const sessionToken = createSignedToken(
      {
        typ: 'customer_session',
        sessionType: 'customer',
        sid,
        customerAccountId: customer.customerAccountId,
        sv: customer.sessionVersion,
        exp,
      },
      cfg.signingSecret
    );

    pushSecurityLog({
      eventType: 'login_success',
      actorType: 'customer',
      actorId: customer.customerAccountId,
      actorLabel: `${customer.customerCode} (${customer.email})`,
      ip: getClientIp(req),
      summary: `Customer signed in via password (${customer.companyName})`,
    });
    saveStore();

    res.json({
      sessionToken,
      sessionType: 'customer' as const,
      expiresAt: exp,
      idleTimeoutMinutes: store.settings.idleTimeoutMinutes || 30,
      customer: toPublicCustomer(customer, getActivationMeta(customer)),
      kpis: computeCustomerKpis(customer.customerAccountId),
    });
  });

  // Disabled legacy self-registration routes (strictly blocked at API level)
  const blockLegacyAuth = (_req: Request, res: Response) => {
    res.status(403).json({ error: MSG_SELF_REG_DISABLED });
  };
  app.post('/api/portal/auth/check-code', blockLegacyAuth);
  app.post('/api/portal/auth/otp/send', blockLegacyAuth);
  app.post('/api/portal/auth/otp/verify', blockLegacyAuth);
  app.post('/api/portal/auth/register', blockLegacyAuth);
  app.post('/api/portal/auth/login', blockLegacyAuth);
  app.post('/api/portal/auth/password/reset', blockLegacyAuth);

  // Customer Logout (revokes session token server-side)
  app.post('/api/portal/auth/logout', (req: Request, res: Response) => {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim();
    if (token) {
      const payload = verifySignedToken<{
        sid?: string;
        customerAccountId?: string;
        customerCode?: string;
        sessionType?: string;
        testActorUid?: string;
        testActorEmail?: string;
        exp?: number;
      }>(token, cfg.signingSecret);
      if (payload?.sid) {
        store.revokedSessions[payload.sid] = payload.exp || Date.now() + 8 * 60 * 60_000;
        delete store.sessionActivity[payload.sid];
        if (payload.sessionType === 'super_user_test') {
          pushSecurityLog({
            eventType: 'super_user_test_exited',
            actorType: 'internal',
            actorId: payload.testActorUid || 'super_user',
            actorLabel: payload.testActorEmail || cfg.salesAdminEmail,
            ip: getClientIp(req),
            summary: `Exited Super User Test Mode for customer ${payload.customerCode || payload.customerAccountId || ''}`,
          });
        } else if (payload.customerAccountId && store.customers[payload.customerAccountId]) {
          const c = store.customers[payload.customerAccountId];
          pushSecurityLog({
            eventType: 'logout',
            actorType: 'customer',
            actorId: c.customerAccountId,
            actorLabel: `${c.customerCode} (${c.email})`,
            ip: getClientIp(req),
            summary: 'Customer signed out',
          });
        }
        saveStore();
      }
    }
    res.json({ ok: true });
  });

  // =========================================================================
  // AUTHENTICATED CUSTOMER ENDPOINTS (strictly scoped to session.customerAccountId)
  // =========================================================================

  app.get('/api/portal/auth/me', (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const unreadNotifications = store.notifications.filter(
      (n) => n.audience === 'customer' && n.customerAccountId === auth.customer.customerAccountId && !n.isRead
    ).length;

    res.json({
      customer: toPublicCustomer(auth.customer, getActivationMeta(auth.customer)),
      kpis: computeCustomerKpis(auth.customer.customerAccountId),
      unreadNotifications,
      idleTimeoutMinutes: store.settings.idleTimeoutMinutes || 30,
      sessionType: auth.sessionType,
      ...(auth.testActor ? { testActor: auth.testActor } : {}),
    });
  });

  // Customers cannot self-modify authorized profile/contact info outside activation link flow
  app.patch('/api/portal/me/contact', (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    pushSecurityLog({
      eventType: 'unauthorized_access_blocked',
      actorType: auth.sessionType === 'super_user_test' ? 'internal' : 'customer',
      actorId: auth.testActor?.uid || auth.customer.customerAccountId,
      actorLabel: auth.testActor?.email || `${auth.customer.customerCode} (${auth.customer.email})`,
      ip: getClientIp(req),
      summary: 'Blocked direct contact edit outside verified activation link flow',
    });
    saveStore();
    res.status(403).json({
      error:
        'To update your email, contact number, or business details, please use a verified activation link from Ultra Aluminium staff or contact your Sales Executive.',
    });
  });

  // Profile Settings: Request OTP to change preferred authentication method (Email OTP <-> Mobile OTP)
  app.post('/api/portal/me/auth-method/send-otp', rateLimitPortal(15), async (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const preferredMethod: 'email_otp' | 'sms_otp' =
      req.body?.preferredMethod === 'sms_otp' ? 'sms_otp' : 'email_otp';
    const customer = auth.customer;

    if (preferredMethod === 'email_otp' && !customer.email) {
      res.status(400).json({ error: 'No email address is registered on this account.' });
      return;
    }
    if (preferredMethod === 'sms_otp' && normalizePhoneDigits(customer.phone).length < 7) {
      res.status(400).json({ error: 'No valid mobile number is registered on this account.' });
      return;
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const challengeId = crypto.randomBytes(12).toString('hex');
    const expiryMins = 10;
    const codeHash = crypto
      .createHmac('sha256', cfg.signingSecret)
      .update(`${challengeId}:auth_method:${customer.customerAccountId}:${preferredMethod}:${code}`)
      .digest('hex');

    const challengeToken = createSignedToken(
      {
        typ: 'auth_method_otp',
        cid: challengeId,
        customerAccountId: customer.customerAccountId,
        preferredMethod,
        codeHash,
        exp: Date.now() + expiryMins * 60_000,
      },
      cfg.signingSecret
    );

    if (auth.sessionType === 'super_user_test') {
      res.json({
        sent: true,
        preferredMethod,
        deliveryMode: 'sandbox_direct',
        simulatedInTestMode: true,
        challengeToken,
        expiresInSeconds: expiryMins * 60,
        verificationCodePreview: code,
      });
      return;
    }

    let deliveryMode: 'smtp' | 'sms' | 'sandbox_direct' = 'sandbox_direct';
    if (preferredMethod === 'email_otp') {
      const ok = await sendPortalEmail(
        `UConnect — Confirm Email OTP Preference (${code})`,
        customer.email,
        `Your verification code to switch your Customer Portal login preference to Email OTP is ${code}. Expires in ${expiryMins} minutes.`
      );
      if (ok) deliveryMode = 'smtp';
    } else {
      const ok = await sendPortalSms(
        customer.phone,
        `Ultra Aluminium Portal: Code ${code} to switch login preference to Mobile OTP. Expires in ${expiryMins} min.`
      );
      if (ok) deliveryMode = 'sms';
    }

    pushSecurityLog({
      eventType: 'auth_method_change_otp_sent',
      actorType: 'customer',
      actorId: customer.customerAccountId,
      actorLabel: `${customer.customerCode} (${customer.email})`,
      ip: getClientIp(req),
      summary: `Sent OTP to verify switching preferred login method to ${preferredMethod === 'sms_otp' ? 'Mobile OTP' : 'Email OTP'}`,
    });
    saveStore();

    res.json({
      sent: true,
      preferredMethod,
      deliveryMode,
      challengeToken,
      expiresInSeconds: expiryMins * 60,
      ...(deliveryMode === 'sandbox_direct' ? { verificationCodePreview: code } : {}),
    });
  });

  // Profile Settings: Confirm OTP and save preferred authentication method
  app.post('/api/portal/me/auth-method/confirm', rateLimitPortal(20), (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const preferredMethod: 'email_otp' | 'sms_otp' =
      req.body?.preferredMethod === 'sms_otp' ? 'sms_otp' : 'email_otp';
    const challengeToken = String(req.body?.challengeToken || '');
    const code = String(req.body?.code || '').replace(/\s+/g, '');

    if (!challengeToken || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'Please enter the 6-digit verification code.' });
      return;
    }

    const payload = verifySignedToken<{
      typ: string;
      cid: string;
      customerAccountId: string;
      preferredMethod: 'email_otp' | 'sms_otp';
      codeHash: string;
      exp: number;
    }>(challengeToken, cfg.signingSecret);

    if (
      !payload ||
      payload.typ !== 'auth_method_otp' ||
      payload.customerAccountId !== auth.customer.customerAccountId ||
      payload.preferredMethod !== preferredMethod
    ) {
      res.status(401).json({ error: 'Verification code expired or invalid. Please request a new code.' });
      return;
    }
    if (store.usedOtpChallenges[payload.cid]) {
      res.status(401).json({ error: 'This verification code has already been used.' });
      return;
    }

    const expectedHash = crypto
      .createHmac('sha256', cfg.signingSecret)
      .update(`${payload.cid}:auth_method:${auth.customer.customerAccountId}:${preferredMethod}:${code}`)
      .digest('hex');

    if (!verifyHexEqual(payload.codeHash, expectedHash)) {
      res.status(400).json({ error: 'Incorrect verification code. Please check and try again.' });
      return;
    }

    store.usedOtpChallenges[payload.cid] = payload.exp || Date.now() + 15 * 60_000;

    if (auth.sessionType === 'super_user_test') {
      saveStore();
      res.json({
        ok: true,
        simulatedInTestMode: true,
        preferredVerificationMethod: preferredMethod,
        customer: {
          ...toPublicCustomer(auth.customer, getActivationMeta(auth.customer)),
          preferredVerificationMethod: preferredMethod,
        },
      });
      return;
    }

    const prevMethod = auth.customer.preferredVerificationMethod || 'email_otp';
    auth.customer.preferredVerificationMethod = preferredMethod;
    if (preferredMethod === 'email_otp') auth.customer.emailVerified = true;
    else auth.customer.phoneVerified = true;
    auth.customer.updatedAt = new Date().toISOString();

    pushSecurityLog({
      eventType: 'auth_method_changed',
      actorType: 'customer',
      actorId: auth.customer.customerAccountId,
      actorLabel: `${auth.customer.customerCode} (${auth.customer.email})`,
      ip: getClientIp(req),
      summary: `Changed preferred login method (${prevMethod} → ${preferredMethod})`,
    });
    saveStore();

    res.json({
      ok: true,
      preferredVerificationMethod: preferredMethod,
      customer: toPublicCustomer(auth.customer, getActivationMeta(auth.customer)),
    });
  });

  // Customer Portal Account Tab: Submit verification source change request (only Super User can change)
  app.post('/api/portal/me/verification-change-request', rateLimitPortal(10), (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }

    const nowIso = new Date().toISOString();
    if (auth.sessionType === 'super_user_test') {
      res.json({
        ok: true,
        simulatedInTestMode: true,
        changeRequested: true,
        changeRequestedAt: nowIso,
        customer: {
          ...toPublicCustomer(auth.customer, getActivationMeta(auth.customer)),
          changeRequested: true,
          changeRequestedAt: nowIso,
        },
      });
      return;
    }

    const customer = auth.customer;
    if (!customer.changeRequested) {
      customer.changeRequested = true;
      customer.changeRequestedAt = nowIso;
      customer.updatedAt = nowIso;

      pushNotification({
        audience: 'internal',
        customerAccountId: customer.customerAccountId,
        region: customer.region,
        targetRole: 'super_admin',
        type: 'verification_change_request',
        title: `Verification Change Request — ${customer.companyName || customer.customerName}`,
        message: `${customer.companyName || customer.customerName} (${customer.customerCode}) requested a change to their two-step verification source details. Only Super User can update this.`,
        relatedRef: customer.customerAccountId,
      });

      pushSecurityLog({
        eventType: 'verification_change_requested',
        actorType: 'customer',
        actorId: customer.customerAccountId,
        actorLabel: `${customer.customerCode} (${customer.email || customer.phone || 'no-contact'})`,
        ip: getClientIp(req),
        summary: `Customer requested to change two-step verification source details`,
      });
      saveStore();
    }

    res.json({
      ok: true,
      changeRequested: Boolean(customer.changeRequested),
      changeRequestedAt: customer.changeRequestedAt,
      customer: toPublicCustomer(customer, getActivationMeta(customer)),
    });
  });

  // Search PR or NB items (supports all=true full catalog for staff-parity spreadsheet entry + conversion aliases + stock)
  app.get('/api/portal/items', (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const series = req.query.series === 'NB' ? 'NB' : req.query.series === 'PR' ? 'PR' : null;
    const q = String(req.query.q || '').trim().toLowerCase();
    const loadAll = req.query.all === 'true' || req.query.all === '1';
    const maxItems = loadAll ? 5000 : 60;

    const items = Object.values(store.syncedItems)
      .filter((it) => it.isActive && (!series || it.itemSeries === series))
      .filter((it) => {
        if (!q) return true;
        return (
          it.itemCode.toLowerCase().includes(q) ||
          it.itemName.toLowerCase().includes(q) ||
          it.description.toLowerCase().includes(q) ||
          it.alumexCode.toLowerCase().includes(q) ||
          it.swisstekCode.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => a.itemCode.localeCompare(b.itemCode))
      .slice(0, maxItems);

    if (q && series) {
      const qCode = normalizeCode(q);
      for (const conv of Object.values(store.syncedConversions)) {
        if (!conv.isActive) continue;
        if (conv.otherItemCode.toLowerCase().includes(q) || conv.otherItemCode === qCode) {
          const target = store.syncedItems[normalizeCode(conv.ultraItemCode)];
          if (target && target.isActive && target.itemSeries === series && !items.some((x) => x.itemCode === target.itemCode)) {
            items.unshift(target);
          }
        }
      }
    }

    const enriched = items.slice(0, maxItems).map((it) => {
      const st = store.syncedStock[normalizeCode(it.itemCode)] || store.syncedStock[it.itemCode];
      return {
        ...it,
        availableStock: st ? Number(st.availableStock) : undefined,
        stockDate: st?.stockDate || undefined,
      };
    });

    const conversions = loadAll
      ? Object.values(store.syncedConversions)
          .filter((cv) => cv.isActive && (!series || !cv.itemSeries || cv.itemSeries === series))
          .map((cv) => ({
            otherItemCode: cv.otherItemCode,
            ultraItemCode: cv.ultraItemCode,
            itemSeries: cv.itemSeries,
          }))
      : undefined;

    res.json({
      items: enriched,
      ...(conversions ? { conversions } : {}),
      totalSynced: Object.keys(store.syncedItems).length,
    });
  });

  // Customer Orders (real customer sessions NEVER see test orders; test mode sees customer orders + flagged test orders)
  app.get('/api/portal/orders', (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const spoofedId = typeof req.query.customerAccountId === 'string' ? req.query.customerAccountId.trim() : '';
    if (spoofedId && spoofedId !== auth.customer.customerAccountId) {
      pushSecurityLog({
        eventType: 'unauthorized_access_blocked',
        actorType: auth.sessionType === 'super_user_test' ? 'internal' : 'customer',
        actorId: auth.testActor?.uid || auth.customer.customerAccountId,
        actorLabel: auth.testActor?.email || `${auth.customer.customerCode} (${auth.customer.email})`,
        ip: getClientIp(req),
        summary: `Blocked attempt to query another customer ID (${spoofedId})`,
      });
      saveStore();
      res.status(403).json({ error: 'Access denied. You can only view orders belonging to your own customer account.' });
      return;
    }

    const realOrders = Object.values(store.orders).filter(
      (o) => o.customerAccountId === auth.customer.customerAccountId
    );
    const orders =
      auth.sessionType === 'super_user_test'
        ? [
            ...Object.values(store.testOrders).filter(
              (o) => o.customerAccountId === auth.customer.customerAccountId
            ),
            ...realOrders,
          ].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        : realOrders.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    res.json({
      orders,
      kpis: computeCustomerKpis(auth.customer.customerAccountId),
      testOrderCount:
        auth.sessionType === 'super_user_test'
          ? Object.values(store.testOrders).filter(
              (o) => o.customerAccountId === auth.customer.customerAccountId
            ).length
          : 0,
    });
  });

  app.get('/api/portal/orders/:orderRef', (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const ref = String(req.params.orderRef || '').trim().toUpperCase();
    const order =
      store.orders[ref] || (auth.sessionType === 'super_user_test' ? store.testOrders[ref] : undefined);
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (order.customerAccountId !== auth.customer.customerAccountId) {
      pushSecurityLog({
        eventType: 'unauthorized_access_blocked',
        actorType: auth.sessionType === 'super_user_test' ? 'internal' : 'customer',
        actorId: auth.testActor?.uid || auth.customer.customerAccountId,
        actorLabel: auth.testActor?.email || `${auth.customer.customerCode} (${auth.customer.email})`,
        ip: getClientIp(req),
        summary: `Blocked attempt to access order ${order.orderRef} owned by another customer`,
      });
      saveStore();
      res.status(403).json({ error: 'Access denied. You are not authorized to view this order.' });
      return;
    }
    res.json({ order });
  });

  // Delete a test order from within active Super User Test Mode session (strictly blocked for real customers/orders)
  app.delete('/api/portal/orders/:orderRef', (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (auth.sessionType !== 'super_user_test' || !auth.testActor) {
      res.status(403).json({ error: 'Only Super Users in Test Mode can delete test orders.' });
      return;
    }
    const ref = String(req.params.orderRef || '').trim().toUpperCase();
    const testOrder = store.testOrders[ref];
    if (!testOrder || testOrder.customerAccountId !== auth.customer.customerAccountId) {
      res.status(404).json({ error: 'Test order not found.' });
      return;
    }
    delete store.testOrders[ref];
    pushSecurityLog({
      eventType: 'super_user_test_order_deleted',
      actorType: 'internal',
      actorId: auth.testActor.uid,
      actorLabel: auth.testActor.email,
      ip: getClientIp(req),
      summary: `Deleted Super User Test Order ${ref} for customer ${testOrder.customerCode}`,
    });
    saveStore();
    res.json({ ok: true, deletedOrderRef: ref });
  });

  // Customer Order Submission (Test Mode writes strictly to isolated store.testOrders — ZERO production side effects!)
  app.post('/api/portal/orders', rateLimitPortal(20), async (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const series: OrderSeries | null = req.body?.series === 'PR' ? 'PR' : req.body?.series === 'NB' ? 'NB' : null;
    if (!series) {
      res.status(400).json({ error: 'Order category must be PR (Premium) or NB (Non-Brand).' });
      return;
    }
    const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : [];
    if (rawLines.length === 0 || rawLines.length > 200) {
      res.status(400).json({ error: 'Add between 1 and 200 item lines to submit an order.' });
      return;
    }
    const remarks = sanitizeText(req.body?.remarks, 500);

    const validatedLines: StoredOrderLine[] = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      const rl = rawLines[i] || {};
      const qty = Number(rl.quantity);
      if (!Number.isFinite(qty) || qty <= 0 || qty > 100000) {
        res.status(400).json({ error: `Line ${i + 1}: Quantity must be a positive number.` });
        return;
      }
      const codeInput = String(rl.itemCode || '');
      const resolved = resolveItemFromSyncedMaster(codeInput, series);
      if (!resolved) {
        res.status(400).json({
          error: `Line ${i + 1}: Item "${codeInput}" is not an active ${series}-series item in Item Master.`,
        });
        return;
      }
      const item = resolved.item;
      const totalWeight = Number((qty * (item.unitWeight || 0)).toFixed(3));
      validatedLines.push({
        lineNumber: i + 1,
        itemCode: item.itemCode,
        itemName: item.itemName || item.description,
        sourceCode: resolved.sourceCode,
        alumexCode: item.alumexCode || undefined,
        swisstekCode: item.swisstekCode || undefined,
        series,
        orderedQuantity: Number(qty.toFixed(2)),
        approvedQuantity: 0,
        unitWeight: Number((item.unitWeight || 0).toFixed(4)),
        totalWeight,
      });
    }

    const totalOrderedQuantity = Number(
      validatedLines.reduce((sum, l) => sum + l.orderedQuantity, 0).toFixed(2)
    );
    const totalWeight = Number(validatedLines.reduce((sum, l) => sum + l.totalWeight, 0).toFixed(3));
    const isTestMode = auth.sessionType === 'super_user_test' && Boolean(auth.testActor);
    const orderRef = isTestMode ? nextTestOrderRef(series) : nextOrderRef(series);
    const nowIso = new Date().toISOString();
    const customer = auth.customer;

    const order: StoredCustomerOrder = {
      orderRef,
      customerAccountId: customer.customerAccountId,
      customerCode: customer.customerCode,
      customerName: customer.customerName,
      companyName: customer.companyName,
      customerEmail: customer.email,
      customerPhone: customer.phone,
      region: customer.region,
      assignedSalesExecUid: customer.assignedSalesExecUid,
      assignedSalesExecName: customer.assignedSalesExecName,
      assignedSalesExecEmail: customer.assignedSalesExecEmail,
      assignedAsmName: customer.assignedAsmName,
      series,
      lines: validatedLines,
      totalOrderedQuantity,
      totalApprovedQuantity: 0,
      totalWeight,
      remarks,
      currentStatus: 'submitted',
      statusRemarks: isTestMode
        ? 'SUPER USER TEST ORDER — Isolated from real sales orders, reports, warehouse, and stock.'
        : 'Customer submitted order — awaiting Sales Executive verification and review.',
      statusHistory: [
        {
          id: `SH-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
          status: 'submitted',
          label: STAGE_LABELS.submitted,
          remarks: isTestMode
            ? `Created in Super User Test Mode by ${auth.testActor?.displayName || auth.testActor?.email}. ${remarks || ''}`.trim()
            : remarks || 'Order submitted via Customer Portal.',
          updatedByName: isTestMode ? (auth.testActor?.displayName || 'Super User') : customer.customerName,
          updatedByRole: isTestMode ? 'Super User (Test Mode)' : 'Customer',
          timestamp: nowIso,
        },
      ],
      ...(isTestMode && auth.testActor
        ? {
            isSuperUserTest: true,
            orderTag: 'SUPER USER TEST ORDER' as const,
            testBadge: 'SUPER USER TEST' as const,
            testActorUid: auth.testActor.uid,
            testActorEmail: auth.testActor.email,
            testActorName: auth.testActor.displayName,
          }
        : {}),
      ...(typeof req.body?.orderDate === 'string' && req.body.orderDate.trim()
        ? { orderDate: sanitizeText(req.body.orderDate, 20) }
        : {}),
      ...(typeof req.body?.deliveryDate === 'string' && req.body.deliveryDate.trim()
        ? { deliveryDate: sanitizeText(req.body.deliveryDate, 20) }
        : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    if (isTestMode && auth.testActor) {
      store.testOrders[orderRef] = order;
      pushSecurityLog({
        eventType: 'super_user_test_order_created',
        actorType: 'internal',
        actorId: auth.testActor.uid,
        actorLabel: auth.testActor.email,
        ip: getClientIp(req),
        summary: `Created isolated SUPER USER TEST ORDER ${orderRef} for ${customer.customerCode} (${series}, ${validatedLines.length} lines, qty ${totalOrderedQuantity})`,
      });
      saveStore();
      res.status(201).json({ order });
      return;
    }

    store.orders[orderRef] = order;

    pushNotification({
      audience: 'customer',
      customerAccountId: customer.customerAccountId,
      type: 'order_submitted',
      title: `Order Submitted: ${orderRef}`,
      message: `Your ${series} order (${validatedLines.length} item${validatedLines.length === 1 ? '' : 's'}, Qty ${totalOrderedQuantity}) has been submitted and is pending Sales Executive review.`,
      relatedRef: orderRef,
    });

    pushNotification({
      audience: 'internal',
      region: customer.region,
      targetRole: 'operator',
      targetSalesExecEmail: customer.assignedSalesExecEmail || undefined,
      type: 'review_required',
      title: `New Customer Order: ${orderRef} (${series})`,
      message: `${customer.companyName} [${customer.customerCode} · ${customer.region}] submitted ${validatedLines.length} line item(s) requiring review.`,
      relatedRef: orderRef,
    });

    pushSecurityLog({
      eventType: 'order_submitted',
      actorType: 'customer',
      actorId: customer.customerAccountId,
      actorLabel: `${customer.customerCode} (${customer.email})`,
      ip: getClientIp(req),
      summary: `Submitted customer order ${orderRef} (${series}, ${validatedLines.length} lines, qty ${totalOrderedQuantity})`,
    });

    saveStore();

    void sendPortalEmail(
      `[Customer Order Submitted] ${orderRef} — ${customer.companyName}`,
      customer.email,
      `Your order ${orderRef} (${series}) has been submitted and is awaiting review.\nItems: ${validatedLines.length}\nTotal Quantity: ${totalOrderedQuantity}\nRemarks: ${remarks || 'None'}`
    );
    if (customer.assignedSalesExecEmail) {
      void sendPortalEmail(
        `[Action Required] New Customer Order ${orderRef} — ${customer.companyName}`,
        customer.assignedSalesExecEmail,
        `Customer ${customer.companyName} (${customer.customerCode}, ${customer.region}) submitted ${series} order ${orderRef}. Please review in the Customer Portal tab.`
      );
    }

    res.status(201).json({ order });
  });

  app.get('/api/portal/notifications', (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const list = store.notifications
      .filter((n) => n.audience === 'customer' && n.customerAccountId === auth.customer.customerAccountId)
      .slice(0, 100);
    res.json({ notifications: list });
  });

  app.post('/api/portal/notifications/:id/read', (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const notif = store.notifications.find(
      (n) => n.id === req.params.id && n.audience === 'customer' && n.customerAccountId === auth.customer.customerAccountId
    );
    if (!notif) {
      res.status(404).json({ error: 'Notification not found.' });
      return;
    }
    notif.isRead = true;
    saveStore();
    res.json({ ok: true });
  });

  app.post('/api/portal/notifications/read-all', (req: Request, res: Response) => {
    const auth = requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    for (const n of store.notifications) {
      if (n.audience === 'customer' && n.customerAccountId === auth.customer.customerAccountId) {
        n.isRead = true;
      }
    }
    saveStore();
    res.json({ ok: true });
  });

  // =========================================================================
  // INTERNAL STAFF RBAC ENDPOINTS (verified via AWS Staff Session Token + Database)
  // =========================================================================

  // Sync Customer Master, Item Master, and Conversions into portal validation cache
  app.post('/api/portal/sync-masters', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (auth.user.role === 'viewer') {
      res.status(403).json({ error: 'Insufficient permissions to sync masters.' });
      return;
    }

    const customersIn = Array.isArray(req.body?.customers) ? req.body.customers : null;
    const itemsIn = Array.isArray(req.body?.items) ? req.body.items : null;
    const convIn = Array.isArray(req.body?.conversions) ? req.body.conversions : null;

    if (customersIn && customersIn.length > 0) {
      const mode = req.body?.mode === 'replace' ? 'replace' : 'merge';
      const next: Record<string, SyncedCustomerMaster> =
        mode === 'replace' ? {} : { ...store.syncedCustomers };
      for (const c of customersIn) {
        const id = normalizeCode(c.dealerId || c.customerCode);
        if (!id) continue;
        const syncedRec: SyncedCustomerMaster = {
          dealerId: id,
          dealerName: sanitizeText(c.dealerName || c.customerName, 120),
          businessName: sanitizeText(c.businessName || c.dealerName || c.customerName, 120),
          region: sanitizeText(c.region, 80),
          mc: sanitizeText(c.mc, 60),
          asm: sanitizeText(c.asm, 100),
          cluster: sanitizeText(c.cluster, 80),
          email: normalizeEmail(c.email),
          phone: normalizePhone(c.phone),
          address: sanitizeText(c.address, 250),
          taxId: sanitizeText(c.taxId, 40),
          assignedSalesExecUid: sanitizeText(c.assignedSalesExecUid, 128),
          assignedSalesExecName: sanitizeText(c.assignedSalesExecName, 100),
          assignedSalesExecEmail: normalizeEmail(c.assignedSalesExecEmail),
          customerLoginStatus: c.customerLoginStatus === 'active' ? 'active' : c.customerLoginStatus === 'inactive' ? 'inactive' : undefined,
          emailAuthorized: typeof c.emailAuthorized === 'boolean' ? c.emailAuthorized : undefined,
          phoneAuthorized: typeof c.phoneAuthorized === 'boolean' ? c.phoneAuthorized : undefined,
          isActive: Boolean(c.isActive),
        };
        next[id] = syncedRec;
        upsertPortalCustomerFromMaster(syncedRec, auth.user.email);
      }
      store.syncedCustomers = next;
    }

    if (itemsIn && itemsIn.length > 0) {
      const next: Record<string, SyncedItemMaster> = { ...store.syncedItems };
      for (const it of itemsIn) {
        const code = normalizeCode(it.itemCode);
        if (!code) continue;
        const rawSeries = String(it.itemSeries || '').trim().toUpperCase();
        next[code] = {
          itemCode: code,
          itemName: sanitizeText(it.itemName || it.description, 160),
          description: sanitizeText(it.description, 200),
          itemSeries: rawSeries === 'PR' || rawSeries === 'NB' ? rawSeries : '',
          alumexCode: normalizeCode(it.alumexCode),
          swisstekCode: normalizeCode(it.swisstekCode),
          unitWeight: Number(it.unitWeight || 0),
          weightUnit: sanitizeText(it.weightUnit || 'kg/bar', 20),
          isActive: Boolean(it.isActive),
        };
      }
      store.syncedItems = next;
    }

    if (convIn && convIn.length > 0) {
      const next: Record<string, SyncedConversion> = { ...store.syncedConversions };
      for (const cv of convIn) {
        const other = normalizeCode(cv.otherItemCode);
        const ultra = normalizeCode(cv.ultraItemCode);
        if (!other || !ultra) continue;
        const rawSeries = String(cv.itemSeries || '').trim().toUpperCase();
        next[other] = {
          otherItemCode: other,
          ultraItemCode: ultra,
          itemSeries: rawSeries === 'PR' || rawSeries === 'NB' ? rawSeries : '',
          isActive: Boolean(cv.isActive),
        };
      }
      store.syncedConversions = next;
    }

    const stockIn = Array.isArray(req.body?.stock) ? req.body.stock : null;
    if (stockIn && stockIn.length > 0) {
      const nextStock: Record<string, SyncedStockItem> = { ...store.syncedStock };
      for (const s of stockIn) {
        const code = normalizeCode(s.itemCode);
        if (!code) continue;
        nextStock[code] = {
          itemCode: code,
          availableStock: Number.isFinite(Number(s.availableStock)) ? Math.max(0, Number(s.availableStock)) : 0,
          stockDate: sanitizeText(s.stockDate, 32),
        };
      }
      store.syncedStock = nextStock;
    }

    store.lastMasterSyncAt = new Date().toISOString();
    saveStore();
    res.json({
      ok: true,
      syncedCustomerCount: Object.keys(store.syncedCustomers).length,
      syncedItemCount: Object.keys(store.syncedItems).length,
      syncedConversionCount: Object.keys(store.syncedConversions).length,
      syncedStockCount: Object.keys(store.syncedStock).length,
      lastMasterSyncAt: store.lastMasterSyncAt,
    });
  });

  // Role + Seven-Region scoped overview for internal staff
  app.get('/api/portal/internal/overview', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (auth.user.role === 'viewer') {
      res.status(403).json({ error: 'You do not have access to the Customer Portal console.' });
      return;
    }

    const user = auth.user;
    const isAdminOrSuper = user.isSuperAdmin || user.role === 'manager';
    const canViewOnboarding = isAdminOrSuper || user.role === 'master_user';

    const customers = Object.values(store.customers)
      .filter((c) => canInternalUserSeeRecord(user, c))
      .sort((a, b) => a.customerCode.localeCompare(b.customerCode))
      .map((c) => ({
        ...toPublicCustomer(c, getActivationMeta(c), { includeActiveInviteUrl: canViewOnboarding }),
        kpis: computeCustomerKpis(c.customerAccountId),
      }));

    // Build full customer directory for Super User Test Mode selector (includes synced customers not yet enabled)
    const testDirectoryMap = new Map<
      string,
      { customerCode: string; customerName: string; businessName: string; region: string; loginStatus: string }
    >();
    if (user.isSuperAdmin) {
      for (const c of Object.values(store.customers)) {
        testDirectoryMap.set(c.customerCode, {
          customerCode: c.customerCode,
          customerName: c.customerName,
          businessName: c.companyName || c.customerName,
          region: c.region || '',
          loginStatus: c.accountStatus === 'active' && c.customerLoginStatus !== 'inactive' ? 'active' : 'inactive',
        });
      }
      for (const m of Object.values(store.syncedCustomers)) {
        const code = normalizeCode(m.dealerId);
        if (!code || testDirectoryMap.has(code)) continue;
        testDirectoryMap.set(code, {
          customerCode: code,
          customerName: m.dealerName || code,
          businessName: m.businessName || m.dealerName || code,
          region: normalizeRegion(m.region) || m.region || '',
          loginStatus: m.customerLoginStatus === 'active' ? 'active' : 'inactive',
        });
      }
    }

    const orders = Object.values(store.orders)
      .filter((o) => canInternalUserSeeRecord(user, o))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const notifications = store.notifications
      .filter((n) => {
        if (n.audience !== 'internal') return false;
        if (user.isSuperAdmin || user.role === 'manager') return true;
        const r = normalizeRegion(n.region);
        if (r && user.authorizedRegions.length > 0 && !user.authorizedRegions.includes(r)) {
          return false;
        }
        if (n.targetSalesExecEmail && user.role === 'operator' && n.targetSalesExecEmail.toLowerCase() !== user.email.toLowerCase()) {
          return false;
        }
        return true;
      })
      .slice(0, 100);

    res.json({
      caller: {
        role: user.role,
        isSuperAdmin: user.isSuperAdmin,
        primaryRegion: user.primaryRegion,
        authorizedRegions: user.authorizedRegions,
      },
      customers,
      orders,
      testOrdersCount: user.isSuperAdmin ? Object.keys(store.testOrders).length : 0,
      testModeCustomers: user.isSuperAdmin
        ? Array.from(testDirectoryMap.values()).sort((a, b) => a.businessName.localeCompare(b.businessName))
        : [],
      notifications,
      securityLogs: isAdminOrSuper ? store.securityLogs.slice(0, 200) : [],
      settings: user.isSuperAdmin
        ? store.settings
        : {
            portalEnabled: store.settings.portalEnabled,
            ...(canViewOnboarding ? { publicPortalUrl: store.settings.publicPortalUrl || '' } : {}),
          },
      syncStatus: {
        syncedCustomers: Object.keys(store.syncedCustomers).length,
        syncedItems: Object.keys(store.syncedItems).length,
        syncedConversions: Object.keys(store.syncedConversions).length,
        lastMasterSyncAt: store.lastMasterSyncAt || null,
      },
    });
  });

  // Super User / Master User / Admin: Fetch single Customer Portal profile (onboarding link, temp pwd metadata, verification details)
  app.get('/api/portal/internal/customers/:customerAccountId/profile', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin && auth.user.role !== 'master_user' && auth.user.role !== 'manager') {
      res.status(403).json({ error: 'Only Super User, Master User, or Admin can view portal customer profiles.' });
      return;
    }
    const rawParam = String(req.params.customerAccountId || '').trim();
    const cleanCode = rawParam.replace(/^CUST-/i, '');
    let customer: StoredCustomerAccount | null =
      store.customers[rawParam] || findPortalCustomerByCode(cleanCode) || null;
    if (!customer) {
      customer = ensurePortalCustomerAccountForActivation(cleanCode, auth.user.email);
      if (customer) saveStore();
    }
    if (!customer) {
      res.status(404).json({ error: 'Customer account not found in Portal or Customer Master.' });
      return;
    }
    res.json({
      ok: true,
      customer: toPublicCustomer(customer, getActivationMeta(customer), { includeActiveInviteUrl: true }),
      kpis: computeCustomerKpis(customer.customerAccountId),
    });
  });

  // Super User / Master User / Admin: Generate single-use expiring Customer Activation Link & 6-digit OTP + Temporary Password
  app.post('/api/portal/internal/customers/:customerAccountId/activation-link', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin && auth.user.role !== 'master_user' && auth.user.role !== 'manager') {
      res.status(403).json({ error: 'Only Super User, Master User, or Admin can generate customer activation links.' });
      return;
    }
    const rawParam = String(req.params.customerAccountId || '').trim();
    let customer: StoredCustomerAccount | null = store.customers[rawParam] || findPortalCustomerByCode(rawParam.replace(/^CUST-/i, '')) || null;
    if (!customer) {
      customer = ensurePortalCustomerAccountForActivation(rawParam.replace(/^CUST-/i, ''), auth.user.email);
    }
    if (!customer) {
      res.status(404).json({ error: 'Customer account not found.' });
      return;
    }

    const expiresInHours = Math.min(72, Math.max(1, Number(req.body?.expiresInHours) || 24));
    const requestedBase = typeof req.body?.baseUrl === 'string' ? isSafeHttpBaseUrl(req.body.baseUrl) : null;
    const baseUrl = resolveEffectivePortalBaseUrl(requestedBase, req);

    const nowIso = new Date().toISOString();
    // Invalidate any previous unused activation tokens for this customer
    for (const t of Object.values(store.activationTokens)) {
      if ((t.customerAccountId === customer.customerAccountId || t.customerCode === customer.customerCode) && !t.usedAt && !t.invalidatedAt) {
        t.invalidatedAt = nowIso;
        t.invalidatedReason = 'regenerated_by_staff';
        delete t.activeLinkEncrypted;
      }
    }

    const expiresAt = Date.now() + expiresInHours * 60 * 60_000;

    // Always issue an active Tmp-XXXX temporary password for this one-time link
    const tempPasswordOut = `Tmp-${crypto.randomInt(1000, 10000)}`;
    const tempPasswordHash = hashTempPasswordToken(tempPasswordOut, cfg.signingSecret);
    customer.tempPasswordEncrypted = encryptSecretValue(tempPasswordOut, cfg.signingSecret, 'customer-temp-pwd');
    customer.tempPasswordTokenHash = tempPasswordHash;
    customer.tempPasswordReplaced = false;

    const invitePayload: SignedInviteTokenPayload = {
      typ: 'cust_invite',
      jti: crypto.randomBytes(10).toString('hex'),
      cid: customer.customerAccountId,
      cc: customer.customerCode,
      cn: sanitizeText(customer.customerName, 80),
      co: sanitizeText(customer.companyName || customer.customerName, 80),
      rg: customer.region || '',
      se: sanitizeText(customer.assignedSalesExecName || '', 60),
      em: normalizeEmail(customer.email),
      ph: normalizePhone(customer.phone),
      ad: sanitizeText(customer.shippingAddress || '', 120),
      vm: customer.preferredVerificationMethod === 'email_otp' ? 'email_otp' : 'sms_otp',
      tp: tempPasswordHash,
      iat: Date.now(),
      exp: expiresAt,
    };

    const rawToken = createSignedToken(
      invitePayload as unknown as Record<string, unknown>,
      cfg.signingSecret
    );
    const tokenHash = sha256Hex(rawToken);
    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashActivationOtp(tokenHash, otp, cfg.signingSecret);
    const activationUrl = `${baseUrl}/?invite=${encodeURIComponent(rawToken)}`;

    store.activationTokens[tokenHash] = {
      tokenHash,
      customerAccountId: customer.customerAccountId,
      customerCode: customer.customerCode,
      otpHash,
      tempPasswordHash,
      activeLinkEncrypted: encryptSecretValue(activationUrl, cfg.signingSecret, 'invite-link'),
      expiresAt,
      failedAttempts: 0,
      maxAttempts: Math.max(3, store.settings.maxLoginAttempts || 5),
      createdAt: nowIso,
      createdByUid: auth.user.uid,
      createdByEmail: auth.user.email,
    };
    if (customer.onboardingStatus !== 'active') {
      customer.onboardingStatus = 'invited';
      customer.updatedAt = nowIso;
    }

    pushSecurityLog({
      eventType: 'activation_link_generated',
      actorType: 'internal',
      actorId: auth.user.uid,
      actorLabel: auth.user.email,
      ip: getClientIp(req),
      summary: `Generated one-time onboarding link for ${customer.companyName} (${customer.customerCode}), expires in ${expiresInHours}h`,
    });
    saveStore();

    res.json({
      ok: true,
      activationUrl,
      isPreviewProxyUrl: isPreviewProxyHost(baseUrl),
      otp,
      tempPassword: tempPasswordOut,
      expiresAt: new Date(expiresAt).toISOString(),
      expiresInHours,
      customer: toPublicCustomer(customer, getActivationMeta(customer), { includeActiveInviteUrl: true }),
    });
  });

  // Super User & Master User: View temporary password inside Customer Profile
  app.get('/api/portal/internal/customers/:customerAccountId/temp-password', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin && auth.user.role !== 'master_user' && auth.user.role !== 'manager') {
      res.status(403).json({ error: 'Only Super User or Master User can view temporary passwords.' });
      return;
    }
    const rawParam = String(req.params.customerAccountId || '').trim();
    const customer = store.customers[rawParam] || findPortalCustomerByCode(rawParam.replace(/^CUST-/i, ''));
    if (!customer) {
      res.status(404).json({ error: 'Customer account not found.' });
      return;
    }
    const decryptedTemp = decryptSecretValue(customer.tempPasswordEncrypted, cfg.signingSecret, 'customer-temp-pwd');
    if (!decryptedTemp) {
      res.status(404).json({
        error: 'No temporary password has been generated yet. Create a one-time link to generate one.',
      });
      return;
    }
    const hasPerm = Boolean(customer.passwordHash && customer.passwordHash.startsWith('scrypt$'));
    const tempPwdStatus: 'active' | 'replaced' =
      customer.tempPasswordReplaced === false
        ? 'active'
        : customer.tempPasswordReplaced === true || hasPerm
          ? 'replaced'
          : 'active';
    res.json({
      ok: true,
      customerCode: customer.customerCode,
      tempPassword: decryptedTemp,
      tempPasswordStatus: tempPwdStatus,
      preferredVerificationMethod: customer.preferredVerificationMethod || 'sms_otp',
    });
  });

  // SUPER USER ONLY: Update customer verification way & source details (resolving change requests / forgotten contacts)
  app.patch('/api/portal/internal/customers/:customerAccountId/verification-source', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin) {
      pushSecurityLog({
        eventType: 'unauthorized_access_blocked',
        actorType: 'internal',
        actorId: auth.user.uid,
        actorLabel: auth.user.email,
        ip: getClientIp(req),
        summary: `Blocked non-Super User (${auth.user.role}) attempt to change verification source`,
      });
      saveStore();
      res.status(403).json({ error: 'Only the Super User can change the verification source.' });
      return;
    }

    const rawParam = String(req.params.customerAccountId || '').trim();
    const cleanCode = rawParam.replace(/^CUST-/i, '');
    let customer: StoredCustomerAccount | null =
      store.customers[rawParam] || findPortalCustomerByCode(cleanCode) || null;
    if (!customer) {
      customer = ensurePortalCustomerAccountForActivation(cleanCode, auth.user.email);
    }
    if (!customer) {
      res.status(404).json({ error: 'Customer account not found.' });
      return;
    }

    const rawMethod = String(req.body?.method || '').trim().toLowerCase();
    const method: 'email_otp' | 'sms_otp' | null =
      rawMethod === 'email_otp' || rawMethod === 'email'
        ? 'email_otp'
        : rawMethod === 'sms_otp' || rawMethod === 'phone'
          ? 'sms_otp'
          : null;
    if (!method) {
      res.status(400).json({ error: 'Select a valid verification method (Contact number or Email).' });
      return;
    }

    const phone = normalizePhone(req.body?.phone);
    const phoneDigitsOnly = phone.replace(/\D/g, '');
    if (!/^\+?\d{7,15}$/.test(phone) || phoneDigitsOnly.length < 7 || phoneDigitsOnly.length > 15) {
      res.status(400).json({ error: 'Enter a valid contact number: 7 to 15 digits, with country code.' });
      return;
    }

    const email = normalizeEmail(req.body?.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      res.status(400).json({ error: 'Enter a valid email address.' });
      return;
    }

    const nowIso = new Date().toISOString();
    const prevWay = customer.preferredVerificationMethod || 'sms_otp';
    const prevSource = prevWay === 'email_otp' ? customer.email : customer.phone;

    customer.phone = phone;
    customer.phoneNorm = normalizePhoneDigits(phone);
    customer.email = email;
    customer.preferredVerificationMethod = method;
    customer.emailVerified = true;
    customer.emailAuthorized = true;
    customer.phoneVerified = true;
    customer.phoneAuthorized = true;
    customer.verifyChangedBy = auth.user.displayName || 'Super User';
    customer.verifyChangedAt = nowIso;
    customer.changeRequested = false;
    customer.changeRequestedAt = undefined;
    customer.updatedAt = nowIso;

    const existingSynced = store.syncedCustomers[customer.customerCode];
    if (existingSynced) {
      existingSynced.phone = customer.phone;
      existingSynced.email = customer.email;
      existingSynced.emailAuthorized = true;
      existingSynced.phoneAuthorized = true;
    }

    pushNotification({
      audience: 'customer',
      customerAccountId: customer.customerAccountId,
      type: 'account_activation',
      title: 'Two-Step Verification Details Updated',
      message: `Your two-step verification source was updated by Super User to ${
        method === 'email_otp' ? `Email (${email})` : `Contact number (${phone})`
      }.`,
      relatedRef: customer.customerAccountId,
    });

    pushSecurityLog({
      eventType: 'verification_source_updated',
      actorType: 'internal',
      actorId: auth.user.uid,
      actorLabel: auth.user.email,
      ip: getClientIp(req),
      summary: `Super User updated verification source for ${customer.customerCode} (${prevWay}:${prevSource || '—'} → ${method}:${
        method === 'email_otp' ? email : phone
      })`,
    });
    saveStore();

    res.json({
      ok: true,
      customer: toPublicCustomer(customer, getActivationMeta(customer), { includeActiveInviteUrl: true }),
    });
  });

  // SUPER USER ONLY: On-demand audit-logged view of customer's password & 2-step verification method
  app.get('/api/portal/internal/customers/:customerAccountId/password', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin) {
      res.status(403).json({ error: 'Only the Super User can view customer passwords.' });
      return;
    }
    const rawParam = String(req.params.customerAccountId || '').trim();
    const customer = store.customers[rawParam] || findPortalCustomerByCode(rawParam.replace(/^CUST-/i, ''));
    if (!customer) {
      res.status(404).json({ error: 'Customer account not found.' });
      return;
    }
    const decrypted = decryptSecretValue(customer.passwordEncrypted, cfg.signingSecret, 'customer-pwd');
    if (!decrypted) {
      res.status(404).json({
        error: customer.passwordHash
          ? 'This password was set before Super User view was enabled. Send a new one-time link to reset it.'
          : 'This customer has not set a password yet.',
      });
      return;
    }
    pushSecurityLog({
      eventType: 'super_user_password_viewed',
      actorType: 'internal',
      actorId: auth.user.uid,
      actorLabel: auth.user.email,
      ip: getClientIp(req),
      summary: `Super User viewed password for ${customer.companyName} (${customer.customerCode})`,
    });
    saveStore();
    res.json({
      ok: true,
      customerCode: customer.customerCode,
      password: decrypted,
      preferredVerificationMethod: customer.preferredVerificationMethod || 'sms_otp',
      passwordUpdatedAt: customer.passwordUpdatedAt || null,
    });
  });

  // SUPER USER ONLY: Enter Customer View / Test Mode without customer credentials
  app.post('/api/portal/internal/test-mode/start', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin) {
      pushSecurityLog({
        eventType: 'unauthorized_access_blocked',
        actorType: 'internal',
        actorId: auth.user.uid,
        actorLabel: auth.user.email,
        ip: getClientIp(req),
        summary: 'Blocked non-Super User attempt to enter Customer View / Test Mode',
      });
      saveStore();
      res.status(403).json({ error: 'Only authorized Super Users can enter Customer View / Test Mode.' });
      return;
    }

    const customerCode = normalizeCode(req.body?.customerCode);
    const customer = getOrBuildTestCustomer(customerCode);
    if (!customer) {
      res.status(404).json({ error: 'Selected customer account not found in Customer Master.' });
      return;
    }

    const now = Date.now();
    const sid = `TEST-${crypto.randomBytes(14).toString('hex')}`;
    const exp = now + 4 * 60 * 60_000;
    store.sessionActivity[sid] = now;

    const sessionToken = createSignedToken(
      {
        typ: 'super_user_test_session',
        sessionType: 'super_user_test',
        sid,
        customerAccountId: customer.customerAccountId,
        customerCode: customer.customerCode,
        sv: customer.sessionVersion || 1,
        testActorUid: auth.user.uid,
        testActorEmail: auth.user.email,
        testActorName: auth.user.displayName,
        exp,
      },
      cfg.signingSecret
    );

    const prevCode = normalizeCode(req.body?.previousCustomerCode);
    pushSecurityLog({
      eventType: prevCode ? 'super_user_test_switched' : 'super_user_test_entered',
      actorType: 'internal',
      actorId: auth.user.uid,
      actorLabel: auth.user.email,
      ip: getClientIp(req),
      summary: prevCode
        ? `Switched Super User Test Mode from ${prevCode} to ${customer.companyName} (${customer.customerCode})`
        : `Entered Super User Test Mode viewing as ${customer.companyName} (${customer.customerCode})`,
    });
    saveStore();

    res.json({
      sessionToken,
      sessionType: 'super_user_test' as const,
      testActor: {
        uid: auth.user.uid,
        email: auth.user.email,
        displayName: auth.user.displayName,
      },
      expiresAt: exp,
      idleTimeoutMinutes: 60,
      customer: toPublicCustomer(customer, getActivationMeta(customer)),
      kpis: computeCustomerKpis(customer.customerAccountId),
    });
  });

  // SUPER USER ONLY: List all isolated SUPER USER TEST ORDER records
  app.get('/api/portal/internal/test-orders', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin) {
      res.status(403).json({ error: 'Only Super Users can view Super User Test Orders.' });
      return;
    }
    const orders = Object.values(store.testOrders).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json({ testOrders: orders });
  });

  // SUPER USER ONLY: Delete an isolated SUPER USER TEST ORDER
  app.delete('/api/portal/internal/test-orders/:orderRef', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin) {
      res.status(403).json({ error: 'Only Super Users can delete Super User Test Orders.' });
      return;
    }
    const ref = String(req.params.orderRef || '').trim().toUpperCase();
    const order = store.testOrders[ref];
    if (!order) {
      res.status(404).json({ error: 'Super User Test Order not found.' });
      return;
    }
    delete store.testOrders[ref];
    pushSecurityLog({
      eventType: 'super_user_test_order_deleted',
      actorType: 'internal',
      actorId: auth.user.uid,
      actorLabel: auth.user.email,
      ip: getClientIp(req),
      summary: `Deleted Super User Test Order ${ref} (${order.customerCode})`,
    });
    saveStore();
    res.json({ ok: true, deletedOrderRef: ref });
  });

  // Admin / Super User: Manage staff-controlled customer login registration, authorized contacts & assignments
  app.patch('/api/portal/internal/customers/:customerAccountId/status', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin && auth.user.role !== 'manager') {
      res.status(403).json({ error: 'Only Admin or Super User can manage customer portal login access and assignments.' });
      return;
    }
    const customer = store.customers[req.params.customerAccountId];
    if (!customer) {
      res.status(404).json({ error: 'Customer portal account not found.' });
      return;
    }

    const prevStatus = customer.accountStatus;
    const prevEmail = customer.email;

    if (req.body?.customerName !== undefined) {
      const nm = sanitizeText(req.body.customerName, 120);
      if (nm.length >= 2) customer.customerName = nm;
    }
    if (req.body?.businessName !== undefined) {
      const bn = sanitizeText(req.body.businessName, 120);
      if (bn.length >= 2) customer.companyName = bn;
    }
    if (req.body?.email !== undefined) {
      const nextEmail = normalizeEmail(req.body.email);
      if (nextEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
        res.status(400).json({ error: 'Please provide a valid authorized email address.' });
        return;
      }
      if (nextEmail) customer.email = nextEmail;
    }
    if (req.body?.phone !== undefined) {
      const nextPhone = normalizePhone(req.body.phone);
      customer.phone = nextPhone;
      customer.phoneNorm = normalizePhoneDigits(nextPhone);
    }
    if (req.body?.address !== undefined) {
      customer.shippingAddress = sanitizeText(req.body.address, 250);
    }
    if (req.body?.taxId !== undefined) {
      customer.taxId = sanitizeText(req.body.taxId, 40);
    }
    if (typeof req.body?.emailAuthorized === 'boolean') {
      customer.emailAuthorized = req.body.emailAuthorized;
      customer.emailVerified = req.body.emailAuthorized;
    }
    if (typeof req.body?.phoneAuthorized === 'boolean') {
      customer.phoneAuthorized = req.body.phoneAuthorized;
      customer.phoneVerified = req.body.phoneAuthorized;
    }

    const desiredLoginStatus =
      req.body?.customerLoginStatus === 'active' || req.body?.customerLoginStatus === 'inactive'
        ? req.body.customerLoginStatus
        : undefined;
    const desiredAccountStatus =
      req.body?.accountStatus && ['pending_approval', 'active', 'suspended'].includes(req.body.accountStatus)
        ? (req.body.accountStatus as StoredCustomerAccount['accountStatus'])
        : undefined;

    const activating = desiredAccountStatus === 'active' || desiredLoginStatus === 'active';
    if (activating) {
      if (!customer.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) {
        res.status(400).json({ error: 'A valid Authorized Email Address is required before activating customer login.' });
        return;
      }
      if (customer.phoneNorm.length < 7) {
        res.status(400).json({ error: 'A valid Contact Number is required before activating customer login.' });
        return;
      }
      if (customer.emailAuthorized === false || customer.phoneAuthorized === false) {
        res.status(400).json({ error: 'Both Authorized Email and Contact Number must be verified/authorized before activating customer login.' });
        return;
      }
    }

    if (desiredAccountStatus) {
      customer.accountStatus = desiredAccountStatus;
      customer.customerLoginStatus = desiredAccountStatus === 'active' ? 'active' : 'inactive';
    }
    if (desiredLoginStatus) {
      customer.customerLoginStatus = desiredLoginStatus;
      customer.accountStatus = desiredLoginStatus === 'active' ? 'active' : 'suspended';
    }
    if (req.body?.region !== undefined) {
      const nextReg = normalizeRegion(req.body.region) || sanitizeText(req.body.region, 80);
      if (nextReg) customer.region = nextReg;
    }
    if (req.body?.assignedSalesExecUid !== undefined) {
      customer.assignedSalesExecUid = sanitizeText(req.body.assignedSalesExecUid, 128);
    }
    if (req.body?.assignedSalesExecName !== undefined) {
      customer.assignedSalesExecName = sanitizeText(req.body.assignedSalesExecName, 100);
    }
    if (req.body?.assignedSalesExecEmail !== undefined) {
      customer.assignedSalesExecEmail = normalizeEmail(req.body.assignedSalesExecEmail);
    }
    if (req.body?.assignedAsmName !== undefined) {
      customer.assignedAsmName = sanitizeText(req.body.assignedAsmName, 100);
    }
    if (req.body?.assignedAsmEmail !== undefined) {
      customer.assignedAsmEmail = normalizeEmail(req.body.assignedAsmEmail);
    }

    // Revoke active sessions immediately if email changed or account deactivated
    if (customer.accountStatus !== 'active' || customer.email !== prevEmail) {
      customer.sessionVersion = (customer.sessionVersion || 1) + 1;
    }

    const nowIso = new Date().toISOString();
    customer.statusUpdatedBy = auth.user.email;
    customer.statusUpdatedAt = nowIso;
    customer.updatedAt = nowIso;

    // Keep syncedCustomers directory in lockstep
    const existingSynced = store.syncedCustomers[customer.customerCode];
    if (existingSynced) {
      existingSynced.dealerName = customer.customerName;
      existingSynced.businessName = customer.companyName;
      existingSynced.email = customer.email;
      existingSynced.phone = customer.phone;
      existingSynced.address = customer.shippingAddress;
      existingSynced.taxId = customer.taxId;
      existingSynced.region = customer.region;
      existingSynced.asm = customer.assignedAsmName;
      existingSynced.assignedSalesExecUid = customer.assignedSalesExecUid;
      existingSynced.assignedSalesExecName = customer.assignedSalesExecName;
      existingSynced.assignedSalesExecEmail = customer.assignedSalesExecEmail;
      existingSynced.emailAuthorized = customer.emailAuthorized;
      existingSynced.phoneAuthorized = customer.phoneAuthorized;
      existingSynced.customerLoginStatus = customer.customerLoginStatus;
    }

    if (prevStatus !== customer.accountStatus) {
      pushNotification({
        audience: 'customer',
        customerAccountId: customer.customerAccountId,
        type: 'account_activation',
        title:
          customer.accountStatus === 'active'
            ? 'Your Portal Login is Now Active'
            : customer.accountStatus === 'suspended'
              ? 'Customer Login Deactivated'
              : 'Account Pending Review',
        message:
          customer.accountStatus === 'active'
            ? `Your customer login (${customer.customerCode}) has been activated by Ultra Aluminium staff. Use your registered business name and email OTP to sign in.`
            : customer.accountStatus === 'suspended'
              ? 'Your customer portal login has been deactivated. Please contact Ultra Aluminium.'
              : 'Your account status is set to pending review.',
        relatedRef: customer.customerAccountId,
      });

      void sendPortalEmail(
        `UConnect Customer Portal — Login Status: ${customer.accountStatus === 'active' ? 'ACTIVE' : 'INACTIVE'}`,
        customer.email,
        `Your Ultra Aluminium Customer Portal account (${customer.customerCode}) login status is now: ${
          customer.accountStatus === 'active' ? 'ACTIVE (sign in with your business name and email OTP)' : 'INACTIVE'
        }.`
      );
    }

    pushSecurityLog({
      eventType: 'customer_status_changed',
      actorType: 'internal',
      actorId: auth.user.uid,
      actorLabel: auth.user.email,
      ip: getClientIp(req),
      summary: `Updated customer ${customer.customerCode} (${prevStatus} → ${customer.accountStatus}, Region: ${customer.region}, SE: ${customer.assignedSalesExecName})`,
    });
    saveStore();

    res.json({ ok: true, customer: toPublicCustomer(customer) });
  });

  // Internal User: Update Customer Order through the 13 tracking stages + Approved Qty + Linked Internal SO
  app.patch('/api/portal/internal/orders/:orderRef/status', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (auth.user.role === 'viewer') {
      res.status(403).json({ error: 'Viewers cannot update customer orders.' });
      return;
    }
    const order = store.orders[String(req.params.orderRef || '').trim().toUpperCase()];
    if (!order) {
      res.status(404).json({ error: 'Customer order not found.' });
      return;
    }
    if (!canInternalUserSeeRecord(auth.user, order)) {
      pushSecurityLog({
        eventType: 'unauthorized_access_blocked',
        actorType: 'internal',
        actorId: auth.user.uid,
        actorLabel: auth.user.email,
        ip: getClientIp(req),
        summary: `Blocked cross-region order update attempt on ${order.orderRef} (${order.region})`,
      });
      saveStore();
      res.status(403).json({ error: 'You are not authorized to update orders outside your assigned region or customer scope.' });
      return;
    }

    const nextStatus = String(req.body?.status || '') as CustomerOrderStatus;
    if (!VALID_CUSTOMER_ORDER_STATUSES.has(nextStatus)) {
      res.status(400).json({ error: 'Invalid order status stage.' });
      return;
    }
    const remarks = sanitizeText(req.body?.remarks, 500);
    const approvedLines: Array<{ lineNumber: number; approvedQuantity: number }> = Array.isArray(req.body?.approvedLines)
      ? req.body.approvedLines
      : [];

    if (approvedLines.length > 0) {
      for (const al of approvedLines) {
        const line = order.lines.find((l) => l.lineNumber === Number(al.lineNumber));
        if (line) {
          const val = Number(al.approvedQuantity);
          if (Number.isFinite(val) && val >= 0 && val <= line.orderedQuantity * 2) {
            line.approvedQuantity = Number(val.toFixed(2));
          }
        }
      }
      order.totalApprovedQuantity = Number(
        order.lines.reduce((sum, l) => sum + (l.approvedQuantity || 0), 0).toFixed(2)
      );
    }

    if (req.body?.internalOrderNumber !== undefined) {
      order.internalOrderNumber = sanitizeText(req.body.internalOrderNumber, 32);
    }
    if (req.body?.internalOrderId !== undefined) {
      order.internalOrderId = sanitizeText(req.body.internalOrderId, 128);
    }

    const prevStatus = order.currentStatus;
    const nowIso = new Date().toISOString();
    order.currentStatus = nextStatus;
    order.statusRemarks = remarks || STAGE_LABELS[nextStatus];
    order.updatedAt = nowIso;
    order.statusHistory.push({
      id: `SH-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      status: nextStatus,
      label: STAGE_LABELS[nextStatus],
      remarks: remarks || `Status updated from ${STAGE_LABELS[prevStatus]} to ${STAGE_LABELS[nextStatus]}.`,
      updatedByName: auth.user.displayName,
      updatedByRole: auth.user.role === 'super_admin' ? 'Super User' : auth.user.role === 'manager' ? 'Admin' : auth.user.role === 'asm' ? 'ASM' : 'Sales Executive',
      timestamp: nowIso,
    });

    const notifType: StoredNotification['type'] =
      nextStatus === 'pending_payment' || nextStatus === 'payment_confirmed'
        ? 'payment_update'
        : nextStatus === 'ready_for_delivery' || nextStatus === 'dispatched'
          ? 'dispatch_update'
          : 'order_status_update';

    pushNotification({
      audience: 'customer',
      customerAccountId: order.customerAccountId,
      type: notifType,
      title: `${order.orderRef}: ${STAGE_LABELS[nextStatus]}`,
      message: remarks || `Your order status has been updated to ${STAGE_LABELS[nextStatus]}.`,
      relatedRef: order.orderRef,
    });

    pushSecurityLog({
      eventType: 'order_status_changed',
      actorType: 'internal',
      actorId: auth.user.uid,
      actorLabel: auth.user.email,
      ip: getClientIp(req),
      summary: `Updated ${order.orderRef} from ${STAGE_LABELS[prevStatus]} to ${STAGE_LABELS[nextStatus]}${order.internalOrderNumber ? ` (SO: ${order.internalOrderNumber})` : ''}`,
    });

    saveStore();

    void sendPortalEmail(
      `Order Update: ${order.orderRef} — ${STAGE_LABELS[nextStatus]}`,
      order.customerEmail,
      `Your Ultra Aluminium order ${order.orderRef} is now: ${STAGE_LABELS[nextStatus]}.\nRemarks: ${order.statusRemarks}`
    );

    res.json({ ok: true, order });
  });

  app.post('/api/portal/internal/notifications/:id/read', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const notif = store.notifications.find((n) => n.id === req.params.id && n.audience === 'internal');
    if (notif) {
      notif.isRead = true;
      saveStore();
    }
    res.json({ ok: true });
  });

  app.post('/api/portal/internal/notifications/read-all', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    for (const n of store.notifications) {
      if (n.audience === 'internal') n.isRead = true;
    }
    saveStore();
    res.json({ ok: true });
  });

  app.get('/api/portal/internal/security-logs', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin && auth.user.role !== 'manager') {
      res.status(403).json({ error: 'Only Admin or Super User can view security logs.' });
      return;
    }
    res.json({ logs: store.securityLogs.slice(0, 200) });
  });

  app.patch('/api/portal/internal/settings', async (req: Request, res: Response) => {
    const auth = await requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const bodyKeys = Object.keys((req.body as Record<string, unknown>) || {});
    const isOnlyPublicUrlUpdate =
      bodyKeys.length > 0 && bodyKeys.every((k) => k === 'publicPortalUrl');
    const canEditPublicUrl =
      auth.user.isSuperAdmin || auth.user.role === 'master_user' || auth.user.role === 'manager';

    if (!auth.user.isSuperAdmin && !(isOnlyPublicUrlUpdate && canEditPublicUrl)) {
      res.status(403).json({ error: 'Only the Super User can modify system-wide portal security settings.' });
      return;
    }

    if (req.body?.publicPortalUrl !== undefined) {
      const rawUrl = String(req.body.publicPortalUrl || '').trim();
      if (!rawUrl) {
        store.settings.publicPortalUrl = '';
      } else {
        const safe = isSafeHttpBaseUrl(rawUrl);
        if (!safe) {
          res.status(400).json({ error: 'Please enter a valid https:// Published Portal URL.' });
          return;
        }
        if (isPreviewProxyHost(safe)) {
          res.status(400).json({
            error:
              'Do not save an ais-dev- or ais-pre- preview link. Publish the app first and paste the live Published Cloud Run URL (without ais-dev-/ais-pre-).',
          });
          return;
        }
        store.settings.publicPortalUrl = safe;
      }
    }

    if (auth.user.isSuperAdmin) {
      if (typeof req.body?.portalEnabled === 'boolean') {
        store.settings.portalEnabled = req.body.portalEnabled;
      }
      if (typeof req.body?.requireManualCustomerApproval === 'boolean') {
        store.settings.requireManualCustomerApproval = req.body.requireManualCustomerApproval;
      }
      if (Number.isFinite(Number(req.body?.idleTimeoutMinutes))) {
        store.settings.idleTimeoutMinutes = Math.min(120, Math.max(5, Number(req.body.idleTimeoutMinutes)));
      }
      if (Number.isFinite(Number(req.body?.maxLoginAttempts))) {
        store.settings.maxLoginAttempts = Math.min(10, Math.max(3, Number(req.body.maxLoginAttempts)));
      }
      if (Number.isFinite(Number(req.body?.otpExpiryMinutes))) {
        store.settings.otpExpiryMinutes = Math.min(30, Math.max(3, Number(req.body.otpExpiryMinutes)));
      }
    }
    store.settings.updatedBy = auth.user.email;
    store.settings.updatedAt = new Date().toISOString();

    pushSecurityLog({
      eventType: 'settings_updated',
      actorType: 'internal',
      actorId: auth.user.uid,
      actorLabel: auth.user.email,
      ip: getClientIp(req),
      summary: `Updated portal settings (enabled=${store.settings.portalEnabled}, publicUrl=${store.settings.publicPortalUrl || 'default'})`,
    });
    saveStore();
    res.json({ ok: true, settings: store.settings });
  });

  if (cfg.awsDb) {
    mountOutstandingRoutes(app, {
      baseDir: cfg.baseDir,
      awsDb: cfg.awsDb,
      requireCustomerAuth: (req) => {
        ensureStoreLoaded();
        const r = requireCustomerAuth(req);
        if (r.ok === false) return { ok: false, status: r.status, error: r.error };
        return {
          ok: true,
          customer: {
            customerAccountId: r.customer.customerAccountId,
            customerCode: r.customer.customerCode,
            customerName: r.customer.customerName,
            companyName: r.customer.companyName,
          },
          sid: r.sid,
          sessionType: r.sessionType,
        };
      },
      requireInternalAuth: async (req) => {
        ensureStoreLoaded();
        return requireInternalAuth(req);
      },
      canInternalUserSeeRecord,
      getSyncedAndMasterCustomerDirectory: async () => {
        ensureStoreLoaded();
        const byCode = new Map<string, CustomerDirectoryLookupEntry>();

        // 1. Live customer_master table from AWS DB
        if (cfg.awsDb) {
          const masterRows = await cfg.awsDb.queryCollection({ collectionPath: 'customerMaster' }).catch(() => []);
          for (const rec of masterRows) {
            const d = rec.data || {};
            const dealerId = normalizeCode(d.dealerId || d.customerCode);
            if (!dealerId) continue;
            const customerName = String(d.dealerName || d.customerName || '').trim();
            const businessName = String(d.businessName || customerName).trim();
            byCode.set(dealerId, {
              customerCode: dealerId,
              dealerId,
              customerName,
              businessName,
              matchedCustomerAccountId: `CUST-${dealerId}`,
              regionCode: normalizeRegion(d.region),
              assignedSalesExecUid: String(d.assignedSalesExecUid || '').trim(),
              assignedSalesExecEmail: String(d.assignedSalesExecEmail || '').trim(),
              assignedSalesExecName: String(d.assignedSalesExecName || '').trim(),
              assignedAsmName: String(d.asm || '').trim(),
              assignedAsmEmail: '',
            });
          }
        }

        // 2. Synced Customer Master & Portal Customer Accounts
        for (const sc of Object.values(store.syncedCustomers)) {
          const dealerId = normalizeCode(sc.dealerId);
          if (!dealerId) continue;
          const prev = byCode.get(dealerId);
          byCode.set(dealerId, {
            customerCode: dealerId,
            dealerId,
            customerName: sc.dealerName || prev?.customerName || '',
            businessName: sc.businessName || sc.dealerName || prev?.businessName || '',
            matchedCustomerAccountId: prev?.matchedCustomerAccountId || `CUST-${dealerId}`,
            regionCode: normalizeRegion(sc.region) || prev?.regionCode || '',
            assignedSalesExecUid: sc.assignedSalesExecUid || prev?.assignedSalesExecUid || '',
            assignedSalesExecEmail: sc.assignedSalesExecEmail || prev?.assignedSalesExecEmail || '',
            assignedSalesExecName: sc.assignedSalesExecName || prev?.assignedSalesExecName || '',
            assignedAsmName: sc.asm || prev?.assignedAsmName || '',
            assignedAsmEmail: prev?.assignedAsmEmail || '',
          });
        }

        for (const pc of Object.values(store.customers)) {
          const dealerId = normalizeCode(pc.customerCode);
          if (!dealerId) continue;
          const prev = byCode.get(dealerId);
          byCode.set(dealerId, {
            customerCode: dealerId,
            dealerId,
            customerName: pc.customerName || prev?.customerName || '',
            businessName: pc.companyName || pc.customerName || prev?.businessName || '',
            matchedCustomerAccountId: pc.customerAccountId,
            regionCode: normalizeRegion(pc.region) || prev?.regionCode || '',
            assignedSalesExecUid: pc.assignedSalesExecUid || prev?.assignedSalesExecUid || '',
            assignedSalesExecEmail: pc.assignedSalesExecEmail || prev?.assignedSalesExecEmail || '',
            assignedSalesExecName: pc.assignedSalesExecName || prev?.assignedSalesExecName || '',
            assignedAsmName: pc.assignedAsmName || prev?.assignedAsmName || '',
            assignedAsmEmail: pc.assignedAsmEmail || prev?.assignedAsmEmail || '',
          });
        }

        return Array.from(byCode.values()).sort((a, b) => a.dealerId.localeCompare(b.dealerId));
      },
      getClientIp,
      pushSecurityLog,
      notifyCustomersReportPublished: (customerCodes, versionNumber, periodLabel) => {
        ensureStoreLoaded();
        const codeSet = new Set(customerCodes.map((c) => normalizeCode(c)).filter(Boolean));
        let notified = false;
        for (const acc of Object.values(store.customers)) {
          if (acc.accountStatus === 'active' && codeSet.has(normalizeCode(acc.customerCode))) {
            pushNotification({
              audience: 'customer',
              customerAccountId: acc.customerAccountId,
              type: 'payment_update',
              title: `Outstanding Report v${versionNumber} Published`,
              message: `Updated outstanding statement${periodLabel ? ` (${periodLabel})` : ''} is now available under My Outstanding.`,
              relatedRef: `OUT-V${versionNumber}`,
            });
            notified = true;
          }
        }
        if (notified) saveStore();
      },
      savePortalStore: saveStore,
    });
  }
}

