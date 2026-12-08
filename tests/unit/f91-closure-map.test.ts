import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadManifest } from '../../tools/lib/phase.mjs';

const ROOT = process.cwd();
const CHECKPOINT = 'docs/checkpoints/F91.md';
const LA_IDS = Array.from({ length: 16 }, (_, index) => `LA-${String(index + 1).padStart(2, '0')}`);

interface StageEntry {
  readonly id: string;
  readonly checkpoint: boolean;
  readonly dependencies: string[];
  readonly artifacts: Array<{ path: string }>;
}

function read(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function referencedPaths(markdown: string): string[] {
  const paths = new Set<string>();
  for (const match of markdown.matchAll(/`([^`]+)`/g)) {
    const value = (match[1] ?? '').trim().replace(/[),.;:]+$/, '');
    if (value === '' || value.includes(' ')) {
      continue;
    }
    if (/^(?:tests|docs|tools|packages|apps|fixtures|infra)\//.test(value)) {
      paths.add(value);
    }
  }
  return [...paths];
}

describe('F91 independent final closure map', () => {
  it('registers the cumulative checkpoint with its backward dependencies and artifact', () => {
    const manifest = loadManifest(path.resolve('tools/phase-checks.json')).manifest as {
      stages: StageEntry[];
    };
    const stage = manifest.stages.find((entry) => entry.id === 'F91');
    expect(stage).toBeDefined();
    expect(stage?.checkpoint).toBe(true);
    expect(stage?.dependencies).toEqual(expect.arrayContaining(['F89', 'F90']));
    expect(stage?.artifacts.map((artifact) => artifact.path)).toContain(CHECKPOINT);
    expect(manifest.stages[manifest.stages.length - 1]?.id).toBe('F91');
  });

  it('records every LA-01-LA-16 closure and keeps the evidence labels separate', () => {
    const markdown = read(CHECKPOINT);
    for (const id of LA_IDS) {
      expect(markdown, `missing ${id}`).toContain(`| ${id} `);
    }
    expect(markdown).toContain('LIVE SOFTWARE GATE: PASS (controlled fake HTTP provider)');
    expect(markdown).toContain('Actual-provider smoke (addendum section 25): NOT RUN');
    expect(markdown).toContain('Paid empirical quality: NOT RUN');
    expect(markdown).toContain('PENDING USER');
    expect(markdown).toContain('independent re-trace and countersignature are NOT RUN');
    expect(markdown).toContain('Acceptance disposition for the resumed cumulative gate');
    expect(markdown).toContain('single uninterrupted F01-F91 invocation remains NOT RUN');
    expect(markdown).toContain('timing-sensitive test synchronization');
    expect(markdown).toContain('tests/e2e/f89-provider-gate.spec.ts');
    expect(markdown).toContain('tests/integration/f89-provider-gate.test.ts');
    expect(markdown).toContain('pnpm verify:phase F91');
    expect(markdown).toContain('pnpm eval:offline -- --dataset v1');
    expect(markdown).not.toMatch(/Actual-provider[^\n:]*:\s*PASS\b/i);
    expect(markdown).not.toMatch(/Paid empirical quality[^\n:]*:\s*PASS\b/i);
  });

  it('cites only existing evidence paths and files', () => {
    const markdown = read(CHECKPOINT);
    const missing = referencedPaths(markdown).filter(
      (candidate) => !fs.existsSync(path.join(ROOT, candidate)),
    );
    expect(missing, `missing evidence paths: ${missing.join(', ')}`).toEqual([]);
  });
});
