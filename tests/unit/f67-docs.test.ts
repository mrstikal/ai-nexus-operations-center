import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const PORTFOLIO_DOCS = [
  'README.md',
  'docs/ARCHITECTURE.md',
  'docs/DEMO.md',
  'docs/EVALUATION.md',
  'docs/COSTS.md',
  'docs/SECURITY.md',
  'docs/OPERATIONS.md',
  'docs/DEVELOPMENT.md',
];
const ADR_FILES = [
  'docs/adr/001-workspace.md',
  'docs/adr/002-data-ownership.md',
  'docs/adr/003-workflow-engine.md',
  'docs/adr/004-transport-roles.md',
  'docs/adr/005-tools-vs-privileged-commands.md',
  'docs/adr/006-document-isolation.md',
  'docs/adr/006-durable-events.md',
  'docs/adr/007-lexical-hybrid-retrieval.md',
  'docs/adr/008-db-trace-and-otel.md',
  'docs/adr/009-closed-ui-descriptors.md',
  'docs/adr/010-shared-live-replay-gateway.md',
  'docs/adr/011-sandbox-isolation.md',
  'docs/adr/012-license-and-distribution.md',
];

function read(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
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

function localLinks(markdown: string): string[] {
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
    const pattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(line)) !== null) {
      const target = (match[1] ?? '').trim().split(/\s+/)[0] ?? '';
      if (target !== '') {
        links.push(target);
      }
    }
  }
  return links;
}

function markdownFiles(directory: string, result: string[] = []): string[] {
  if (!fs.existsSync(directory)) {
    return result;
  }
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      markdownFiles(absolute, result);
    } else if (entry.name.endsWith('.md')) {
      result.push(absolute);
    }
  }
  return result;
}

function assertMermaidBlock(block: string): void {
  const lines = block.split('\n').map((line) => line.trim());
  const declaration = lines[0] ?? '';
  if (!/^(graph|sequenceDiagram)\b/.test(declaration)) {
    throw new Error(`Mermaid block has an unknown declaration: ${declaration}`);
  }
  if (block.includes('\t')) {
    throw new Error('Mermaid block contains a tab');
  }
  const count = (character: string): number => block.split(character).length - 1;
  for (const [open, close] of [
    ['[', ']'],
    ['(', ')'],
    ['{', '}'],
  ] as const) {
    if (count(open) !== count(close)) {
      throw new Error(`Mermaid block has unbalanced ${open}${close} brackets`);
    }
  }
  if (count('"') % 2 !== 0) {
    throw new Error('Mermaid block has an unterminated quoted label');
  }
  if (count('|') % 2 !== 0) {
    throw new Error('Mermaid block has an unterminated edge label');
  }

  if (/^graph\b/.test(declaration)) {
    const arrows = ['-->>', '--x', '--)', '-->', '---', '-.->', '==>', '--o'];
    const declarations = /^(subgraph|end\b|direction\b|classDef\b|class\b|style\b|click\b|linkStyle\b|%%|#)/;
    const node = /^[A-Za-z0-9_.:-]+(\[.*\]|\(.*\)|\{.*\})?\s*;?$/;
    for (const line of lines.slice(1)) {
      if (line === '' || declarations.test(line)) {
        continue;
      }
      const arrow = arrows.find((candidate) => line.includes(candidate));
      if (arrow === undefined) {
        if (!node.test(line)) {
          throw new Error(`Invalid Mermaid graph statement: ${line}`);
        }
        continue;
      }
      const parts = line.split(arrow);
      const left = (parts[0] ?? '').replace(/\|[^|]*\|/g, '').trim();
      let right = parts.slice(1).join(arrow).trim();
      right = right.replace(/^\|[^|]*\|\s*/, '').trim();
      if (left === '' || right === '' || !node.test(right)) {
        throw new Error(`Invalid Mermaid graph edge: ${line}`);
      }
    }
    return;
  }

  const sequenceKeywords =
    /^(participant|actor|note\b|loop\b|alt\b|else\b|opt\b|par\b|critical\b|break\b|rect\b|end\b|activate\b|deactivate\b|autonumber\b|box\b|%%|#)/;
  const message =
    /^[A-Za-z][\w-]*\s*(?:-->>|->>|-->|->|--x|-x|--\)|-\))\s*[A-Za-z][\w-]*\s*:\s*\S+/;
  for (const line of lines.slice(1)) {
    if (line === '' || sequenceKeywords.test(line) || message.test(line)) {
      continue;
    }
    throw new Error(`Invalid Mermaid sequence statement: ${line}`);
  }
}

function mermaidBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  const lines = markdown.split('\n');
  let current: string[] | null = null;
  for (const line of lines) {
    const fence = line.trimStart();
    if (!current && fence.startsWith('```mermaid')) {
      current = [];
      continue;
    }
    if (current && fence.startsWith('```')) {
      blocks.push(current.join('\n').trim());
      current = null;
      continue;
    }
    if (current) {
      current.push(line);
    }
  }
  return blocks.filter((block) => block !== '');
}

describe('F67 portfolio documentation', () => {
  it('has every required portfolio document and ADR with content', () => {
    for (const file of [...PORTFOLIO_DOCS, ...ADR_FILES, 'THIRD_PARTY_NOTICES.md', 'LICENSE']) {
      const absolute = path.join(ROOT, file);
      expect(fs.existsSync(absolute), `${file} exists`).toBe(true);
      expect(fs.statSync(absolute).size, `${file} is not empty`).toBeGreaterThan(0);
    }
  });

  it('has resolvable local links, anchors and images across README and docs', () => {
    const problems: string[] = [];
    for (const file of markdownFiles(path.join(ROOT, 'docs'))) {
      const relative = path.relative(ROOT, file);
      const markdown = fs.readFileSync(file, 'utf8');
      for (const target of localLinks(`${markdown}\n${relative === 'README.md' ? '' : ''}`)) {
        if (
          target === '' ||
          /^[a-z][a-z0-9+.-]*:/i.test(target) ||
          target.startsWith('//')
        ) {
          continue;
        }
        if (target.startsWith('#')) {
          if (!headingSlugs(markdown).has(decodeURIComponent(target.slice(1)))) {
            problems.push(`${relative}: missing heading ${target}`);
          }
          continue;
        }
        const [rawPath, rawAnchor] = target.split('#');
        const decodedPath = decodeURIComponent(rawPath ?? '');
        const absoluteTarget = path.resolve(path.dirname(file), decodedPath);
        if (!absoluteTarget.startsWith(ROOT)) {
          problems.push(`${relative}: link escapes the repository ${target}`);
          continue;
        }
        if (!fs.existsSync(absoluteTarget)) {
          problems.push(`${relative}: missing link target ${target}`);
          continue;
        }
        if (rawAnchor && absoluteTarget.endsWith('.md')) {
          if (!headingSlugs(fs.readFileSync(absoluteTarget, 'utf8')).has(decodeURIComponent(rawAnchor))) {
            problems.push(`${relative}: missing anchor #${rawAnchor} in ${decodedPath}`);
          }
        }
      }
    }
    const readme = read('README.md');
    for (const target of localLinks(readme)) {
      if (target === '' || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) {
        continue;
      }
      if (target.startsWith('#')) {
        if (!headingSlugs(readme).has(decodeURIComponent(target.slice(1)))) {
          problems.push(`README.md: missing heading ${target}`);
        }
        continue;
      }
      const [rawPath, rawAnchor] = target.split('#');
      const decodedPath = decodeURIComponent(rawPath ?? '');
      const absoluteTarget = path.resolve(ROOT, decodedPath);
      if (!fs.existsSync(absoluteTarget)) {
        problems.push(`README.md: missing link target ${target}`);
        continue;
      }
      if (rawAnchor && absoluteTarget.endsWith('.md')) {
        if (!headingSlugs(fs.readFileSync(absoluteTarget, 'utf8')).has(decodeURIComponent(rawAnchor))) {
          problems.push(`README.md: missing anchor #${rawAnchor} in ${decodedPath}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('does not depend on ignored project memory or generated evidence history', () => {
    for (const file of ['README.md', 'docs/ARCHITECTURE.md', 'docs/DEMO.md', 'docs/OPERATIONS.md', 'docs/DEVELOPMENT.md']) {
      const markdown = read(file);
      expect(markdown, `${file} must not link agent memory`).not.toMatch(/agent-memory\//);
      expect(markdown, `${file} must not link the ignored progress log`).not.toMatch(/PROGRESS\.md/);
    }
  });

  it('documents only commands and tool paths that exist', () => {
    const scripts = JSON.parse(read('package.json')).scripts as Record<string, string>;
    const problems: string[] = [];
    for (const file of PORTFOLIO_DOCS) {
      const markdown = read(file);
      const commandPattern = /^\s*(?:\$ )?pnpm\s+([a-z][a-z0-9:_-]*)/gm;
      let match: RegExpExecArray | null;
      while ((match = commandPattern.exec(markdown)) !== null) {
        const script = match[1];
        if (script === undefined) {
          continue;
        }
        if (!['install', 'exec', 'audit'].includes(script) && scripts[script] === undefined) {
          problems.push(`${file}: pnpm script "${script}" is not in package.json`);
        }
      }
      const toolPattern = /node\s+(tools\/[a-zA-Z0-9/_-]+\.mjs)/g;
      while ((match = toolPattern.exec(markdown)) !== null) {
        if (!fs.existsSync(path.join(ROOT, match[1] ?? ''))) {
          problems.push(`${file}: tools path ${match[1]} is missing`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('keeps documented API routes and schema objects aligned with the generated contracts', () => {
    const openapi = JSON.parse(read('docs/openapi.json')) as { paths: Record<string, unknown> };
    const paths = Object.keys(openapi.paths);
    const documentedRoutes = [
      '/api/v1/auth/csrf',
      '/api/v1/cases',
      '/api/v1/demo/scenarios',
      '/api/v1/demo/reset',
      '/api/v1/approvals',
      '/api/v1/documents',
      '/api/v1/knowledge/search',
      '/api/v1/admin/storage',
    ];
    for (const route of documentedRoutes) {
      const known = paths.some(
        (template) => template === route || template.startsWith(`${route}/{`),
      );
      expect(known, `${route} is present in docs/openapi.json`).toBe(true);
    }

    const migrations = fs
      .readdirSync(path.join(ROOT, 'packages/db/migrations'))
      .filter((name) => name.endsWith('.sql'))
      .map((name) => read(`packages/db/migrations/${name}`))
      .join('\n');
    for (const table of [
      'nexus.cases',
      'nexus.evidence',
      'nexus.action_proposals',
      'nexus.workflow_runs',
      'nexus.action_execution_receipts',
      'nexus.knowledge_documents',
    ]) {
      expect(migrations, `migration defines ${table}`).toContain(`CREATE TABLE ${table}`);
    }
  });

  it('contains no credential-looking secret in the portfolio documents', () => {
    const forbidden = [
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
      /\bAKIA[0-9A-Z]{16}\b/,
      /\bsk-[A-Za-z0-9]{20,}\b/,
      /OPENROUTER_API_KEY\s*=\s*[A-Za-z0-9_-]{16,}/,
      /POSTGRES_(?:SUPERUSER_)?PASSWORD\s*=\s*(?!replace-with|REDACTED|\[REDACTED\])[A-Za-z0-9+/=_-]{16,}/,
    ];
    for (const file of PORTFOLIO_DOCS) {
      const markdown = read(file);
      for (const pattern of forbidden) {
        expect(pattern.test(markdown), `${file} matches ${pattern}`).toBe(false);
      }
    }
  });

  it('covers the required topics and valid Mermaid diagrams', () => {
    const readme = read('README.md');
    for (const required of [
      '60-second overview',
      'business',
      'replay',
      'approval',
      'evidence',
      'NOT RUN',
      'docker compose',
      'THIRD_PARTY_NOTICES',
      'MPL-2.0',
    ]) {
      expect(readme.toLowerCase(), `README mentions ${required}`).toContain(required.toLowerCase());
    }
    expect(readme.toLowerCase()).toContain('five-minute scenario guide');
    expect(read('docs/DEMO.md')).toContain('Five-minute review path');

    const architecture = read('docs/ARCHITECTURE.md');
    for (const required of ['outbox', 'partial', 'approval', 'extractor', 'decision']) {
      expect(architecture.toLowerCase(), `ARCHITECTURE mentions ${required}`).toContain(required);
    }
    const blocks = mermaidBlocks(architecture);
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    for (const block of blocks) {
      expect(block.split('\n')[0]).toMatch(/^(graph|sequenceDiagram)\b/);
      assertMermaidBlock(block);
    }
    const readmeBlocks = mermaidBlocks(readme);
    expect(readmeBlocks.length).toBeGreaterThanOrEqual(1);
    for (const block of readmeBlocks) {
      expect(block.split('\n')[0]).toMatch(/^(graph|sequenceDiagram)\b/);
      assertMermaidBlock(block);
    }
    // The validator must reject a malformed body, not just a malformed declaration.
    expect(() => assertMermaidBlock('graph TD\n  A -->')).toThrow();
    expect(() => assertMermaidBlock('sequenceDiagram\n  A->>B')).toThrow();
  });

  it('documents a quick-start recipe backed by the F66 packaged evidence', () => {
    const readme = read('README.md');
    expect(readme).toContain('pnpm doctor');
    expect(readme).toContain('--profile app');
    expect(readme).toContain('docs/OPERATIONS.md');
    expect(read('docs/OPERATIONS.md')).toContain('F66 clean local packaging and onboarding');
    const cleanStart = read('tests/integration/f66-clean-start.test.ts');
    const composeHelper = read('tests/helpers/f66-compose.ts');
    expect(composeHelper).toContain("'--profile', 'app'");
    expect(cleanStart).toContain('waiting_approval');
    const restore = read('tests/integration/f66-restore.test.ts');
    expect(restore).toContain('pg_dump');
    expect(restore).toContain('sha256');
  });
});
