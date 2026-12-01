import fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  REPO_ROOT,
  parseEnvFile,
  restoreDefaultInfrastructure,
  startMigrationInfrastructure,
  writeEnvFile,
} from './lib/infra.mjs';

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);

async function loadMigrations() {
  const nexusPath = path.join(REPO_ROOT, 'packages/db/dist/migrate.js');
  const enterprisePath = path.join(REPO_ROOT, 'packages/enterprise-db/dist/migrate.js');
  try {
    const nexus = await import(nexusPath);
    const enterprise = await import(enterprisePath);
    return { nexus, enterprise };
  } catch (error) {
    throw new Error(
      `Compiled migration modules are missing. Run pnpm build first.\n${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}

async function migrate({ host, port, user, password, schema, directory, migrationModule }) {
  const deadline = Date.now() + 60_000;
  let client;
  let firstError = null;
  for (;;) {
    // pg.Clients cannot be reused after a failed connect; build a fresh one per attempt.
    client = new pg.Client({
      host,
      port,
      database: 'nexus',
      user,
      password,
      application_name: `nexus-migrate-${schema}`,
      connectionTimeoutMillis: 5000,
    });
    try {
      await client.connect();
      break;
    } catch (error) {
      firstError ??= error;
      await client.end().catch(() => undefined);
      if (Date.now() >= deadline) {
        throw new Error(
          `PostgreSQL at ${host}:${port} was not reachable within 60 s: ${
            firstError instanceof Error ? firstError.message : String(firstError)
          }`,
          { cause: error },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  try {
    const migrations = migrationModule.loadMigrations(directory);
    const result = await migrationModule.applyMigrations(client, {
      schema,
      migrations,
      log: (message) => console.log(message),
    });
    return result;
  } finally {
    await client.end();
  }
}

async function seedLocalIdentity({ host, port, env, inPlace }) {
  let dbModule;
  let identityModule;
  let passwordModule;
  try {
    dbModule = await import('@nexus/db/connection');
    identityModule = await import('@nexus/db/repositories/identity');
    passwordModule = await import('@nexus/application/identity/passwords');
  } catch (error) {
    throw new Error(
      `Compiled identity seed modules are missing. Run pnpm build first.\n${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  const fixture = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'fixtures/users/roles.json'), 'utf8'),
  );
  const localEnvPath = path.join(REPO_ROOT, '.env.local');
  const localValues = fs.existsSync(localEnvPath) ? parseEnvFile(localEnvPath) : {};
  const passwordFor = (username) =>
    `NEXUS_LOCAL_PASSWORD_${username.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const pool = dbModule.createNexusPool('api', {
    NEXUS_DB_HOST: host,
    NEXUS_DB_PORT: String(port),
    NEXUS_DB_NAME: 'nexus',
    NEXUS_API_DB_USER: 'nexus_api',
    NEXUS_API_DB_PASSWORD: env.NEXUS_API_PASSWORD,
  });
  const db = dbModule.createNexusDb(pool);
  const created = [];
  try {
    for (const user of fixture.users) {
      const key = passwordFor(user.username);
      const password = process.env[key] || localValues[key];
      if (!password && inPlace) {
        throw new Error(
          `Missing ${key}. Generate local credentials with pnpm infra:up or pass the ${key} environment value.`,
        );
      }
      const chosenPassword = password || randomBytes(24).toString('base64url');
      const passwordRecord = await passwordModule.hashPassword(chosenPassword);
      if (
        await identityModule.createIdentityUser(db, {
          username: user.username,
          displayName: user.displayName,
          roles: user.roles,
          password: passwordRecord,
        })
      ) {
        localValues[key] = chosenPassword;
        created.push({ username: user.username, password: chosenPassword });
      }
    }
  } finally {
    await pool.end();
  }

  if (created.length > 0) {
    if (!inPlace) {
      writeEnvFile(localEnvPath, localValues);
    }
    console.log(
      `Seeded local identity accounts: ${created.map((entry) => entry.username).join(', ')}.`,
    );
    if (inPlace) {
      console.log('Local identity passwords were taken from generated environment values (not displayed).');
    } else {
      console.log('Local passwords were stored in ignored .env.local (not displayed in captured logs).');
      if (process.stdout.isTTY) {
        for (const entry of created) {
          console.log(`${entry.username}: ${entry.password}`);
        }
      }
    }
  } else {
    console.log('Local identity accounts already exist; passwords were not changed.');
  }
}

async function seedEnterpriseSupply({ host, port, env }) {
  let seedModule;
  try {
    seedModule = await import('@nexus/enterprise-db/seed');
  } catch (error) {
    throw new Error(
      `Compiled enterprise seed module is missing. Run pnpm build first.\n${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  const client = new pg.Client({
    host,
    port,
    database: 'nexus',
    user: 'enterprise_migrator',
    password: env.ENTERPRISE_MIGRATOR_PASSWORD,
    application_name: 'nexus-demo-seed-enterprise',
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  try {
    return await seedModule.seedEnterpriseSupply(client, {
      fixturesDirectory: path.join(REPO_ROOT, 'fixtures/company'),
    });
  } finally {
    await client.end();
  }
}

async function seedHistoricalCases({ host, port, env }) {
  let dbModule;
  let memoryModule;
  let historicalModule;
  try {
    dbModule = await import('@nexus/db/connection');
    memoryModule = await import('@nexus/db/repositories/memory');
    historicalModule = await import('@nexus/application/memory/historical');
  } catch (error) {
    throw new Error(
      `Compiled operational memory seed modules are missing. Run pnpm build first.\n${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  const fixturePath = path.join(REPO_ROOT, 'fixtures/company/historical-cases.json');
  const raw = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const pool = dbModule.createNexusPool('api', {
    NEXUS_DB_HOST: host,
    NEXUS_DB_PORT: String(port),
    NEXUS_DB_NAME: 'nexus',
    NEXUS_API_DB_USER: 'nexus_api',
    NEXUS_API_DB_PASSWORD: env.NEXUS_API_PASSWORD,
  });
  try {
    const store = memoryModule.createMemoryStore(dbModule.createNexusDb(pool));
    const importer = new historicalModule.HistoricalCaseImportService(store);
    const result = await importer.import(raw);
    console.log(
      `Historical legacy case seed complete: inserted=${result.inserted} existing=${result.existing} ` +
        '(explicitly synthetic closed cases, no workflow/approval/model receipts).',
    );
  } finally {
    await pool.end();
  }
}

async function seedReplayPolicy({ host, port, env }) {
  let dbModule;
  let policyModule;
  let ingestModule;
  let publishModule;
  try {
    dbModule = await import('@nexus/db/connection');
    policyModule = await import('@nexus/application/actions/policy-source');
    ingestModule = await import('@nexus/application/knowledge/ingest');
    publishModule = await import('@nexus/application/knowledge/publish');
  } catch (error) {
    throw new Error(
      `Compiled replay policy seed modules are missing. Run pnpm build first.\n${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  const client = new pg.Client({
    host,
    port,
    database: 'nexus',
    user: 'nexus_api',
    password: env.NEXUS_API_PASSWORD,
    application_name: 'nexus-demo-seed-policy',
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  try {
    const active = await client.query(
      'SELECT sandbox_id FROM nexus.active_sandbox WHERE singleton = true',
    );
    const sandboxId = active.rows[0]?.sandbox_id;
    if (typeof sandboxId !== 'string') {
      throw new Error('Replay policy seed failed: no active sandbox is configured.');
    }
    const existing = await client.query(
      `SELECT count(*)::int AS count FROM nexus.knowledge_documents
       WHERE sandbox_id = $1 AND policy_id = 'northstar'`,
      [sandboxId],
    );
    if (Number(existing.rows[0]?.count ?? 0) > 0) {
      console.log('Replay policy already seeded for the active sandbox; no duplicate was created.');
      return;
    }
    const pool = dbModule.createNexusPool('api', {
      NEXUS_DB_HOST: host,
      NEXUS_DB_PORT: String(port),
      NEXUS_DB_NAME: 'nexus',
      NEXUS_API_DB_USER: 'nexus_api',
      NEXUS_API_DB_PASSWORD: env.NEXUS_API_PASSWORD,
    });
    try {
      const db = dbModule.createNexusDb(pool);
      const source = policyModule.createFilePolicySource({ cache: false });
      const store = (await import('@nexus/db/repositories/knowledge')).createKnowledgeStore(db);
      const ingested = await new ingestModule.KnowledgeIngestService(store, source).ingest({
        sandboxId,
        kind: 'policy',
        policyId: 'northstar',
        sourcePath: 'fixtures/knowledge/northstar-v1.md',
        effectiveFrom: null,
        actorId: 'demo-init',
        requestId: randomUUID(),
        correlationId: randomUUID(),
      });
      await new publishModule.KnowledgePublishService(store, source).publish({
        sandboxId,
        documentId: ingested.document.id,
        actorId: 'demo-init',
        requestId: randomUUID(),
        correlationId: randomUUID(),
      });
      console.log(
        `Replay policy northstar-v1 published for sandbox ${sandboxId}; replay workflows can resolve it without a model call.`,
      );
    } finally {
      await pool.end();
    }
  } finally {
    await client.end();
  }
}

function validateReplayAssets() {
  const scenarioManifestPath = path.join(REPO_ROOT, 'fixtures/scenarios/manifest.json');
  const replayManifestPath = path.join(REPO_ROOT, 'fixtures/replay/v1/manifest.json');
  const scenarioManifest = JSON.parse(fs.readFileSync(scenarioManifestPath, 'utf8'));
  const replayManifest = JSON.parse(fs.readFileSync(replayManifestPath, 'utf8'));
  if (!Array.isArray(scenarioManifest.scenarios) || scenarioManifest.scenarios.length === 0) {
    throw new Error('Replay asset validation failed: fixtures/scenarios/manifest.json has no scenarios.');
  }
  if (!Array.isArray(replayManifest.records) || replayManifest.records.length === 0) {
    throw new Error('Replay asset validation failed: fixtures/replay/v1/manifest.json has no records.');
  }
  const missing = [];
  for (const scenario of scenarioManifest.scenarios) {
    for (const relativePath of [
      scenario.document?.path,
      ...(Array.isArray(scenario.replayFixtures) ? scenario.replayFixtures : []),
    ]) {
      if (typeof relativePath === 'string' && !fs.existsSync(path.join(REPO_ROOT, relativePath))) {
        missing.push(relativePath);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Replay asset validation failed: missing ${missing.length} fixture file(s): ${missing
        .slice(0, 5)
        .join(', ')}${missing.length > 5 ? ', ...' : ''}`,
    );
  }
  console.log(
    `Replay asset validation complete: ${scenarioManifest.scenarios.length} scenarios and ` +
      `${replayManifest.records.length} replay records are present; no model call was made.`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  let migrateOnly = false;
  let inPlace = false;
  for (const argument of args) {
    if (argument === '--migrate-only') {
      migrateOnly = true;
      continue;
    }
    if (argument === '--in-place') {
      inPlace = true;
      continue;
    }
    throw new Error(
      `Unknown argument ${argument}. Usage: pnpm demo:init [--migrate-only] [--in-place]`,
    );
  }

  let infrastructure = null;
  try {
    if (inPlace) {
      const env = process.env;
      const host = env.NEXUS_DB_HOST || '127.0.0.1';
      const port = Number(env.NEXUS_DB_PORT || '5432');
      infrastructure = { host, port, env };
    } else {
      infrastructure = startMigrationInfrastructure();
      infrastructure = {
        host: '127.0.0.1',
        port: infrastructure.port,
        env: infrastructure.env,
        managed: true,
      };
    }
    const { host, port, env } = infrastructure;

    const modules = await loadMigrations();
    const nexusResult = await migrate({
      host,
      port,
      user: 'nexus_migrator',
      password: env.NEXUS_MIGRATOR_PASSWORD,
      schema: 'nexus',
      directory: path.join(REPO_ROOT, 'packages/db/migrations'),
      migrationModule: modules.nexus,
    });
    const enterpriseResult = await migrate({
      host,
      port,
      user: 'enterprise_migrator',
      password: env.ENTERPRISE_MIGRATOR_PASSWORD,
      schema: 'enterprise',
      directory: path.join(REPO_ROOT, 'packages/enterprise-db/migrations'),
      migrationModule: modules.enterprise,
    });

    console.log(
      `Migrations complete: nexus applied=${nexusResult.applied.length} skipped=${nexusResult.skipped.length}; ` +
        `enterprise applied=${enterpriseResult.applied.length} skipped=${enterpriseResult.skipped.length}.`,
    );
    if (!migrateOnly) {
      await seedLocalIdentity({ host, port, env, inPlace });
      const enterpriseSeed = await seedEnterpriseSupply({
        host,
        port,
        env,
      });
      console.log(
        `Enterprise supply seed complete for sandbox ${enterpriseSeed.sandboxId}: ` +
          `${enterpriseSeed.inserted.products ?? 0} new products, ` +
          `${enterpriseSeed.inserted.suppliers ?? 0} new suppliers, ` +
          `${enterpriseSeed.inserted.customers ?? 0} new customers, ` +
          `${enterpriseSeed.inserted.purchaseOrders ?? 0} new purchase orders, ` +
          `${enterpriseSeed.inserted.salesOrders ?? 0} new sales orders.`,
      );
      await seedHistoricalCases({ host, port, env });
      await seedReplayPolicy({ host, port, env });
      validateReplayAssets();
      console.log('Initial demo initialization is complete. Local identity accounts, the enterprise supply seed, historical cases and replay assets are ready.');
    }
  } finally {
    if (infrastructure?.managed) {
      try {
        restoreDefaultInfrastructure();
        console.log(
          'Default infrastructure restored without host ports. Rerun pnpm infra:up --dev-ports if host access is needed.',
        );
      } catch (error) {
        console.error(
          `Failed to restore default infrastructure: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        process.exitCode = 1;
      }
    }
  }
}

if (invokedPath === modulePath) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
