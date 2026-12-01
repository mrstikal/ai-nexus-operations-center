import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * F64 secret inventory scan.
 *
 * Scans tracked repository files, configuration, and (when present) local log/trace export files
 * for credential-shaped values and leaked runtime canaries. Findings are reported redacted: the
 * scanner never prints a matched value, only the rule, file and line.
 *
 * This is a canary and pattern scan, not proof that the repository contains no secret in any form.
 */

const PLACEHOLDER_PATTERN =
  /(\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|replace-with|changeme|change-me|example|dummy|sample|placeholder|canary|redacted|xxx+|\.\.\.|<[^>]+>)/i;
const MAX_FILE_BYTES = 1024 * 1024;
const EXCLUDED_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'coverage',
  '.autopilot',
  '.kilo',
  '.idea',
  'agent-memory',
  'blobs',
  'e2e-blobs',
]);
const EXCLUDED_FILE_NAMES = new Set(['.env', '.env.local']);

const LINE_RULES = [
  { id: 'private-key', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { id: 'openrouter-key', pattern: /\bsk-or-v1-[0-9a-fA-F]{32,}\b/ },
  { id: 'provider-key', pattern: /\bsk-(?!or-v1-)[A-Za-z0-9]{32,}\b/ },
  { id: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { id: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/ },
  { id: 'bearer-token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/ },
  { id: 'runtime-canary', pattern: /\b[A-Z0-9]+_CANARY_[A-Z0-9_]+_[0-9a-f]{32}\b/ },
];

const ASSIGNMENT_RULE =
  /^\s*(?:export\s+)?["']?([A-Z][A-Z0-9_]*(?:PASSWORD|PASSWD|PASS|SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY))["']?\s*[:=]\s*["']?([^"'\s#]{8,})/;
const YAML_SECRET_RULE =
  /^\s*(password|passwd|secret|token|api[_-]?key|private[_-]?key)\s*:\s*["']?([^"'\s#]{12,})/;
const CREDENTIAL_URL_RULE = /\/\/[^\s:/@]+:([^\s:/@{}<>]+)@[^\s/]+/;

function isPlaceholder(value) {
  return value === '' || PLACEHOLDER_PATTERN.test(value);
}

/**
 * Generic `NAME=value` and YAML rules must not fire on generated code expressions or test
 * fixtures. A literal secret value is a long, mixed-character token without code syntax.
 */
function isLikelyLiteralSecret(value) {
  const candidate = value.trim().replace(/^["']|["',;]+$/g, '');
  if (candidate.length < 16 || isPlaceholder(candidate)) {
    return false;
  }
  if (/[()[\]{},;.+=*/\\$'"`<>]/.test(candidate)) {
    return false;
  }
  if (/^[A-Za-z][A-Za-z0-9]*$/.test(candidate) && !/[0-9]/.test(candidate)) {
    // CamelCase identifiers and variable names are code, not literal credential values.
    return false;
  }
  const classes = [
    /[a-z]/.test(candidate),
    /[A-Z]/.test(candidate),
    /[0-9]/.test(candidate),
    /[-_=]/.test(candidate),
  ].filter(Boolean).length;
  return classes >= 2 && new Set(candidate).size >= 8;
}

function isSyntheticFixtureFile(relativePath) {
  return /^(tests|fixtures)\//.test(relativePath);
}

export function scanText(text, { genericRules = true } = {}) {
  const findings = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    for (const rule of LINE_RULES) {
      if (rule.pattern.test(line)) {
        findings.push({ rule: rule.id, line: index + 1 });
      }
    }
    if (!genericRules) {
      return;
    }
    const assignment = ASSIGNMENT_RULE.exec(line);
    if (assignment && isLikelyLiteralSecret(assignment[2])) {
      findings.push({ rule: 'secret-assignment', line: index + 1 });
    }
    const yaml = YAML_SECRET_RULE.exec(line);
    if (yaml && isLikelyLiteralSecret(yaml[2])) {
      findings.push({ rule: 'yaml-secret-value', line: index + 1 });
    }
    const url = CREDENTIAL_URL_RULE.exec(line);
    if (url && !isPlaceholder(url[1]) && url[1].length >= 8) {
      findings.push({ rule: 'credential-url', line: index + 1 });
    }
  });
  return findings;
}

function isProbablyBinary(bytes) {
  const limit = Math.min(bytes.length, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) {
      return true;
    }
  }
  return false;
}

function listGitFiles(rootDir, args) {
  const result = spawnSync('git', ['-C', rootDir, 'ls-files', '-z', ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  return result.stdout
    .split('\0')
    .filter(Boolean)
    .map((relative) => path.join(rootDir, relative));
}

function listTrackedFiles(rootDir) {
  return listGitFiles(rootDir, ['--cached']);
}

function listRepositoryFiles(rootDir) {
  return listGitFiles(rootDir, ['--cached', '--others', '--exclude-standard']);
}

function walkFiles(directory, result = []) {
  if (!fs.existsSync(directory)) {
    return result;
  }
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRECTORIES.has(entry.name)) {
        walkFiles(path.join(directory, entry.name), result);
      }
      continue;
    }
    if (entry.isFile()) {
      result.push(path.join(directory, entry.name));
    }
  }
  return result;
}

function listLogFiles(rootDir) {
  const logRoots = ['.data', 'docs/evidence', 'logs'];
  const result = [];
  for (const relative of logRoots) {
    const absolute = path.join(rootDir, relative);
    if (!fs.existsSync(absolute)) {
      continue;
    }
    for (const file of walkFiles(absolute)) {
      if (/\.(log|jsonl|trace|ndjson)$/i.test(file)) {
        result.push(file);
      }
    }
  }
  return result;
}

/**
 * `trackedOnly` restricts the scan to git index contents and disables local log discovery, so a
 * registered gate step can assert on deterministic repository content. It fails closed when the
 * index cannot be read instead of widening to the working tree. The dedicated `pnpm security:scan`
 * keeps the broader tracked+untracked+local-log scope.
 */
export function scanSecrets({ rootDir = process.cwd(), includeLogs = true, trackedOnly = false } = {}) {
  const tracked = listTrackedFiles(rootDir);
  const trackedSet = new Set((tracked ?? []).map((file) => path.resolve(file)));
  let candidates;
  if (trackedOnly) {
    if (tracked === null) {
      throw new Error(
        'trackedOnly secret scan requires a readable git index; refusing to widen to the working tree',
      );
    }
    candidates = tracked;
  } else {
    candidates = listRepositoryFiles(rootDir) ?? walkFiles(rootDir);
  }
  if (includeLogs && !trackedOnly) {
    candidates = candidates.concat(listLogFiles(rootDir));
  }

  const unique = [...new Set(candidates.map((file) => path.resolve(file)))].sort();
  const findings = [];
  let scanned = 0;
  let skipped = 0;

  for (const absolutePath of unique) {
    if (!absolutePath.startsWith(`${path.resolve(rootDir)}${path.sep}`)) {
      skipped += 1;
      continue;
    }
    if (EXCLUDED_FILE_NAMES.has(path.basename(absolutePath)) && !trackedSet.has(absolutePath)) {
      // Untracked local .env stores hold the operator's real credentials and are not repository
      // content. A .env that was force-added to the index is tracked and must be scanned.
      skipped += 1;
      continue;
    }
    let stats;
    try {
      stats = fs.statSync(absolutePath);
    } catch {
      skipped += 1;
      continue;
    }
    if (!stats.isFile() || stats.size === 0) {
      skipped += 1;
      continue;
    }
    if (stats.size > MAX_FILE_BYTES) {
      skipped += 1;
      continue;
    }
    const bytes = fs.readFileSync(absolutePath);
    if (isProbablyBinary(bytes)) {
      skipped += 1;
      continue;
    }
    scanned += 1;
    const relative = path.relative(rootDir, absolutePath);
    const text = bytes.toString('utf8');
    for (const finding of scanText(text, { genericRules: !isSyntheticFixtureFile(relative) })) {
      findings.push({
        file: relative,
        line: finding.line,
        rule: finding.rule,
      });
    }
  }

  return { ok: findings.length === 0, scanned, skipped, findings };
}

function parseArgs(argv) {
  const options = { rootDir: process.cwd(), includeLogs: true, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--root') {
      options.rootDir = path.resolve(argv[index + 1] ?? '');
      index += 1;
    } else if (argument === '--no-logs') {
      options.includeLogs = false;
    } else if (argument === '--json') {
      options.json = true;
    } else {
      throw new Error(`Unknown argument ${argument}`);
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = scanSecrets(options);

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!result.ok) {
    for (const finding of result.findings) {
      console.error(`${finding.file}:${finding.line}: ${finding.rule} -> [REDACTED]`);
    }
    console.error(
      `Secret scan failed with ${result.findings.length} finding(s) in ${result.scanned} scanned file(s); matched values were not printed.`,
    );
  } else {
    console.log(
      `Secret scan passed: ${result.scanned} file(s) scanned, 0 findings, ${result.skipped} binary/excluded/large file(s) skipped.`,
    );
    console.log(
      'This is a credential-pattern and canary scan, not proof that the repository contains no secret in any form.',
    );
  }

  if (!result.ok) {
    process.exitCode = 1;
  }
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
