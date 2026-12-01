import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { checkLicenses } from '../../tools/check-licenses.mjs';
import { scanImages } from '../../tools/scan-images.mjs';
import { scanSecrets } from '../../tools/scan-secrets.mjs';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'nexus-f64-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop() as string, { recursive: true, force: true });
  }
});

function writePackage(directory: string, name: string, version: string, license: string) {
  const manifest = JSON.stringify({ name, version, license }, null, 2);
  const workspacePath = path.join(directory, 'node_modules', ...name.split('/'), 'package.json');
  mkdirSync(path.dirname(workspacePath), { recursive: true });
  writeFileSync(workspacePath, manifest);
  const storePath = path.join(
    directory,
    'node_modules/.pnpm',
    `${name.replace('/', '+')}@${version}`,
    'node_modules',
    ...name.split('/'),
    'package.json',
  );
  mkdirSync(path.dirname(storePath), { recursive: true });
  writeFileSync(storePath, manifest);
}

function licenseFixture(dependency: { name: string; version: string; license: string }, recordInNotices: boolean) {
  const directory = temporaryRoot();
  writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: { [dependency.name]: dependency.version } }),
  );
  writeFileSync(path.join(directory, 'LICENSE'), 'MIT License\n\nFixture license text.\n');
  writePackage(directory, dependency.name, dependency.version, dependency.license);
  const rows = recordInNotices
    ? `| \`${dependency.name}\` | ${dependency.version} | ${dependency.license} |\n`
    : '';
  writeFileSync(
    path.join(directory, 'THIRD_PARTY_NOTICES.md'),
    `# Third-Party Notices\n\n| Package | Version | License |\n|---|---|---|\n${rows}`,
  );
  return directory;
}

function dependencyNamesFromManifests(): string[] {
  const manifests = [path.join(root, 'package.json')];
  for (const group of ['apps', 'packages']) {
    const groupDirectory = path.join(root, group);
    if (!existsSync(groupDirectory)) {
      continue;
    }
    for (const entry of readdirSync(groupDirectory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const manifest = path.join(groupDirectory, entry.name, 'package.json');
        if (existsSync(manifest)) {
          manifests.push(manifest);
        }
      }
    }
  }
  const names = new Set<string>();
  for (const manifest of manifests) {
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    for (const field of ['dependencies', 'devDependencies'] as const) {
      for (const name of Object.keys(parsed[field] ?? {})) {
        names.add(name);
      }
    }
  }
  return [...names];
}

describe('F64 installed license inventory', () => {
  it('matches the actual installed graph and the checked-in notices', () => {
    const result = checkLicenses({ rootDir: root });

    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.summary.installedPackages).toBeGreaterThan(300);
    expect(result.summary.directDependencies).toBeGreaterThan(20);
    expect(result.summary.containerImages.join(' ')).toContain('node:26.13.1-bookworm-slim@sha256:');
    expect(result.summary.containerImages.join(' ')).toContain('jaegertracing/jaeger:2.23.0@sha256:');
  });

  it('detects a deliberately missing notice row', () => {
    const directory = licenseFixture({ name: 'fixture-pkg', version: '1.0.0', license: 'MIT' }, false);
    const result = checkLicenses({ rootDir: directory });

    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('THIRD_PARTY_NOTICES.md is missing row fixture-pkg@1.0.0');
  });

  it('detects an installed dependency with an unapproved license', () => {
    const directory = licenseFixture(
      { name: 'copyleft-pkg', version: '2.0.0', license: 'GPL-3.0-only' },
      true,
    );
    const result = checkLicenses({ rootDir: directory });

    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain(
      'Unapproved or unknown license for copyleft-pkg@2.0.0: GPL-3.0-only',
    );
  });

  it('reports a declared direct dependency that is not installed instead of throwing', () => {
    const directory = temporaryRoot();
    writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        dependencies: { 'missing-dep': '1.0.0' },
      }),
    );
    writeFileSync(path.join(directory, 'LICENSE'), 'MIT License\n\nFixture license text.\n');
    writeFileSync(path.join(directory, 'THIRD_PARTY_NOTICES.md'), '# Third-Party Notices\n');

    const result = checkLicenses({ rootDir: directory });

    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain(
      'package.json: direct dependency missing-dep is not installed in the workspace',
    );
  });

  it('does not list evaluated-but-rejected frameworks as installed', () => {
    const notices = readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8').toLowerCase();
    const names = dependencyNamesFromManifests().map((name) => name.toLowerCase());

    for (const rejected of [
      'langgraph',
      'temporal',
      'langfuse',
      '@ag-ui',
      'a2ui',
      'modelcontextprotocol',
      '@modelcontextprotocol',
    ]) {
      expect(names.some((name) => name.includes(rejected))).toBe(false);
      expect(notices).not.toContain(rejected);
    }
    expect(notices).toContain('axe-core');
    expect(notices).toContain('@axe-core/playwright');
    expect(names).toContain('@axe-core/playwright');
  });
});

describe('F64 secret inventory', () => {
  it('passes on the tracked repository content without printing any candidate value', () => {
    const result = scanSecrets({ rootDir: root, trackedOnly: true });

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.scanned).toBeGreaterThan(500);
  });

  it('detects a secret fixture and redacts the matched value', () => {
    const directory = temporaryRoot();
    const secret = `sk-or-v1-${'a1'.repeat(24)}`;
    const canary = `F62_CANARY_INTAKE_${'b2'.repeat(16)}`;
    mkdirSync(path.join(directory, 'config'), { recursive: true });
    writeFileSync(
      path.join(directory, 'config/leak.env'),
      `OPENROUTER_API_KEY=${secret}\nSESSION=${canary}\n`,
    );

    const result = spawnSync(
      process.execPath,
      [path.join(root, 'tools/scan-secrets.mjs'), '--root', directory, '--no-logs'],
      { cwd: root, encoding: 'utf8' },
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status).toBe(1);
    expect(output).toContain('openrouter-key -> [REDACTED]');
    expect(output).toContain('runtime-canary -> [REDACTED]');
    expect(output).not.toContain(secret);
    expect(output).not.toContain(canary);
    expect(output).toContain('matched values were not printed');
  });

  it('scans a tracked .env file but still ignores an untracked local .env store', () => {
    const directory = temporaryRoot();
    const secret = `sk-or-v1-${'c3'.repeat(24)}`;
    writeFileSync(path.join(directory, '.gitignore'), '.env\n');
    writeFileSync(path.join(directory, '.env'), `OPENROUTER_API_KEY=${secret}\n`);

    const initialized = spawnSync('git', ['init', '-q'], { cwd: directory, encoding: 'utf8' });
    expect(initialized.status).toBe(0);
    expect(scanSecrets({ rootDir: directory, includeLogs: false }).findings).toEqual([]);

    const added = spawnSync('git', ['add', '-f', '.env'], { cwd: directory, encoding: 'utf8' });
    expect(added.status).toBe(0);
    const tracked = scanSecrets({ rootDir: directory, includeLogs: false });

    expect(tracked.ok).toBe(false);
    expect(tracked.findings).toContainEqual({ file: '.env', line: 1, rule: 'openrouter-key' });
    expect(JSON.stringify(tracked.findings)).not.toContain(secret);
  });

  it('scopes a trackedOnly scan to the git index instead of untracked local state', () => {
    const directory = temporaryRoot();
    const secret = `sk-or-v1-${'d4'.repeat(24)}`;
    writeFileSync(path.join(directory, 'notes.txt'), `OPENROUTER_API_KEY=${secret}\n`);
    const initialized = spawnSync('git', ['init', '-q'], { cwd: directory, encoding: 'utf8' });
    expect(initialized.status).toBe(0);

    const workingTree = scanSecrets({ rootDir: directory, includeLogs: false });
    expect(workingTree.findings).toContainEqual({ file: 'notes.txt', line: 1, rule: 'openrouter-key' });
    expect(scanSecrets({ rootDir: directory, includeLogs: false, trackedOnly: true }).findings).toEqual([]);
  });

  it('fails closed when a trackedOnly scan cannot read the git index', () => {
    const directory = temporaryRoot();
    writeFileSync(path.join(directory, 'notes.txt'), 'no git index here\n');
    const previousCeiling = process.env['GIT_CEILING_DIRECTORIES'];
    // Stop git from discovering a repository above the fixture, so the non-repository state does
    // not depend on where the OS temporary directory lives.
    process.env['GIT_CEILING_DIRECTORIES'] = directory;
    try {
      expect(() => scanSecrets({ rootDir: directory, trackedOnly: true })).toThrow(
        /readable git index/,
      );
    } finally {
      if (previousCeiling === undefined) {
        delete process.env['GIT_CEILING_DIRECTORIES'];
      } else {
        process.env['GIT_CEILING_DIRECTORIES'] = previousCeiling;
      }
    }
  });
});

describe('F64 image inventory and credential baking', () => {
  it('matches digests, local builds and base images to infra/versions.json', () => {
    const result = scanImages({ rootDir: root, runDocker: false });

    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.inventory.externalImages.join(' ')).toContain('rabbitmq:4.4.1-management@sha256:');
    expect(result.inventory.externalImages.join(' ')).toContain('valkey/valkey:9.2.0@sha256:');
    expect(result.inventory.externalImages.join(' ')).toContain('jaegertracing/jaeger:2.23.0@sha256:');
    expect(result.inventory.localImages).toContain('nexus-document-extractor:0.1.0');
    expect(result.inventory.baseImages.length).toBeGreaterThan(0);
    for (const baseImage of result.inventory.baseImages) {
      expect(baseImage).toContain('@sha256:');
    }
    expect(result.observations.join('\n')).toContain('forwards POSTGRES_PASSWORD through variable interpolation');
  });

  it('detects a runtime image that bakes a migration credential and copies .env', () => {
    const directory = temporaryRoot();
    mkdirSync(path.join(directory, 'infra'), { recursive: true });
    writeFileSync(path.join(directory, 'infra/versions.json'), '{}\n');
    writeFileSync(
      path.join(directory, '.dockerignore'),
      ['.git', '.env', '.env.*', 'node_modules', 'agent-memory', ''].join('\n'),
    );
    writeFileSync(
      path.join(directory, 'infra/Dockerfile.bad'),
      [
        'FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9',
        'ENV NEXUS_MIGRATOR_PASSWORD=literal-credential-0123456789',
        'ENV RABBITMQ_DEFAULT_PASS=another-literal-9876543210',
        'COPY .env /app/.env',
        'USER node',
        '',
      ].join('\n'),
    );

    const result = scanImages({ rootDir: directory, runDocker: false });
    const problems = result.problems.join('\n');

    expect(result.ok).toBe(false);
    expect(problems).toContain('ENV NEXUS_MIGRATOR_PASSWORD bakes a literal credential into the image');
    expect(problems).toContain('ENV RABBITMQ_DEFAULT_PASS bakes a literal credential into the image');
    expect(problems).toContain('COPY includes an .env file');
  });
});
