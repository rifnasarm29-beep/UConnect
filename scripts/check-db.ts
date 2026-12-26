import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { AwsDatabaseService, isPostgresConfigured } from '../server/awsDb.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

async function main() {
  const db = new AwsDatabaseService(rootDir);
  const meta = db.getClusterMetadata();
  console.log(
    `Checking Aurora PostgreSQL cluster="${meta.clusterIdentifier}" region="${meta.awsRegion}" account="${meta.awsAccountId}"...`
  );
  if (!isPostgresConfigured()) {
    console.error(
      'ERROR: DATABASE_URL (or PGHOST/PGUSER/PGPASSWORD) is not set in the current environment.'
    );
    process.exitCode = 1;
    return;
  }

  try {
    await db.init();
    const health = await db.checkHealth(true);
    console.log(
      JSON.stringify(
        {
          status: health.status,
          connected: health.connected,
          engine: health.engine,
          clusterIdentifier: health.clusterIdentifier,
          awsRegion: health.awsRegion,
          latencyMs: health.latencyMs,
          tableCount: health.tableCount,
          schemaReady: health.schemaReady,
          sslEnabled: health.sslEnabled,
          ...(health.serverVersion ? { serverVersion: health.serverVersion } : {}),
          ...(health.error ? { error: health.error } : {}),
        },
        null,
        2
      )
    );
    if (!health.connected || !health.schemaReady) {
      process.exitCode = 1;
    }
  } catch (err) {
    console.error('Database startup check failed:', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}

void main();
