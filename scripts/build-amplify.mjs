import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const distDir = path.join(rootDir, 'dist');
if (!fs.existsSync(distDir)) {
  throw new Error('dist/ not found. Run "npm run build" before running build-amplify.mjs.');
}

const outRoot = path.join(rootDir, '.amplify-hosting');
const staticDir = path.join(outRoot, 'static');
const computeDir = path.join(outRoot, 'compute', 'default');

fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(staticDir, { recursive: true });
fs.mkdirSync(path.join(computeDir, 'server'), { recursive: true });

// 1. Copy static Vite frontend build
fs.cpSync(distDir, staticDir, { recursive: true });

// 2. Compile Express server (server.ts) for Node 22 compute runtime
await esbuild.build({
  entryPoints: [path.join(rootDir, 'server.ts')],
  outfile: path.join(computeDir, 'index.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  packages: 'external',
  sourcemap: false,
  logLevel: 'info',
});

// 3. Copy database SQL schema required at runtime for RDS PostgreSQL bootstrap
fs.copyFileSync(
  path.join(rootDir, 'server', 'awsSchema.sql'),
  path.join(computeDir, 'server', 'awsSchema.sql')
);

// 4. Write minimal runtime package.json for production dependency installation
const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const runtimePkg = {
  name: `${rootPkg.name || 'uconnect'}-amplify-compute`,
  private: true,
  type: 'module',
  scripts: {
    start: 'node index.mjs',
  },
  dependencies: rootPkg.dependencies || {},
};
fs.writeFileSync(
  path.join(computeDir, 'package.json'),
  `${JSON.stringify(runtimePkg, null, 2)}\n`,
  'utf8'
);

// 5. Write AWS Amplify Hosting deploy-manifest.json routing /api/* to Express compute
const deployManifest = {
  version: 1,
  framework: {
    name: 'express',
    version: String(rootPkg.dependencies?.express || '4.21.2').replace(/^[^\d]*/, ''),
  },
  computeResources: [
    {
      name: 'default',
      runtime: 'nodejs22.x',
      entrypoint: 'index.mjs',
    },
  ],
  routes: [
    {
      path: '/api/*',
      target: {
        kind: 'Compute',
        src: 'default',
      },
    },
    {
      path: '/healthz',
      target: {
        kind: 'Compute',
        src: 'default',
      },
    },
    {
      path: '/*.*',
      target: {
        kind: 'Static',
        cacheControl: 'public, max-age=3600',
      },
      fallback: {
        kind: 'Compute',
        src: 'default',
      },
    },
    {
      path: '/*',
      target: {
        kind: 'Compute',
        src: 'default',
      },
    },
  ],
};

fs.writeFileSync(
  path.join(outRoot, 'deploy-manifest.json'),
  `${JSON.stringify(deployManifest, null, 2)}\n`,
  'utf8'
);

console.log(`Built AWS Amplify SSR Compute bundle at ${outRoot}`);
