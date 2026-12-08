import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadManifest } from '../../tools/lib/phase.mjs';

const ROOT = process.cwd();
const EVIDENCE_MAP = 'docs/LIVE_AI_EVIDENCE_MAP.md';
const LA_IDS = Array.from({ length: 16 }, (_, index) => `LA-${String(index + 1).padStart(2, '0')}`);
const TOUCHED_DOCS = [
  'README.md',
  'docs/LIVE_AI_EVIDENCE_MAP.md',
  'docs/AI_GATEWAY.md',
  'docs/ARCHITECTURE.md',
  'docs/ASSISTANT.md',
  'docs/CONTRACTS.md',
  'docs/COSTS.md',
  'docs/DEMO.md',
  'docs/DOCUMENTS.md',
  'docs/OPERATIONS.md',
  'docs/checkpoints/F68.md',
  'docs/checkpoints/F89.md',
  'docs/checkpoints/F90.md',
];
const REQUIREMENT_ROW_COUNT = 31;

function read(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function section(markdown: string, startHeading: string, endHeading: string): string {
  const start = markdown.indexOf(startHeading);
  const end = markdown.indexOf(endHeading, start + startHeading.length);
  if (start < 0 || end < 0) {
    throw new Error(`Missing section ${startHeading} or ${endHeading}`);
  }
  return markdown.slice(start, end);
}

function tableRows(markdown: string, startHeading: string, endHeading: string): string[][] {
  const lines = section(markdown, startHeading, endHeading)
    .split('\n')
    .filter((line) => line.trimStart().startsWith('|'));
  return lines.slice(2).map((line) =>
    line
      .trim()
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim()),
  );
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  let inFence = false;
  for (const line of markdown.split('\n')) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (match?.[1]) {
      slugs.add(slugify(match[1]));
    }
  }
  return slugs;
}

function markdownLinks(markdown: string): string[] {
  const links: string[] = [];
  let inFence = false;
  for (const line of markdown.split('\n')) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    for (const match of line.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      if (match[1]) {
        links.push(match[1]);
      }
    }
  }
  return links;
}

function normalizeRoute(route: string): string {
  return route
    .replace(/\{[^}]+\}/g, '{}')
    .replace(/:[A-Za-z0-9_]+/g, '{}')
    .replace(/\/+$/, '');
}

function trimRoute(raw: string): string {
  return raw.replace(/[.,;:)]+$/, '').replace(/\/+$/, '');
}

type DocumentedRoute = { method: string | null; path: string };

function documentedApiRoutes(markdown: string): DocumentedRoute[] {
  const routes = new Map<string, DocumentedRoute>();
  const remember = (route: DocumentedRoute): void => {
    routes.set(`${route.method ?? '*'}:${route.path}`, route);
  };
  for (const match of markdown.matchAll(
    /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/(?:[A-Za-z0-9_.{}:-]+\/?)+)/g,
  )) {
    const route = trimRoute(match[2] ?? '');
    if (route === '' || route.includes('...')) {
      continue;
    }
    remember({ method: (match[1] ?? '').toLowerCase(), path: route });
  }
  for (const match of markdown.matchAll(/(\/[A-Za-z0-9_.{}:-]+(?:\/[A-Za-z0-9_.{}:-]+)+)/g)) {
    const route = trimRoute(match[1] ?? '');
    if (route === '' || route.includes('...')) {
      continue;
    }
    if (!/[{]|(?:^|\/):[A-Za-z0-9_]/.test(route)) {
      continue;
    }
    // Two-segment paths with a parameter are UI pages (/cases/:id); API routes always
    // have at least three segments even without the /api/v1 prefix.
    if (route.split('/').filter(Boolean).length < 3) {
      continue;
    }
    remember({ method: null, path: route });
  }
  return [...routes.values()];
}

function registeredApiRoutes(): Map<string, Set<string>> {
  const routes = new Map<string, Set<string>>();
  const add = (route: string, method: string): void => {
    const normalized = normalizeRoute(route);
    const methods = routes.get(normalized) ?? new Set<string>();
    methods.add(method.toLowerCase());
    routes.set(normalized, methods);
  };

  const openapi = JSON.parse(read('docs/openapi.json')) as {
    paths: Record<string, Record<string, unknown>>;
  };
  for (const [route, operations] of Object.entries(openapi.paths)) {
    for (const method of Object.keys(operations)) {
      if (['get', 'post', 'put', 'patch', 'delete'].includes(method.toLowerCase())) {
        add(route, method);
      }
    }
  }

  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.spec.ts')) {
        continue;
      }
      const source = fs.readFileSync(absolute, 'utf8');
      const controller = /@Controller\('([^']*)'\)/.exec(source);
      if (!controller) {
        continue;
      }
      const prefix = controller[1] ?? '';
      for (const match of source.matchAll(
        /@(Get|Post|Put|Patch|Delete)\((?:'([^']*)')?\)/g,
      )) {
        add(`/${[prefix, match[2] ?? ''].filter(Boolean).join('/')}`, match[1] ?? 'get');
      }
    }
  };
  visit(path.join(ROOT, 'apps/api/src'));
  return routes;
}


describe('F90 documentation and evidence correction', () => {
  it('maps every audit finding and the exact original section 11.1 requirements with applied statuses', () => {
    const map = read(EVIDENCE_MAP);
    for (const id of LA_IDS) {
      expect(map, `missing ${id}`).toContain(`| ${id} `);
    }
    const laRows = tableRows(map, '## Audit findings', '## Original plan section 11.1');
    expect(laRows).toHaveLength(16);
    for (const row of laRows) {
      expect(row).toHaveLength(5);
      expect(row[2]).not.toBe('');
      expect(row[4]).toMatch(/PASS|NOT RUN|PARTIAL/);
    }
    const requirementRows = tableRows(
      map,
      '## Original plan section 11.1',
      '## Manual real-provider smoke',
    );
    expect(requirementRows).toHaveLength(REQUIREMENT_ROW_COUNT);
    for (const row of requirementRows) {
      expect(row).toHaveLength(5);
      expect(row[3]).not.toBe('');
      expect(row[4]).not.toBe('');
    }
    expect(requirementRows.some((row) => (row[4] ?? '').includes('PENDING USER'))).toBe(true);
    expect(map).toContain('SOFTWARE-PASS (fake HTTP)');
    expect(map).toContain('REPLAY-PASS');
    expect(map).toContain('Actual-provider smoke');
    expect(map).toContain('NOT RUN');
    expect(map).toContain('docs/checkpoints/F89.md');
    expect(read('docs/checkpoints/F90.md')).toContain('all 31 original section 11.1');
  });

  it('documents the fresh activation path, worker-only key and accurate maximum wording', () => {
    const readme = read('README.md');
    expect(readme).toContain('OPENROUTER_API_KEY');
    expect(readme).toContain('worker');
    expect(readme).toContain('/admin/models');
    expect(readme).toContain('200000');
    expect(readme).toContain('150000');
    expect(readme).toContain('30000');
    expect(readme).toContain('500000');
    expect(readme).toContain('maximum no higher than the operation ceiling');
    expect(readme).not.toContain('caller-lowered maximum');
    expect(readme).toContain('LIVE_AI_EVIDENCE_MAP.md');
    expect(readme).not.toContain('Every demo path is replay-only');

    const demo = read('docs/DEMO.md');
    expect(demo).not.toContain('USD 5.00 hard ceiling');
    expect(demo).not.toContain('Live launch is disabled');
    expect(demo).not.toContain('live mode is disabled');
    expect(demo).not.toContain('caller-lowered maximum');
    expect(demo).toContain('maximum no higher than the operation');
    expect(demo).toContain('200000');
    expect(demo).toContain('150000');
    expect(demo).toContain('500000');

    const operations = read('docs/OPERATIONS.md');
    expect(operations).toContain('OPENROUTER_API_KEY');
    expect(operations).toContain('only to the');
    expect(operations).toContain('typed failure and never selects replay');
    expect(operations).toContain('30000');

    const costs = read('docs/COSTS.md');
    expect(costs).toContain('supply workflow run');
    expect(costs).toContain('reconciliation / customer workflow run');
    expect(costs).toContain('30,000');
    expect(costs).toContain('500,000');
    expect(costs).toContain('never a workflow or demo-launch cap');
    expect(read('docs/ASSISTANT.md')).not.toContain('caller-lowered maximum');

    const upload = read('apps/web/src/features/documents/upload.tsx');
    expect(upload).toContain('Deterministic parsing runs in the background');
    expect(upload).toContain('explicit admitted operation');
    expect(upload).not.toContain('extractor and structured extraction run in the background');
  });

  it('keeps live software, real smoke and quality boundaries separate across feature docs', () => {
    const gateway = read('docs/AI_GATEWAY.md');
    expect(gateway).toContain('Controlled Provider Gate (F89)');
    expect(gateway).toContain('NOT RUN');
    expect(gateway).toContain('tests/e2e/f89-provider-gate.spec.ts');
    expect(gateway).not.toContain('F89 browser-to-provider gate is implemented');
    expect(read('docs/DOCUMENTS.md')).toContain('Standalone document AI (F85)');
    expect(read('docs/DOCUMENTS.md')).toContain('50000 micro-USD');
    expect(read('docs/KNOWLEDGE.md')).toContain('explicit indexing/rebuild control');
    expect(read('docs/ASSISTANT.md')).toContain('explicit Replay/Live mode');
    expect(read('docs/EVALUATION.md')).toContain('communication-only probe');
    expect(read('docs/EVALUATION.md')).toContain('NOT RUN');
    expect(read('docs/ARCHITECTURE.md')).toContain('explicit per-operation');
    expect(read('docs/ARCHITECTURE.md')).toContain('LIVE_AI_EVIDENCE_MAP.md');
    expect(read('docs/checkpoints/F89.md')).toContain('G17');
  });

  it('collects prefix-less route mentions and compares documented methods with registered ones', () => {
    const documented = documentedApiRoutes('`POST /admin/models/{id}/lifecycle`');
    expect(documented).toContainEqual({
      method: 'post',
      path: '/admin/models/{id}/lifecycle',
    });
    const registered = registeredApiRoutes();
    const normalized = normalizeRoute('/admin/models/{id}/lifecycle');
    expect(registered.has(normalized)).toBe(false);
    expect([...registered.keys()].some((route) => route.endsWith(normalized))).toBe(true);
    expect(registered.get('/api/v1/admin/models/{}/lifecycle')).toContain('post');
  });

  it('validates local links, anchors, API routes, pnpm scripts and operation ceilings against their sources', () => {
    const routes = registeredApiRoutes();
    const packageJson = JSON.parse(read('package.json')) as {
      scripts: Record<string, string>;
    };
    const execution = read('packages/contracts/src/execution.ts');
    const ceilings: Record<string, string> = {
      supply: '200000',
      reconciliation: '150000',
      customer: '150000',
      document: '50000',
      assistant: '50000',
      briefing: '30000',
      indexing: '500000',
    };

    for (const [kind, cap] of Object.entries(ceilings)) {
      expect(execution, `execution ceiling ${kind}`).toContain(`${kind}: '${cap}'`);
    }

    for (const document of TOUCHED_DOCS) {
      const markdown = read(document);
      const base = path.dirname(path.join(ROOT, document));

      for (const target of markdownLinks(markdown)) {
        if (/^(?:https?:|mailto:)/.test(target)) {
          continue;
        }
        const [relative = '', anchor] = target.split('#');
        const resolved = relative === '' ? path.join(ROOT, document) : path.resolve(base, relative);
        expect(fs.existsSync(resolved), `${document}: missing link target ${target}`).toBe(true);
        if (anchor !== undefined && anchor !== '' && resolved.endsWith('.md')) {
          expect(
            headingSlugs(fs.readFileSync(resolved, 'utf8')),
            `${document}: missing anchor #${anchor}`,
          ).toContain(anchor);
        }
      }

      for (const route of documentedApiRoutes(markdown)) {
        const normalized = normalizeRoute(route.path);
        const productApi =
          normalized.startsWith('/api/') ||
          normalized.startsWith('/health') ||
          [...routes.keys()].some((registered) => registered.endsWith(normalized));
        if (!productApi) {
          // External provider paths in the controlled-fake checkpoint (for example
          // /models/{model}/endpoints) are not part of this API surface.
          continue;
        }
        expect(routes.has(normalized), `${document}: unregistered API route ${route.path}`).toBe(
          true,
        );
        if (route.method !== null) {
          expect(
            [...(routes.get(normalized) ?? [])],
            `${document}: ${route.method.toUpperCase()} is not registered for ${route.path}`,
          ).toContain(route.method);
        }
      }

      for (const match of markdown.matchAll(/\bpnpm\s+([a-z][a-z0-9:-]*)/g)) {
        const command = match[1] ?? '';
        if (
          ['add', 'create', 'dlx', 'exec', 'install', 'run', 'update', 'why', 'workspace'].includes(
            command,
          )
        ) {
          continue;
        }
        expect(packageJson.scripts, `${document}: unknown pnpm script ${command}`).toHaveProperty(
          command,
        );
      }
    }
  });

  it('registers F90 in the phase manifest and keeps secrets out of documentation', () => {
    const loaded = loadManifest(path.resolve('tools/phase-checks.json'));
    const stages = loaded.manifest.stages as Array<{
      id: string;
      dependencies: string[];
      artifacts: Array<{ path: string }>;
    }>;
    const stage = stages.find((entry) => entry.id === 'F90');
    expect(stage).toBeDefined();
    expect(stage?.dependencies).toContain('F89');
    expect(stage?.artifacts.map((artifact) => artifact.path)).toContain(EVIDENCE_MAP);

    const documents = [
      'README.md',
      EVIDENCE_MAP,
      'docs/DEMO.md',
      'docs/OPERATIONS.md',
      'docs/COSTS.md',
      'docs/AI_GATEWAY.md',
      'docs/DOCUMENTS.md',
      'docs/KNOWLEDGE.md',
      'docs/ASSISTANT.md',
      'docs/EVALUATION.md',
      'docs/checkpoints/F89.md',
      'apps/web/src/features/documents/upload.tsx',
    ].map((file) => read(file));
    for (const document of documents) {
      expect(document).not.toMatch(/\bsk-or-[A-Za-z0-9]/);
      expect(document).not.toMatch(/\beyJ[A-Za-z0-9_-]{10,}\./);
      const assignments = [...document.matchAll(/OPENROUTER_API_KEY=([^\s`]*)/g)]
        .map((match) => match[1] ?? '')
        .filter((value) => /^[A-Za-z0-9_-]{20,}$/.test(value));
      expect(assignments).toEqual([]);
    }
  });
});
