import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPOSE_FILE, REPO_ROOT, parseEnvFile, validateEnv } from './lib/infra.mjs';

const ENV_FILE = process.env['NEXUS_DOCTOR_ENV_FILE'] || path.join(REPO_ROOT, '.env');
const LOCAL_PASSWORD_KEYS = [
  'NEXUS_LOCAL_PASSWORD_OPERATOR',
  'NEXUS_LOCAL_PASSWORD_OPS_APPROVER',
  'NEXUS_LOCAL_PASSWORD_FINANCE_ADMIN',
];
const APP_PORTS = [
  { key: 'NEXUS_WEB_PORT', port: 3000, label: 'web (NEXUS_WEB_PORT)' },
  { key: 'NEXUS_API_PORT', port: 3001, label: 'API (NEXUS_API_PORT)' },
];

function run(command, args) {
  return spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function checkNodeVersion() {
  const expected = fs.readFileSync(path.join(REPO_ROOT, '.nvmrc'), 'utf8').trim();
  const actual = process.version.replace(/^v/, '');
  if (actual !== expected) {
    throw new Error(
      `Node ${actual} is active but .nvmrc pins ${expected}. Run "nvm use ${expected}" before building images or running the release checks.`,
    );
  }
  return `Node ${expected}`;
}

function checkPnpm() {
  const result = run('pnpm', ['--version']);
  if (result.error || result.status !== 0) {
    throw new Error('pnpm is not available on PATH. Install pnpm 12.23.0 and retry.');
  }
  return `pnpm ${result.stdout.trim()}`;
}

function checkDocker() {
  const info = run('docker', ['info', '--format', '{{.ServerVersion}}']);
  if (info.error || info.status !== 0) {
    throw new Error(
      'Docker Engine is not reachable. Start Docker Desktop/Engine before the clean-start or app-profile flow.',
    );
  }
  const compose = run('docker', ['compose', 'version']);
  if (compose.error || compose.status !== 0) {
    throw new Error('Docker Compose v2 is not available. Install a Compose-capable Docker environment.');
  }
  return `Docker ${info.stdout.trim()}, ${compose.stdout.trim().split('\n')[0]}`;
}

function checkEnvFile() {
  if (!fs.existsSync(ENV_FILE)) {
    throw new Error(
      'Local .env is missing. Run "pnpm infra:up" to generate local credentials and infrastructure values.',
    );
  }
  const values = parseEnvFile(ENV_FILE);
  validateEnv(values);
  const missing = LOCAL_PASSWORD_KEYS.filter((key) => !values[key]);
  if (missing.length > 0) {
    throw new Error(
      `.env is missing generated local account credentials: ${missing.join(', ')}. Run "pnpm infra:up" to backfill them; do not reuse example placeholders.`,
    );
  }
  const insecure = values.NEXUS_COOKIE_SECURE === 'true'
    ? 'NEXUS_COOKIE_SECURE=true requires HTTPS; local HTTP login will not receive a session cookie.'
    : null;
  return { values, warning: insecure };
}

function checkCompose(values) {
  const overrides = { ...process.env };
  for (const [key, value] of Object.entries(values)) {
    if (overrides[key] === undefined) {
      overrides[key] = value;
    }
  }
  const result = spawnSync(
    'docker',
    ['compose', '-f', COMPOSE_FILE, '--profile', 'app', 'config', '-q'],
    { cwd: REPO_ROOT, env: overrides, encoding: 'utf8', timeout: 30_000 },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `Compose app profile does not validate: ${(result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ')}`,
    );
  }
  return 'docker compose --profile app config (web/API/worker/simulator/extractor + infra)';
}

function validateReplayAssets() {
  const scenarioManifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'fixtures/scenarios/manifest.json'), 'utf8'),
  );
  const replayManifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'fixtures/replay/v1/manifest.json'), 'utf8'),
  );
  const missing = [];
  for (const scenario of scenarioManifest.scenarios ?? []) {
    for (const relativePath of [
      scenario.document?.path,
      ...(scenario.replayFixtures ?? []),
    ]) {
      if (typeof relativePath === 'string' && !fs.existsSync(path.join(REPO_ROOT, relativePath))) {
        missing.push(relativePath);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(`Replay fixture files are missing: ${missing.slice(0, 5).join(', ')}`);
  }
  return `${scenarioManifest.scenarios.length} replay scenarios, ${replayManifest.records.length} replay records, no model call required`;
}

function checkPorts(values = {}) {
  const ports = APP_PORTS.map((entry) => ({
    ...entry,
    port: entry.key ? Number(values[entry.key] || entry.port) : entry.port,
  }));
  const busy = [];
  return new Promise((resolve) => {
    let pending = ports.length;
    for (const entry of ports) {
      const server = net.createServer();
      server.unref();
      server.once('error', () => {
        busy.push(`${entry.port} (${entry.label})`);
        pending -= 1;
        if (pending === 0) {
          resolve(busy);
        }
      });
      server.listen(entry.port, '127.0.0.1', () => {
        server.close(() => {
          pending -= 1;
          if (pending === 0) {
            resolve(busy);
          }
        });
      });
    }
  });
}

function checkDisk() {
  const stats = fs.statfsSync(REPO_ROOT);
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  const freeGiB = freeBytes / 1024 ** 3;
  if (freeGiB < 15) {
    throw new Error(
      `Only ${freeGiB.toFixed(1)} GiB free on the repository volume; the app-profile build/images need roughly 15 GiB free. Free space or prune unused Docker data.`,
    );
  }
  return `${freeGiB.toFixed(1)} GiB free (reference target 15 GiB)`;
}

async function main() {
  const failures = [];
  const report = (label, detail) => console.log(`PASS ${label}: ${detail}`);
  const fail = (label, error) => {
    failures.push(label);
    console.log(`FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`);
  };

  let envResult = null;
  try {
    report('Node version', checkNodeVersion());
  } catch (error) {
    fail('Node version', error);
  }
  try {
    report('Package manager', checkPnpm());
  } catch (error) {
    fail('Package manager', error);
  }
  try {
    report('Container runtime', checkDocker());
  } catch (error) {
    fail('Container runtime', error);
  }
  try {
    envResult = checkEnvFile();
    report(
      'Local environment',
      'values present and non-placeholder (secrets not displayed)',
    );
    if (envResult.warning) {
      console.log(`WARN local environment: ${envResult.warning}`);
    }
  } catch (error) {
    fail('Local environment', error);
  }
  if (envResult) {
    try {
      report('Compose app profile', checkCompose(envResult.values));
    } catch (error) {
      fail('Compose app profile', error);
    }
  }
  try {
    report('Replay assets', validateReplayAssets());
  } catch (error) {
    fail('Replay assets', error);
  }
  try {
    report('Disk space', checkDisk());
  } catch (error) {
    fail('Disk space', error);
  }
  const busy = await checkPorts(envResult?.values);
  if (busy.length > 0) {
    fail(
      'Host ports',
      new Error(
        `port(s) ${busy.join(', ')} are already in use. Stop the conflicting process or set NEXUS_WEB_PORT/NEXUS_API_PORT before starting the app profile.`,
      ),
    );
  } else {
    report('Host ports', '3000 and 3001 are free');
  }

  if (failures.length > 0) {
    console.log(
      `Doctor found ${failures.length} blocking problem(s). Fix them, then rerun pnpm doctor; no secret values were printed.`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    'Doctor passed. Next: pnpm demo:init (host flow) or docker compose --env-file .env -f infra/compose.yaml --profile app up --build --wait (packaged flow).',
  );
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);

if (invokedPath === modulePath) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
