import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * F64 image and container inventory.
 *
 * The scan is deliberately configuration-based: it proves which images the repository declares,
 * that every external image is digest-pinned and recorded in infra/versions.json, that no
 * Dockerfile or Compose service bakes a literal credential, and (when Docker is available) that
 * no locally built runtime image carries a secret-like environment value.
 *
 * It is not a CVE scanner and does not claim that the images contain no vulnerabilities.
 */

const COMPOSE_FILES = [
  'infra/compose.yaml',
  'infra/compose.dev.yaml',
  'infra/compose.test.yaml',
  'infra/compose.migrate.yaml',
  'infra/telemetry/compose.yaml',
];
const DOCKERFILE_GLOB_DIR = 'infra';
const SECRET_ENV_PATTERN = /(PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL)/i;

function isSecretEnvName(name) {
  return SECRET_ENV_PATTERN.test(name) || /(^|_)PASS(_|$)/i.test(name);
}
const PLACEHOLDER_PATTERN =
  /(\$\{|\$[A-Z_]|replace-with|changeme|change-me|example|dummy|sample|<[^>]+>|\*\*\*|\.\.\.|\[REDACTED\]|canary|placeholder)/i;
const LOCAL_IMAGE_PREFIX = 'nexus-';

export function parseImageReference(reference) {
  const value = reference.trim();
  const digestIndex = value.indexOf('@sha256:');
  if (digestIndex >= 0) {
    return {
      repository: value.slice(0, digestIndex),
      digest: value.slice(digestIndex + 1),
      tag: value.slice(0, digestIndex),
    };
  }
  const lastSlash = value.lastIndexOf('/');
  const lastColon = value.lastIndexOf(':');
  if (lastColon > lastSlash) {
    return { repository: value.slice(0, lastColon), tag: value, digest: '' };
  }
  return { repository: value, tag: value, digest: '' };
}

function listComposeServices(lines) {
  const services = [];
  let inServices = false;
  let current = null;
  for (const rawLine of lines) {
    if (/^services:\s*$/.test(rawLine)) {
      inServices = true;
      continue;
    }
    if (inServices && /^[A-Za-z0-9_.-]+:\s*$/.test(rawLine)) {
      inServices = false;
      current = null;
      continue;
    }
    if (!inServices) {
      continue;
    }
    const serviceMatch = rawLine.match(/^ {2}([A-Za-z0-9_.-]+):\s*$/);
    if (serviceMatch) {
      current = { name: serviceMatch[1], image: null, hasBuild: false };
      services.push(current);
      continue;
    }
    if (!current) {
      continue;
    }
    const imageMatch = rawLine.match(/^ {4}image:\s*(\S+)\s*$/);
    if (imageMatch) {
      current.image = imageMatch[1].replace(/^["']|["']$/g, '');
      continue;
    }
    if (/^ {4}build:\s*(.*)$/.test(rawLine)) {
      current.hasBuild = true;
    }
  }
  return services;
}

function readIfExists(absolutePath) {
  return fs.existsSync(absolutePath) ? fs.readFileSync(absolutePath, 'utf8') : '';
}

export function analyzeDockerfile(file, text) {
  const problems = [];
  const observations = [];
  const froms = [];
  const stageAliases = new Set();
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    const fromMatch = line.match(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i);
    if (fromMatch) {
      const reference = fromMatch[1];
      const alias = fromMatch[2];
      if (stageAliases.has(reference.toLowerCase()) || reference.toLowerCase() === 'scratch') {
        froms.push({ reference, internal: true });
      } else {
        const parsed = parseImageReference(reference);
        froms.push({ reference, internal: false, digest: parsed.digest });
        if (!parsed.digest) {
          problems.push(`${file}:${index + 1}: base image ${reference} is not digest-pinned`);
        }
      }
      if (alias) {
        stageAliases.add(alias.toLowerCase());
      }
      return;
    }
    const envMatch = line.match(/^\s*(ENV|ARG)\s+([A-Za-z0-9_]+)(?:=|\s+)(.*)$/i);
    if (envMatch) {
      const [, kind, name, rawValue] = envMatch;
      const value = rawValue.trim().replace(/^["']|["']$/g, '');
      if (isSecretEnvName(name)) {
        if (value === '') {
          observations.push(`${file}:${index + 1}: ${kind} ${name} has no default value`);
        } else if (!PLACEHOLDER_PATTERN.test(value) && !/^\$\{?[A-Za-z0-9_]+/.test(value)) {
          problems.push(`${file}:${index + 1}: ${kind} ${name} bakes a literal credential into the image`);
        }
      }
      return;
    }
    const copyMatch = line.match(/^\s*(COPY|ADD)\s+(.+)$/i);
    if (copyMatch && /(^|\s|["'])(\.env(\.|$|\s|["']))/i.test(copyMatch[2])) {
      problems.push(`${file}:${index + 1}: ${copyMatch[1]} includes an .env file`);
    }
  });
  return { problems, observations, froms };
}

export function analyzeComposeServiceSecrets(file, text) {
  const problems = [];
  const observations = [];
  const lines = text.split('\n');
  let inEnvironment = false;
  let environmentIndent = 0;
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    const environmentMatch = line.match(/^(\s*)environment:\s*(.*)$/);
    if (environmentMatch) {
      const inline = environmentMatch[2].trim();
      inEnvironment = inline === '';
      environmentIndent = environmentMatch[1].length;
      if (inline.startsWith('[') && inline.endsWith(']')) {
        for (const item of inline.slice(1, -1).split(',')) {
          const value = item.trim().replace(/^["']|["']$/g, '');
          const [name, raw] = value.split('=');
          if (name && raw !== undefined && isSecretEnvName(name) && !PLACEHOLDER_PATTERN.test(raw)) {
            problems.push(`${file}:${index + 1}: service environment bakes a literal credential for ${name}`);
          }
        }
      }
      return;
    }
    if (!inEnvironment) {
      return;
    }
    const indent = line.length - line.trimStart().length;
    if (trimmed !== '' && indent <= environmentIndent) {
      inEnvironment = false;
      return;
    }
    const listMatch = trimmed.match(/^-\s*([A-Za-z0-9_]+)=(.*)$/);
    if (listMatch) {
      const [, name, raw] = listMatch;
      if (isSecretEnvName(name) && raw !== '' && !PLACEHOLDER_PATTERN.test(raw)) {
        problems.push(`${file}:${index + 1}: service environment bakes a literal credential for ${name}`);
      }
      return;
    }
    const mapMatch = trimmed.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (mapMatch) {
      const [, name, raw] = mapMatch;
      const value = raw.replace(/^["']|["']$/g, '');
      if (isSecretEnvName(name)) {
        if (value === '') {
          observations.push(`${file}:${index + 1}: service forwards ${name} from the environment`);
        } else if (value.startsWith('${') || PLACEHOLDER_PATTERN.test(value)) {
          observations.push(`${file}:${index + 1}: service forwards ${name} through variable interpolation`);
        } else {
          problems.push(`${file}:${index + 1}: service environment bakes a literal credential for ${name}`);
        }
      }
    }
  });
  return { problems, observations };
}

function inspectImage(tag) {
  const result = spawnSync('docker', ['image', 'inspect', tag], { encoding: 'utf8', timeout: 20_000 });
  if (result.error || result.status !== 0) {
    return { present: false };
  }
  try {
    const parsed = JSON.parse(result.stdout);
    const image = Array.isArray(parsed) ? parsed[0] : parsed;
    return { present: true, image };
  } catch {
    return { present: false };
  }
}

export function scanImages({ rootDir = process.cwd(), runDocker = true, dockerInspector = inspectImage } = {}) {
  const problems = [];
  const observations = [];
  const inventory = {
    composeServices: [],
    externalImages: [],
    localImages: [],
    baseImages: [],
    dockerInspected: [],
    dockerNotPresent: [],
  };

  const versionsPath = path.join(rootDir, 'infra/versions.json');
  let versions = {};
  if (!fs.existsSync(versionsPath)) {
    problems.push('infra/versions.json is missing');
  } else {
    try {
      versions = JSON.parse(fs.readFileSync(versionsPath, 'utf8'));
    } catch {
      problems.push('infra/versions.json is not valid JSON');
    }
  }

  const infraCorpus = [];
  const composeServices = new Map();
  for (const relative of COMPOSE_FILES) {
    const absolutePath = path.join(rootDir, relative);
    if (!fs.existsSync(absolutePath)) {
      continue;
    }
    const text = fs.readFileSync(absolutePath, 'utf8');
    infraCorpus.push(text);
    const secretAnalysis = analyzeComposeServiceSecrets(relative, text);
    problems.push(...secretAnalysis.problems);
    observations.push(...secretAnalysis.observations);
    for (const service of listComposeServices(text.split('\n'))) {
      const existing = composeServices.get(service.name) ?? {
        name: service.name,
        image: null,
        hasBuild: false,
      };
      existing.hasBuild = existing.hasBuild || service.hasBuild;
      existing.image = service.image ?? existing.image;
      composeServices.set(service.name, existing);
    }
  }

  const dockerfiles = [];
  const infraDir = path.join(rootDir, DOCKERFILE_GLOB_DIR);
  if (fs.existsSync(infraDir)) {
    for (const entry of fs.readdirSync(infraDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.startsWith('Dockerfile.')) {
        const relative = `${DOCKERFILE_GLOB_DIR}/${entry.name}`;
        const text = readIfExists(path.join(infraDir, entry.name));
        infraCorpus.push(text);
        dockerfiles.push({ relative, text });
      }
    }
  }

  const dockerIgnore = readIfExists(path.join(rootDir, '.dockerignore'));
  if (!dockerIgnore) {
    problems.push('.dockerignore is missing');
  } else {
    for (const required of ['.env', '.env.*', '.git', 'node_modules', 'agent-memory']) {
      if (!dockerIgnore.split('\n').some((line) => line.trim() === required)) {
        problems.push(`.dockerignore does not exclude ${required} from the build context`);
      }
    }
  }

  const declaredPins = new Map();
  for (const [name, entry] of Object.entries(versions)) {
    if (!entry || typeof entry.tag !== 'string' || typeof entry.digest !== 'string') {
      problems.push(`infra/versions.json entry ${name} is incomplete`);
      continue;
    }
    declaredPins.set(entry.digest, entry);
    if (!infraCorpus.some((text) => text.includes(entry.digest))) {
      problems.push(`No infra file references the pinned digest for ${entry.tag}`);
    }
  }

  for (const service of composeServices.values()) {
    inventory.composeServices.push(service.name);
    if (!service.image) {
      continue;
    }
    if (/\$\{/.test(service.image)) {
      problems.push(`Compose service ${service.name} uses an interpolated image reference ${service.image}`);
      continue;
    }
    const parsed = parseImageReference(service.image);
    if (service.hasBuild || service.image.startsWith(LOCAL_IMAGE_PREFIX)) {
      if (!service.hasBuild) {
        problems.push(`Local image ${service.image} has no build definition in the Compose files`);
      }
      inventory.localImages.push(service.image);
      continue;
    }
    inventory.externalImages.push(service.image);
    if (!parsed.digest) {
      problems.push(`Compose image ${service.image} is not digest-pinned`);
      continue;
    }
    if (!declaredPins.has(parsed.digest)) {
      problems.push(`Compose image ${service.image} is not recorded in infra/versions.json`);
    }
  }

  for (const dockerfile of dockerfiles) {
    const analysis = analyzeDockerfile(dockerfile.relative, dockerfile.text);
    problems.push(...analysis.problems);
    observations.push(...analysis.observations);
    for (const from of analysis.froms) {
      if (from.internal) {
        continue;
      }
      inventory.baseImages.push(from.reference);
      const parsed = parseImageReference(from.reference);
      if (parsed.digest && !declaredPins.has(parsed.digest)) {
        problems.push(`${dockerfile.relative}: base image ${from.reference} is not recorded in infra/versions.json`);
      }
    }
  }

  const imagesToInspect = [...new Set([...inventory.localImages, ...Object.values(versions).map((entry) => entry?.tag).filter(Boolean)])];
  if (runDocker) {
    for (const tag of imagesToInspect) {
      const inspection = dockerInspector(tag);
      if (!inspection.present) {
        inventory.dockerNotPresent.push(tag);
        continue;
      }
      inventory.dockerInspected.push(tag);
      const config = inspection.image?.Config ?? {};
      const envEntries = Array.isArray(config.Env) ? config.Env : [];
      for (const entry of envEntries) {
        const separator = entry.indexOf('=');
        const name = separator === -1 ? entry : entry.slice(0, separator);
        const value = separator === -1 ? '' : entry.slice(separator + 1);
        if (
          isSecretEnvName(name) &&
          !/^NEXUS_[A-Z0-9_]*_BIN$/i.test(name) &&
          value !== '' &&
          !PLACEHOLDER_PATTERN.test(value)
        ) {
          problems.push(`Image ${tag} bakes a literal credential environment variable ${name}`);
        }
      }
    }
  } else {
    observations.push('Docker image inspection skipped by request; static configuration only.');
  }

  return { ok: problems.length === 0, problems, observations, inventory };
}

function parseArgs(argv) {
  const options = { rootDir: process.cwd(), runDocker: true, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--root') {
      options.rootDir = path.resolve(argv[index + 1] ?? '');
      index += 1;
    } else if (argument === '--no-docker') {
      options.runDocker = false;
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
  const result = scanImages(options);

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const observation of result.observations) {
      console.log(`observation: ${observation}`);
    }
    if (!result.ok) {
      for (const problem of result.problems) {
        console.error(problem);
      }
      console.error(`Image inventory scan failed with ${result.problems.length} problem(s).`);
    } else {
      console.log(
        `Image inventory scan passed: ${result.inventory.externalImages.length} external image(s), ${result.inventory.localImages.length} local build image(s), ${result.inventory.baseImages.length} Dockerfile base reference(s).`,
      );
      console.log(
        `Docker inspection: ${result.inventory.dockerInspected.length} image(s) inspected, ${result.inventory.dockerNotPresent.length} not present locally.`,
      );
      console.log(
        'This scan checks image pinning and secret exposure in configuration; it is not a vulnerability database and does not claim zero CVEs.',
      );
    }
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
