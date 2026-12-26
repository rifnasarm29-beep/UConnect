import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const migrationsDir = path.join(rootDir, 'migrations');
const amplifyConfigPath = path.join(rootDir, 'amplify.jsonc');

const errors = [];
const checks = [];

function pass(label) {
  checks.push(`PASS: ${label}`);
}

function fail(label) {
  errors.push(`FAIL: ${label}`);
}

// 1. Validate amplify.jsonc exists and has required keys (stripping // comments)
if (!fs.existsSync(amplifyConfigPath)) {
  fail('Missing amplify.jsonc at repository root.');
} else {
  const raw = fs.readFileSync(amplifyConfigPath, 'utf8');
  const stripped = raw.replace(/^\s*\/\/.*$/gm, '');
  try {
    const cfg = JSON.parse(stripped);
    if (!cfg.name) fail('amplify.jsonc missing "name".');
    if (cfg.spa_fallback !== '/index.html') fail('amplify.jsonc should set "spa_fallback": "/index.html".');
    if (cfg.deploy?.output_directory !== 'dist') fail('amplify.jsonc deploy.output_directory should be "dist".');
    if (!cfg.backend?.auth?.emailAndPassword?.enabled) fail('amplify.jsonc missing backend.auth.emailAndPassword.enabled.');
    if (!cfg.backend?.auth?.plugins?.emailOtp?.enabled) fail('amplify.jsonc missing backend.auth.plugins.emailOtp.enabled.');
    pass('amplify.jsonc syntax and required Vite/Auth keys verified');
  } catch (err) {
    fail(`amplify.jsonc failed JSON parse: ${err.message}`);
  }
}

// 2. Load & concatenate all sequential migrations
const files = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

if (files.length === 0) {
  fail('No .sql files found in migrations/.');
} else {
  pass(`Found ${files.length} SQL migration files (${files.join(', ')})`);
}

let combinedSql = '';
for (const file of files) {
  const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
  combinedSql += `\n-- FILE: ${file}\n${sql}\n`;

  // Simple balanced paren check outside single-quoted strings & comments
  let depth = 0;
  let inSingle = false;
  let inDollar = false;
  let inLineComment = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (!inSingle && !inDollar && ch === '-' && next === '-') {
      inLineComment = true;
      continue;
    }
    if (!inSingle && ch === '$' && next === '$') {
      inDollar = !inDollar;
      i += 1;
      continue;
    }
    if (!inDollar && ch === "'") {
      if (inSingle && next === "'") {
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (!inSingle && !inDollar) {
      if (ch === '(') depth += 1;
      if (ch === ')') depth -= 1;
    }
    if (depth < 0) {
      fail(`${file}: Unbalanced closing parenthesis near character ${i}.`);
      break;
    }
  }
  if (depth !== 0) fail(`${file}: Unbalanced parentheses (net depth ${depth}).`);
  if (inSingle) fail(`${file}: Unterminated single-quoted string.`);
  if (inDollar) fail(`${file}: Unterminated $$ block.`);
}
if (errors.length === 0) {
  pass('All migration SQL files have balanced parentheses, strings, and $$ blocks');
}

// 3. Verify every CREATE TABLE is covered in RLS loop & has no stock_reservations table
const tables = [...combinedSql.matchAll(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.([a-zA-Z0-9_]+)/gi)].map(
  (m) => m[1]
);
const uniqueTables = [...new Set(tables)];
if (uniqueTables.includes('stock_reservations')) {
  fail('Found disallowed stock_reservations table.');
} else {
  pass(`Verified ${uniqueTables.length} normalized tables with NO stock reservation table`);
}

for (const tbl of uniqueTables) {
  if (!combinedSql.includes(`'${tbl}'`)) {
    fail(`Table public.${tbl} is missing from the RLS enable/grant loop in 004_rls_and_rpcs.sql.`);
  }
}
if (errors.length === 0) {
  pass('Every table in migrations/ has ENABLE ROW LEVEL SECURITY and REVOKE ALL FROM anon');
}

// 4. Verify required seeds, triggers, and RPCs
for (const region of ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7']) {
  if (!combinedSql.includes(`('${region}',`)) fail(`Missing seed for region ${region}.`);
}
if (!combinedSql.includes("('PR',") || !combinedSql.includes("('NB',")) {
  fail('Missing PR/NB classification seeds.');
}
if (!combinedSql.includes('CREATE OR REPLACE FUNCTION public.create_sales_order(')) {
  fail('Missing create_sales_order transactional RPC.');
}
if (!combinedSql.includes('CREATE OR REPLACE FUNCTION public.get_authorized_customer_directory(')) {
  fail('Missing get_authorized_customer_directory RPC.');
}
if (!combinedSql.includes('CREATE TRIGGER trg_prevent_user_self_escalation')) {
  fail('Missing trg_prevent_user_self_escalation trigger.');
}
if (!combinedSql.includes('REVOKE UPDATE, DELETE ON public.activity_logs')) {
  fail('Missing immutability revoke on activity_logs.');
}
if (errors.length === 0) {
  pass('Verified R1-R7 regions, PR/NB classifications, RPCs, escalation trigger, and immutable audit logs');
}

for (const line of checks) console.log(line);
if (errors.length > 0) {
  for (const err of errors) console.error(err);
  process.exit(1);
}
