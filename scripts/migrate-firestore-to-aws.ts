import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { AwsDatabaseService, isPostgresConfigured } from '../server/awsDb.ts';

dotenv.config();

interface FirestoreRestDoc {
  name: string;
  fields?: Record<string, Record<string, unknown>>;
}

function decodeFirestoreValue(val: Record<string, unknown> | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('stringValue' in val) return String(val.stringValue);
  if ('arrayValue' in val) {
    const values = (val.arrayValue as { values?: Array<Record<string, unknown>> })?.values || [];
    return values.map((v) => decodeFirestoreValue(v));
  }
  if ('mapValue' in val) {
    const fields = (val.mapValue as { fields?: Record<string, Record<string, unknown>> })?.fields || {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return undefined;
}

function decodeDocFields(fields: Record<string, Record<string, unknown>> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!fields) return out;
  for (const [k, v] of Object.entries(fields)) {
    const decoded = decodeFirestoreValue(v);
    if (decoded !== undefined) out[k] = decoded;
  }
  return out;
}

async function listFirestoreCollection(
  projectId: string,
  databaseId: string,
  collectionPath: string,
  accessToken: string
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  const results: Array<{ id: string; data: Record<string, unknown> }> = [];
  let pageToken = '';

  do {
    const url = new URL(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(
        databaseId
      )}/documents/${collectionPath}`
    );
    url.searchParams.set('pageSize', '200');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Firestore read failed for ${collectionPath} (${res.status}): ${errText}`);
    }
    const json = (await res.json()) as {
      documents?: FirestoreRestDoc[];
      nextPageToken?: string;
    };
    for (const doc of json.documents || []) {
      const id = doc.name.split('/').pop() || '';
      if (id) {
        results.push({ id, data: decodeDocFields(doc.fields) });
      }
    }
    pageToken = json.nextPageToken || '';
  } while (pageToken);

  return results;
}

async function main() {
  if (!isPostgresConfigured()) {
    throw new Error('DATABASE_URL or PGHOST must be set to migrate data into Amazon RDS PostgreSQL.');
  }

  const rootDir = process.cwd();
  const cfgPath = path.resolve(rootDir, 'firebase-applet-config.json');
  const fbCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    projectId: string;
    firestoreDatabaseId: string;
  };

  const accessToken = (process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
  if (!accessToken) {
    throw new Error(
      'Set GOOGLE_OAUTH_ACCESS_TOKEN (e.g. from `gcloud auth print-access-token`) before running Firestore migration.'
    );
  }

  const awsDb = new AwsDatabaseService(rootDir);
  await awsDb.init();

  const collections = [
    'users',
    'itemMaster',
    'itemImportHistory',
    'itemCodeConversions',
    'itemConversionImportHistory',
    'customerMaster',
    'customerImportHistory',
    'seriesCounters',
    'orders',
    'stockBalances',
    'stockItems',
    'stockMovements',
    'stockUploadHistory',
    'auditLogs',
  ];

  for (const col of collections) {
    const docs = await listFirestoreCollection(fbCfg.projectId, fbCfg.firestoreDatabaseId, col, accessToken);
    console.log(`Migrating ${docs.length} records from ${col}...`);
    for (const d of docs) {
      await awsDb.setDoc(`${col}/${d.id}`, d.data, false);
      if (col === 'orders') {
        const lines = await listFirestoreCollection(
          fbCfg.projectId,
          fbCfg.firestoreDatabaseId,
          `orders/${d.id}/items`,
          accessToken
        );
        for (const line of lines) {
          await awsDb.setDoc(`orders/${d.id}/items/${line.id}`, line.data, false);
        }
      }
    }
  }

  const localPortalPath = path.resolve(rootDir, '.portal-data', 'portal-store.json');
  if (fs.existsSync(localPortalPath)) {
    const portalData = JSON.parse(fs.readFileSync(localPortalPath, 'utf8')) as Record<string, unknown>;
    awsDb.queueSavePortalStoreToDb(portalData);
    console.log('Migrated Customer Portal store to PostgreSQL portal_store table.');
  }

  console.log('Migration to Amazon RDS PostgreSQL completed successfully.');
}

main().catch((err) => {
  console.error('Migration error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
