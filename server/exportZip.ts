import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Express, Request, Response } from 'express';
import { verifyBearerStaffIdentity, type AwsAuthConfig } from './awsAuth.ts';
import type { AwsDatabaseService } from './awsDb.ts';

interface ZipEntry {
  name: string;
  data: Buffer;
  mtime: Date;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(d: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, d.getFullYear());
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const mins = d.getMinutes();
  const secs = Math.floor(d.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((mins & 0x3f) << 5) | (secs & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

export function buildZipBuffer(entries: ZipEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed, { level: 6 });
    const useDeflate = compressed.length < uncompressed.length;
    const payload = useDeflate ? compressed : uncompressed;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(uncompressed);
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDirBuf, eocd]);
}

const EXCLUDED_DIRS = new Set([
  'node_modules',
  'dist',
  '.amplify-hosting',
  '.git',
  '.aistudio',
  '.aws-dev-data',
  '.portal-data',
  '.vite',
  '.vite-temp',
]);

function shouldIncludeFile(relPosix: string): boolean {
  const base = path.posix.basename(relPosix);
  if (
    base === '.env' ||
    (base.startsWith('.env.') && base !== '.env.example') ||
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base.endsWith('.zip')
  ) {
    return false;
  }
  if (relPosix.startsWith('public/assets/aistudio/')) {
    return false;
  }
  return true;
}

function collectSourceEntries(baseDir: string, curDir: string, out: ZipEntry[]) {
  const items = fs.readdirSync(curDir, { withFileTypes: true });
  for (const item of items) {
    const abs = path.join(curDir, item.name);
    const relPosix = path.relative(baseDir, abs).split(path.sep).join('/');
    if (item.isDirectory()) {
      if (EXCLUDED_DIRS.has(item.name)) continue;
      collectSourceEntries(baseDir, abs, out);
      continue;
    }
    if (!item.isFile()) continue;
    if (!shouldIncludeFile(relPosix)) continue;
    const stat = fs.statSync(abs);
    out.push({
      name: `app/${relPosix}`,
      data: fs.readFileSync(abs),
      mtime: stat.mtime,
    });
  }
}

export async function createFullBackupZipBuffer(baseDir: string, awsDb: AwsDatabaseService): Promise<Buffer> {
  const now = new Date();
  const entries: ZipEntry[] = [];

  collectSourceEntries(baseDir, baseDir, entries);

  // Database SQL schema
  const schemaPath = path.resolve(baseDir, 'server', 'awsSchema.sql');
  if (fs.existsSync(schemaPath)) {
    entries.push({
      name: 'database/awsSchema.sql',
      data: fs.readFileSync(schemaPath),
      mtime: now,
    });
  }

  // Operational collections export from active AWS DB (PostgreSQL or local preview store)
  const dbSnapshot = await awsDb.exportAllCollections();
  entries.push({
    name: 'database/aws-tables-export.json',
    data: Buffer.from(
      JSON.stringify(
        {
          exportedAt: now.toISOString(),
          databaseMode: awsDb.getMode(),
          collections: dbSnapshot,
        },
        null,
        2
      ),
      'utf8'
    ),
    mtime: now,
  });

  // Customer Portal store export (RDS portal_store or .portal-data/portal-store.json)
  let portalData = await awsDb.loadPortalStoreFromDb();
  if (!portalData) {
    const localPortalDir = (process.env.PORTAL_DATA_DIR || '').trim()
      ? path.resolve((process.env.PORTAL_DATA_DIR || '').trim())
      : path.resolve(baseDir, '.portal-data');
    const portalFile = path.join(localPortalDir, 'portal-store.json');
    if (fs.existsSync(portalFile)) {
      portalData = JSON.parse(fs.readFileSync(portalFile, 'utf8')) as Record<string, unknown>;
    }
  }
  entries.push({
    name: 'database/portal-store.json',
    data: Buffer.from(JSON.stringify(portalData || {}, null, 2), 'utf8'),
    mtime: now,
  });

  const readmeText = [
    'UConnect — Full Web Application & Database Backup',
    `Exported at: ${now.toISOString()}`,
    `Active database mode at export: ${awsDb.getMode()}`,
    '',
    'Contents:',
    '1. app/                        Complete React + Express + TypeScript source code (dependencies excluded)',
    '2. database/awsSchema.sql      Amazon RDS PostgreSQL schema for all operational tables',
    '3. database/aws-tables-export.json  All operational collections (users, items, customers, orders, stock, auditLogs)',
    '4. database/portal-store.json  Customer Portal accounts, activation links, orders, synced masters, and settings',
    '',
    'Quick Start:',
    '  cd app',
    '  cp .env.example .env   # configure DATABASE_URL, APP_URL, and OTP_SIGNING_SECRET',
    '  npm install',
    '  npm run build',
    '  npm start',
    '',
    'Restore PostgreSQL Schema:',
    '  psql "$DATABASE_URL" -f ../database/awsSchema.sql',
  ].join('\n');

  entries.push({
    name: 'README-BACKUP.txt',
    data: Buffer.from(readmeText, 'utf8'),
    mtime: now,
  });

  return buildZipBuffer(entries);
}

export function mountAdminExportRoute(
  app: Express,
  authCfg: AwsAuthConfig,
  awsDb: AwsDatabaseService,
  baseDir: string
) {
  app.get('/api/admin/export-bundle.zip', async (req: Request, res: Response) => {
    const authRes = await verifyBearerStaffIdentity(req, authCfg);
    if (!authRes.ok) {
      res.status(authRes.status).json({ error: authRes.error });
      return;
    }
    if (authRes.identity.email.toLowerCase() !== authCfg.salesAdminEmail.toLowerCase()) {
      res.status(403).json({ error: 'Only the Super User can export the full code and database archive.' });
      return;
    }

    try {
      const zipBuf = await createFullBackupZipBuffer(baseDir, awsDb);
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="uconnect-code-and-db-${stamp}.zip"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(zipBuf);
    } catch (err) {
      console.error('Export backup ZIP error:', err);
      res.status(500).json({ error: 'Failed to generate application and database ZIP archive.' });
    }
  });
}
