import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOUR_ANCHOR_IDS } from '@nexus/contracts';

const FEATURES_ROOT = path.resolve('apps/web/src/features');

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

/**
 * F79 wiring check: every closed contractual anchor id is placed through the
 * shared attribute helper on a real screen. Browser suites verify the keyed
 * controls and states that their fixtures can reach.
 */
describe('F79 closed tour anchors', () => {
  const files = sourceFiles(FEATURES_ROOT);
  const sources = files.map((file) => ({
    file: path.relative(FEATURES_ROOT, file),
    text: readFileSync(file, 'utf8'),
  }));

  it('places every closed anchor id through the shared helper', () => {
    for (const anchorId of TOUR_ANCHOR_IDS) {
      const placement = sources.some((source) =>
        source.text.includes(`tourAnchorProps('${anchorId}'`),
      );
      expect(placement, `no placement for ${anchorId}`).toBe(true);
    }
  });

  it('keeps raw anchor attributes inside the shared helper modules', () => {
    const offenders = sources
      .filter(
        (source) =>
          !source.file.endsWith('tour-anchor-attributes.ts') &&
          !source.file.endsWith('tour/tour-anchors.tsx'),
      )
      .filter((source) => source.text.includes('data-tour-anchor='));
    expect(offenders.map((source) => source.file)).toEqual([]);
  });

  it('places the keyed anchors with a closed key', () => {
    const keyed = sources.map((source) => source.text).join('\n');
    expect(keyed).toContain("tourAnchorProps('case.tab', tab)");
    expect(keyed).toContain("tourAnchorProps('demo.scenario.launch', scenario.id)");
    expect(keyed).toContain("tourAnchorProps('demo.customer.template', template.id)");
  });
});
