import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_LICENSES = new Set([
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  'CC-BY-4.0',
  'CC0-1.0',
  'ISC',
  'LGPL-2.1-only',
  'LGPL-2.1-or-later',
  'LGPL-3.0-only',
  'LGPL-3.0-or-later',
  'MIT',
  'MIT-0',
  'MPL-2.0',
  'PostgreSQL',
  'Python-2.0',
  'Unlicense',
  'Zlib',
]);
const WORKSPACE_PREFIXES = ['@nexus/'];

function isInstalledPackageManifest(filePath) {
  const parts = filePath.split(path.sep);
  const nodeModulesIndex = parts.lastIndexOf('node_modules');
  if (nodeModulesIndex === -1) {
    return false;
  }
  const tail = parts.slice(nodeModulesIndex + 1);
  return tail.length === 2 || (tail.length === 3 && tail[0].startsWith('@'));
}

function collectPackageJsonFiles(directory, result = []) {
  if (!fs.existsSync(directory)) {
    return result;
  }
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      collectPackageJsonFiles(path.join(directory, entry.name), result);
      continue;
    }
    if (entry.name === 'package.json') {
      const filePath = path.join(directory, entry.name);
      if (isInstalledPackageManifest(filePath)) {
        result.push(filePath);
      }
    }
  }
  return result;
}

function normalizeLicense(pkg) {
  const raw = pkg.license ?? pkg.licenses;
  if (typeof raw === 'string') {
    return raw.trim();
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.type === 'string') {
    return raw.type.trim();
  }
  if (Array.isArray(raw)) {
    const values = raw
      .map((entry) => {
        if (typeof entry === 'string') {
          return entry.trim();
        }
        if (entry && typeof entry === 'object' && typeof entry.type === 'string') {
          return entry.type.trim();
        }
        return '';
      })
      .filter(Boolean);
    return values.join(' OR ');
  }
  return '';
}

function licenseTokens(expression) {
  return expression
    .replace(/[()]/g, ' ')
    .replace(/\b(AND|OR|WITH)\b/g, ' ')
    .split(/[\s/]+/)
    .map((token) => token.replace(/\*$/, '').trim())
    .filter(Boolean);
}

/**
 * Split a SPDX expression on a boolean operator at parenthesis depth zero.
 * `MIT OR EUPL-1.1+` is a choice (one allowed alternative is enough), while
 * `A AND B` requires both parts to be allowed.
 */
function splitTopLevel(expression, operator) {
  const parts = [];
  let depth = 0;
  let current = '';
  const op = operator.toUpperCase();
  for (let index = 0; index < expression.length; index += 1) {
    const character = expression[index];
    if (character === '(') {
      depth += 1;
      current += character;
      continue;
    }
    if (character === ')') {
      depth = Math.max(0, depth - 1);
      current += character;
      continue;
    }
    if (depth === 0) {
      const match = new RegExp(`^\\s+${op}\\s+`, 'i').exec(
        expression.slice(index),
      );
      if (match) {
        parts.push(current);
        current = '';
        index += match[0].length - 1;
        continue;
      }
    }
    current += character;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function stripOuterParens(expression) {
  let value = expression.trim();
  while (value.startsWith('(') && value.endsWith(')')) {
    let depth = 0;
    let enclosesWholeExpression = true;
    for (let index = 0; index < value.length; index += 1) {
      if (value[index] === '(') {
        depth += 1;
      } else if (value[index] === ')') {
        depth -= 1;
        if (depth === 0 && index < value.length - 1) {
          enclosesWholeExpression = false;
          break;
        }
      }
    }
    if (!enclosesWholeExpression) {
      break;
    }
    value = value.slice(1, -1).trim();
  }
  return value;
}

function isAllowedExpression(expression) {
  if (!expression) {
    return false;
  }
  const value = stripOuterParens(expression);
  const alternatives = splitTopLevel(value, 'OR');
  if (alternatives.length > 1) {
    return alternatives.some((alternative) => isAllowedExpression(alternative));
  }
  const conjuncts = splitTopLevel(value, 'AND');
  if (conjuncts.length > 1) {
    return conjuncts.every((conjunct) => isAllowedExpression(conjunct));
  }
  const withParts = splitTopLevel(value, 'WITH');
  if (withParts.length > 1) {
    return withParts.every((part) => isAllowedExpression(part));
  }
  const tokens = licenseTokens(value);
  if (tokens.length === 0) {
    return false;
  }
  return tokens.every((token) => ALLOWED_LICENSES.has(token));
}

function readWorkspaceManifests(rootDir) {
  const manifests = [
    {
      file: path.join(rootDir, 'package.json'),
      json: JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')),
    },
  ];
  const appsDir = path.join(rootDir, 'apps');
  if (fs.existsSync(appsDir)) {
    for (const entry of fs.readdirSync(appsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const manifestPath = path.join(appsDir, entry.name, 'package.json');
      if (fs.existsSync(manifestPath)) {
        manifests.push({ file: manifestPath, json: JSON.parse(fs.readFileSync(manifestPath, 'utf8')) });
      }
    }
  }
  const packagesDir = path.join(rootDir, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const manifestPath = path.join(packagesDir, entry.name, 'package.json');
      if (fs.existsSync(manifestPath)) {
        manifests.push({ file: manifestPath, json: JSON.parse(fs.readFileSync(manifestPath, 'utf8')) });
      }
    }
  }
  return manifests;
}

function resolveDirectDependencies(manifests, problems, rootDir) {
  const resolved = new Map();
  for (const { file, json } of manifests) {
    const workspaceDir = path.dirname(file);
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const dependencies = json[field];
      if (!dependencies || typeof dependencies !== 'object') {
        continue;
      }
      for (const name of Object.keys(dependencies)) {
        if (WORKSPACE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
          continue;
        }
        const packageJsonPath = path.join(workspaceDir, 'node_modules', ...name.split('/'), 'package.json');
        if (!fs.existsSync(packageJsonPath)) {
          problems.push(
            `${path.relative(rootDir, file)}: direct dependency ${name} is not installed in the workspace`,
          );
          continue;
        }
        const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
        if (typeof pkg.version !== 'string') {
          problems.push(`${name}: installed package has no version`);
          continue;
        }
        resolved.set(`${name}@${pkg.version}`, {
          name,
          version: pkg.version,
          license: normalizeLicense(pkg),
        });
      }
    }
  }
  return [...resolved.values()].sort((a, b) =>
    a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name),
  );
}

function parseNoticeRows(notices, problems) {
  const rows = new Map();
  for (const line of notices.split('\n')) {
    const match = line.match(/^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$/);
    if (!match) {
      continue;
    }
    const key = `${match[1]}@${match[2].trim()}`;
    const license = match[3].trim();
    if (rows.has(key) && rows.get(key) !== license) {
      problems.push(`THIRD_PARTY_NOTICES.md has conflicting license rows for ${key}`);
      continue;
    }
    rows.set(key, license);
  }
  return rows;
}

function readInfraCorpus(rootDir) {
  const candidates = [
    'infra/compose.yaml',
    'infra/compose.dev.yaml',
    'infra/compose.test.yaml',
    'infra/compose.migrate.yaml',
    'infra/telemetry/compose.yaml',
    'infra/Dockerfile.postgres',
    'infra/Dockerfile.extractor',
  ];
  const parts = [];
  for (const candidate of candidates) {
    const absolutePath = path.join(rootDir, candidate);
    if (fs.existsSync(absolutePath)) {
      parts.push(fs.readFileSync(absolutePath, 'utf8'));
    }
  }
  return parts.join('\n');
}

export function checkLicenses({ rootDir = process.cwd() } = {}) {
  const noticesPath = path.join(rootDir, 'THIRD_PARTY_NOTICES.md');
  const licensePath = path.join(rootDir, 'LICENSE');
  const problems = [];

  if (!fs.existsSync(noticesPath)) {
    problems.push('THIRD_PARTY_NOTICES.md is missing');
  }
  if (!fs.existsSync(licensePath)) {
    problems.push('LICENSE is missing');
  } else if (!/MIT License/i.test(fs.readFileSync(licensePath, 'utf8'))) {
    problems.push('LICENSE does not contain the MIT license text');
  }

  const manifests = readWorkspaceManifests(rootDir);
  const direct = resolveDirectDependencies(manifests, problems, rootDir);

  const packageFiles = collectPackageJsonFiles(path.join(rootDir, 'node_modules/.pnpm'));
  const installed = new Map();
  for (const packageFile of packageFiles) {
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
    } catch {
      problems.push(`${path.relative(rootDir, packageFile)}: invalid JSON`);
      continue;
    }
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') {
      continue;
    }
    const key = `${pkg.name}@${pkg.version}`;
    if (!installed.has(key)) {
      installed.set(key, { name: pkg.name, version: pkg.version, license: normalizeLicense(pkg) });
    }
  }

  const noticesText = fs.existsSync(noticesPath) ? fs.readFileSync(noticesPath, 'utf8') : '';
  if (noticesText !== '') {
    const noticeRows = parseNoticeRows(noticesText, problems);
    for (const dependency of direct) {
      const key = `${dependency.name}@${dependency.version}`;
      const recordedLicense = noticeRows.get(key);
      if (recordedLicense === undefined) {
        problems.push(`THIRD_PARTY_NOTICES.md is missing row ${key}`);
        continue;
      }
      if (recordedLicense !== dependency.license) {
        problems.push(
          `THIRD_PARTY_NOTICES.md records ${key} as ${recordedLicense}, but the installed license is ${dependency.license || '(missing)'}`,
        );
      }
      if (!installed.has(key)) {
        problems.push(`Direct dependency ${key} is not present in the installed graph`);
      }
    }
  }

  const unknown = [];
  const licenseCounts = new Map();
  for (const pkg of installed.values()) {
    if (!isAllowedExpression(pkg.license)) {
      unknown.push(pkg);
      continue;
    }
    const key = pkg.license || '(missing)';
    licenseCounts.set(key, (licenseCounts.get(key) ?? 0) + 1);
  }

  if (unknown.length > 0) {
    for (const pkg of unknown) {
      problems.push(
        `Unapproved or unknown license for ${pkg.name}@${pkg.version}: ${pkg.license || '(missing)'}`,
      );
    }
  }

  const containerImages = [];
  const versionsPath = path.join(rootDir, 'infra/versions.json');
  if (fs.existsSync(versionsPath)) {
    const versions = JSON.parse(fs.readFileSync(versionsPath, 'utf8'));
    const infraCorpus = readInfraCorpus(rootDir);
    for (const [name, entry] of Object.entries(versions)) {
      if (
        !entry ||
        typeof entry.tag !== 'string' ||
        typeof entry.digest !== 'string' ||
        typeof entry.license !== 'string'
      ) {
        problems.push(`infra/versions.json entry ${name} is incomplete`);
        continue;
      }
      const imageRef = `${entry.tag}@${entry.digest}`;
      containerImages.push(imageRef);
      if (!isAllowedExpression(entry.license)) {
        problems.push(`Unapproved container license for ${entry.tag}: ${entry.license}`);
      }
      if (!noticesText.includes(entry.tag) || !noticesText.includes(entry.license)) {
        problems.push(`THIRD_PARTY_NOTICES.md is missing container notice for ${entry.tag}`);
      }
      if (name === 'postgres') {
        if (
          !entry.pgvector ||
          typeof entry.pgvector.version !== 'string' ||
          typeof entry.pgvector.sha256 !== 'string' ||
          typeof entry.pgvector.license !== 'string'
        ) {
          problems.push('infra/versions.json is missing the pgvector source pin');
        } else {
          if (!isAllowedExpression(entry.pgvector.license)) {
            problems.push(`Unapproved pgvector license: ${entry.pgvector.license}`);
          }
          if (
            typeof entry.pgvector.buildFlags !== 'string' ||
            entry.pgvector.buildFlags === ''
          ) {
            problems.push('infra/versions.json is missing the pgvector buildFlags pin');
          }
          const dockerfilePath = path.join(rootDir, 'infra/Dockerfile.postgres');
          const dockerfile = fs.existsSync(dockerfilePath)
            ? fs.readFileSync(dockerfilePath, 'utf8')
            : '';
          if (
            !dockerfile.includes(entry.digest) ||
            !dockerfile.includes(entry.pgvector.version) ||
            !dockerfile.includes(entry.pgvector.sha256) ||
            (typeof entry.pgvector.buildFlags === 'string' &&
              entry.pgvector.buildFlags !== '' &&
              !dockerfile.includes(entry.pgvector.buildFlags))
          ) {
            problems.push('infra/Dockerfile.postgres does not match the pinned PostgreSQL/pgvector versions');
          }
          if (!noticesText.includes(entry.pgvector.version)) {
            problems.push('THIRD_PARTY_NOTICES.md is missing the pgvector notice');
          }
        }
        if (!infraCorpus.includes(entry.digest)) {
          problems.push(`No infrastructure file references the pinned digest for ${entry.tag}`);
        }
      } else if (!infraCorpus.includes(entry.digest)) {
        problems.push(`No infrastructure file references the pinned digest for ${entry.tag}`);
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    summary: {
      installedPackages: installed.size,
      directDependencies: direct.length,
      containerImages,
      licenseCounts: [...licenseCounts.entries()].sort((a, b) => b[1] - a[1]),
    },
  };
}

function parseRootArg(argv) {
  let rootDir = process.cwd();
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--root') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('--root requires a directory');
      }
      rootDir = path.resolve(value);
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument ${argv[index]}`);
  }
  return rootDir;
}

function main() {
  const rootDir = parseRootArg(process.argv.slice(2));
  const result = checkLicenses({ rootDir });

  if (!result.ok) {
    for (const problem of result.problems) {
      console.error(problem);
    }
    console.error(`License check failed with ${result.problems.length} problem(s).`);
    process.exitCode = 1;
    return;
  }

  const summary = result.summary.licenseCounts
    .map(([license, count]) => `${license}: ${count}`)
    .join(', ');
  console.log(`License check passed for ${result.summary.installedPackages} installed package version(s).`);
  console.log(`Licenses: ${summary}`);
  console.log(`Direct dependencies verified against notices: ${result.summary.directDependencies}`);
  console.log(
    result.summary.containerImages.length === 0
      ? 'Container images: none declared.'
      : `Container images verified against notices and pins: ${result.summary.containerImages.join(', ')}`,
  );
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);

if (invokedPath === modulePath) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
