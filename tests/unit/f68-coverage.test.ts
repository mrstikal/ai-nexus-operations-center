import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadManifest } from '../../tools/lib/phase.mjs';

const ROOT = process.cwd();
const CHECKPOINT = 'docs/checkpoints/F68.md';
const ALLOWED_STATUS = new Set(['software-pass', 'owner-coverage', 'partial', 'deferred', 'not-run']);

interface MatrixRow {
  readonly requirement: string;
  readonly owners: string;
  readonly evidence: string;
  readonly status: string;
  readonly result: string;
}

function read(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function tableRows(markdown: string, startHeading: string, endHeading: string): MatrixRow[] {
  const start = markdown.indexOf(startHeading);
  const end = markdown.indexOf(endHeading);
  if (start < 0 || end < 0 || end <= start) {
    throw new Error(`Missing section ${startHeading} or ${endHeading}`);
  }
  const lines = markdown.slice(start, end).split('\n');
  const rows = lines.filter((line) => line.trimStart().startsWith('|'));
  if (rows.length < 2) {
    throw new Error(`No table rows under ${startHeading}`);
  }
  return rows.slice(2).map((line) => {
    const cells = line
      .trim()
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    if (cells.length !== 5) {
      throw new Error(`Expected 5 matrix cells, found ${cells.length}: ${line}`);
    }
    return {
      requirement: cells[0] ?? '',
      owners: cells[1] ?? '',
      evidence: cells[2] ?? '',
      status: cells[3] ?? '',
      result: cells[4] ?? '',
    };
  });
}

function planRequirements(): string[] {
  const plan = read('NEXUS_IMPLEMENTATION_PLAN_final.md');
  const start = plan.indexOf('### 11.1.');
  const end = plan.indexOf('### 11.2.');
  if (start < 0 || end < 0) {
    throw new Error('Plan section 11.1 is missing');
  }
  return plan
    .slice(start, end)
    .split('\n')
    .filter((line) => line.trimStart().startsWith('|'))
    .slice(2)
    .map((line) => line.split('|')[1]?.trim() ?? '');
}

function referencedPaths(markdown: string): string[] {
  const paths = new Set<string>();
  const inline = /`([^`]+)`/g;
  let match: RegExpExecArray | null;
  while ((match = inline.exec(markdown)) !== null) {
    const value = (match[1] ?? '').trim().replace(/[),.;:]+$/, '');
    if (value === '' || value.includes(' ')) {
      continue;
    }
    if (/^(?:tests|docs|tools|packages|apps|fixtures|infra)\//.test(value)) {
      paths.add(value);
    } else if (/^[A-Za-z0-9_.-]+\.(?:md|json|ts|mjs)$/.test(value)) {
      paths.add(value);
    }
  }
  return [...paths];
}

function validateReferencedPaths(markdown: string): void {
  const problems = referencedPaths(markdown)
    .filter((candidate) => !fs.existsSync(path.join(ROOT, candidate)))
    .map((candidate) => `F68 checkpoint references missing path ${candidate}`);
  expect(problems, problems.join('\n')).toEqual([]);
}

function expandStageIdentifiers(cell: string): string[] {
  const expanded = cell.replace(/\bF(\d{2})([A-Z]?)-F?(\d{2})([A-Z]?)\b/g, (match, from, fromSuffix, to, toSuffix) => {
    if (fromSuffix !== toSuffix) {
      return match;
    }
    const start = Number(from);
    const end = Number(to);
    if (!Number.isInteger(start) || !Number.isInteger(end) || end < start || end - start > 100) {
      return match;
    }
    const ids: string[] = [];
    for (let value = start; value <= end; value += 1) {
      ids.push(`F${String(value).padStart(2, '0')}${fromSuffix}`);
    }
    return ids.join(' ');
  });
  return expanded.match(/F\d{2}[A-Z]?/g) ?? [];
}

function localLinks(markdown: string): string[] {  const links: string[] = [];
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
      slugs.add(
        match[1]
          .toLowerCase()
          .replace(/`([^`]*)`/g, '$1')
          .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
          .replace(/<[^>]+>/g, '')
          .replace(/[^\p{L}\p{N}\s-]/gu, '')
          .trim()
          .replace(/\s+/g, '-'),
      );
    }
  }
  return slugs;
}

function stageIdentifiers(): Set<string> {
  const manifest = loadManifest(path.join(ROOT, "tools/phase-checks.json")).manifest as {
    stages: Array<{ id: string }>;
  };
  return new Set(manifest.stages.map((stage) => stage.id));
}

function validateMatrix(markdown: string, stages: ReadonlySet<string>): MatrixRow[] {
  const rows = tableRows(markdown, '## Requirement-to-Evidence Matrix', '## Stage Coverage');
  const expected = planRequirements();
  const seen = new Set<string>();
  const problems: string[] = [];

  for (const requirement of expected) {
    if (requirement === '') {
      problems.push('Plan row has an empty requirement');
    }
  }
  for (const row of rows) {
    if (seen.has(row.requirement)) {
      problems.push(`Duplicate matrix row: ${row.requirement}`);
    }
    seen.add(row.requirement);
    if (!expected.includes(row.requirement)) {
      problems.push(`Unknown matrix requirement: ${row.requirement}`);
    }
    if (!ALLOWED_STATUS.has(row.status)) {
      problems.push(`Unsupported status "${row.status}" for ${row.requirement}`);
    }
    if (row.owners.trim() === '' || row.evidence.trim() === '' || row.result.trim() === '') {
      problems.push(`Incomplete mandatory matrix row: ${row.requirement}`);
      continue;
    }
    if (row.status === 'software-pass' || row.status === 'owner-coverage') {
      expect(row.result.startsWith('PASS'), `Result for ${row.requirement} must start with PASS`).toBe(true);
      if (!/(?:test|checkpoint|doc|adr|file):/.test(row.evidence)) {
        problems.push(`PASS row lacks test/checkpoint evidence: ${row.requirement}`);
      }
    }
    if (row.status === 'partial' || row.status === 'deferred') {
      if (!row.result.startsWith('PARTIAL')) {
        problems.push(`Partial/deferred row must state PARTIAL: ${row.requirement}`);
      }
    }
    if (row.status === 'not-run' && !row.result.startsWith('NOT RUN')) {
      problems.push(`NOT RUN row must state NOT RUN: ${row.requirement}`);
    }
    const mentionsLive = /\blive\b|\bpaid\b|\bhuman[- ]review\b/i.test(row.result);
    if (mentionsLive) {
      for (const clause of row.result.split(/[;.]/)) {
        if (/\blive\b|\bpaid\b|\bhuman[- ]review\b/i.test(clause) && !/NOT RUN/.test(clause)) {
          problems.push(
            `Live/paid/human-review claim must be marked NOT RUN: ${row.requirement} (${clause.trim()})`,
          );
        }
      }
      if (
        /\b(?:validated|validation|verified|verification|confirmed|confirmation|proven|proof|passed)\b/i.test(
          row.result,
        )
      ) {
        problems.push(
          `Live/paid/human-review validation claim is not permitted: ${row.requirement} (${row.result})`,
        );
      }
    }
    for (const ownerStage of expandStageIdentifiers(row.owners)) {
      if (!stages.has(ownerStage)) {
        problems.push(`Unknown owner stage ID ${ownerStage} in ${row.requirement}`);
      }
    }
    if (!/file:/.test(row.evidence)) {
      problems.push(`No implementation-level file token for ${row.requirement}`);
    }
    const evidencePattern = /(?:stage|test|checkpoint|doc|adr|file):([A-Za-z0-9_./-]+)/g;
    let match: RegExpExecArray | null;
    let tokenCount = 0;
    while ((match = evidencePattern.exec(row.evidence)) !== null) {
      tokenCount += 1;
      const value = match[1];
      if (value === undefined) {
        problems.push(`Empty evidence token in ${row.requirement}`);
        continue;
      }
      const kind = match[0].slice(0, match[0].indexOf(':'));
      if (kind === 'stage') {
        if (!stages.has(value)) {
          problems.push(`Unknown stage ID ${value} in ${row.requirement}`);
        }
      } else if (!fs.existsSync(path.join(ROOT, value))) {
        problems.push(`Missing evidence path ${value} in ${row.requirement}`);
      }
    }
    if (tokenCount === 0) {
      problems.push(`No typed evidence token for ${row.requirement}`);
    }
  }
  for (const requirement of expected) {
    if (!seen.has(requirement)) {
      problems.push(`Missing mandatory matrix row: ${requirement}`);
    }
  }

  const evaluation = rows.find((row) => row.requirement.startsWith('12 evaluation'));
  if (!evaluation || evaluation.status !== 'partial') {
    problems.push('The evaluation row must be partial (live quality is not validated)');
  } else if (!/live/i.test(evaluation.result) || !/NOT RUN/.test(evaluation.result)) {
    problems.push('The evaluation row must mark live quality NOT RUN');
  }
  const success = rows.find((row) => row.requirement.startsWith('22 success'));
  if (!success || success.status !== 'deferred') {
    problems.push('The final-success row must remain deferred to F70');
  }

  expect(problems, problems.join('\n')).toEqual([]);
  return rows;
}

function validateStageCoverage(markdown: string, stages: ReadonlySet<string>): void {
  const start = markdown.indexOf('## Stage Coverage');
  const end = markdown.indexOf('## Screen and artifact map');
  if (start < 0 || end < 0 || end <= start) {
    throw new Error('Stage Coverage section is missing');
  }
  const section = markdown.slice(start, end);
  const rows = section
    .split('\n')
    .filter((line) => line.trimStart().startsWith('|'))
    .slice(2);
  const problems: string[] = [];
  const covered = new Set<string>();
  for (const line of rows) {
    const cells = line
      .trim()
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    if (cells.length !== 2) {
      problems.push(`Stage coverage row must have 2 cells: ${line}`);
      continue;
    }
    const stageCell = cells[0] ?? '';
    const evidenceCell = cells[1] ?? '';
    for (const id of stageCell.match(/F\d{2}[A-Z]?/g) ?? []) {
      covered.add(id);
    }
    const evidencePaths = [...evidenceCell.matchAll(/`([^`]+)`/g)].map((entry) => entry[1] ?? '');
    if (evidencePaths.length === 0) {
      problems.push(`Stage coverage row lacks a path: ${stageCell}`);
    }
    for (const candidate of evidencePaths) {
      if (!fs.existsSync(path.join(ROOT, candidate))) {
        problems.push(`Stage coverage row cites missing path ${candidate}`);
      }
    }
    if (stageCell.includes('F03') && !evidenceCell.includes('tests/unit/f03-contracts.test.ts')) {
      problems.push('F03 coverage must cite its contract test');
    }
    if (stageCell.includes('F29') && !evidenceCell.includes('tests/e2e/f29-verification.spec.ts')) {
      problems.push('F29 coverage must cite its verification UI test');
    }
  }
  for (const stage of stages) {
    if (!covered.has(stage)) {
      problems.push(`Stage coverage misses ${stage}`);
    }
  }
  for (const extra of covered) {
    if (!stages.has(extra)) {
      problems.push(`Stage coverage contains unknown ${extra}`);
    }
  }
  expect(problems, problems.join('\n')).toEqual([]);
}

describe('F68 final requirement and evidence assembly', () => {
  it('maps every section 11.1 requirement exactly once with valid status and typed evidence', () => {
    const stages = stageIdentifiers();
    const rows = validateMatrix(read(CHECKPOINT), stages);
    validateStageCoverage(read(CHECKPOINT), stages);
    validateReferencedPaths(read(CHECKPOINT));
    expect(rows).toHaveLength(planRequirements().length);
  });

  it('fails closed on a missing row, unknown stage, incomplete row or unsupported claim', () => {
    const stages = stageIdentifiers();
    const baseline = read(CHECKPOINT);

    const missingRow = baseline.replace(
      /^\| 5 C customer resolution.*$/m,
      '',
    );
    expect(() => validateMatrix(missingRow, stages)).toThrow();

    const unknownStage = baseline.replace('stage:F13A', 'stage:F99');
    // The current matrix may not use stage:F13A; inject a token into a known row instead.
    const withUnknownStage = unknownStage.includes('stage:F99')
      ? unknownStage
      : baseline.replace('test:tests/integration/f12-proposals.test.ts', 'stage:F99');
    expect(() => validateMatrix(withUnknownStage, stages)).toThrow();

    const incomplete = baseline.replace(
      '| software-pass | PASS: inform-only, validated recommendation, human-approved plan and internal-note automation only |',
      '| software-pass |  |',
    );
    expect(() => validateMatrix(incomplete, stages)).toThrow();

    const liveValidated = baseline.replace(
      'PARTIAL: offline replay evaluation and budget-admission evidence; live quality, measured threshold and human review sample NOT RUN',
      'PARTIAL: offline replay evaluation; live quality validated by measured thresholds and human review',
    );
    expect(() => validateMatrix(liveValidated, stages)).toThrow();

    const liveGateway = baseline.replace(
      'PASS: roles/fallback/schema/ledger; live provider quality and billed cost NOT RUN',
      'PASS: roles/fallback/schema/ledger; live provider quality validated',
    );
    expect(() => validateMatrix(liveGateway, stages)).toThrow('not permitted');

    const mixedLiveGateway = baseline.replace(
      'PASS: roles/fallback/schema/ledger; live provider quality and billed cost NOT RUN',
      'PASS: roles/fallback/schema/ledger; live provider quality validated; billed cost NOT RUN',
    );
    expect(() => validateMatrix(mixedLiveGateway, stages)).toThrow('not permitted');

    const commaLiveGateway = baseline.replace(
      'PASS: roles/fallback/schema/ledger; live provider quality and billed cost NOT RUN',
      'PASS: live provider quality validated, billed cost NOT RUN',
    );
    expect(() => validateMatrix(commaLiveGateway, stages)).toThrow('not permitted');

    const verbBeforeLive = baseline.replace(
      'PASS: roles/fallback/schema/ledger; live provider quality and billed cost NOT RUN',
      'PASS: validated live provider quality; billed cost NOT RUN',
    );
    expect(() => validateMatrix(verbBeforeLive, stages)).toThrow('not permitted');

    const periodSeparatedVerb = baseline.replace(
      'PASS: roles/fallback/schema/ledger; live provider quality and billed cost NOT RUN',
      'PASS: live provider quality; billed cost NOT RUN. Validated',
    );
    expect(() => validateMatrix(periodSeparatedVerb, stages)).toThrow('not permitted');

    const unmarkedLiveClaim = baseline.replace(
      'PASS: roles/fallback/schema/ledger; live provider quality and billed cost NOT RUN',
      'PASS: roles/fallback/schema/ledger; live provider quality',
    );
    expect(() => validateMatrix(unmarkedLiveClaim, stages)).toThrow('must be marked NOT RUN');

    const notRunValidated = baseline
      .replace('| partial | PARTIAL: offline replay evaluation and budget-admission evidence; live quality, measured threshold and human review sample NOT RUN |', '| not-run | NOT RUN: live quality validated |');
    expect(() => validateMatrix(notRunValidated, stages)).toThrow('not permitted');

    const nounValidation = baseline.replace(
      'PASS: roles/fallback/schema/ledger; live provider quality and billed cost NOT RUN',
      'PASS: live provider quality validation complete; billed cost NOT RUN',
    );
    expect(() => validateMatrix(nounValidation, stages)).toThrow('not permitted');

    const unrelatedNotRun = baseline.replace(
      'PASS: roles/fallback/schema/ledger; live provider quality and billed cost NOT RUN',
      'PASS: live provider quality; billed cost NOT RUN',
    );
    expect(() => validateMatrix(unrelatedNotRun, stages)).toThrow('must be marked NOT RUN');

    const unknownOwner = baseline.replace('| F23, F44, F67 |', '| F23, F44, F99 |');
    expect(() => validateMatrix(unknownOwner, stages)).toThrow();

    const brokenPath = baseline.replaceAll(
      'tests/e2e/f23-launcher.spec.ts',
      'tests/e2e/f23-missing.spec.ts',
    );
    expect(() => validateReferencedPaths(brokenPath)).toThrow();

    const missingStage = baseline.replace('| F03 |', '| F03X |');
    expect(() => validateStageCoverage(missingStage, stages)).toThrow();
  });

  it('keeps local links and anchors in the checkpoint resolvable', () => {
    const markdown = read(CHECKPOINT);
    validateReferencedPaths(markdown);
    const problems: string[] = [];
    for (const target of localLinks(markdown)) {
      if (target === '' || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) {
        continue;
      }
      if (target.startsWith('#')) {
        if (!headingSlugs(markdown).has(decodeURIComponent(target.slice(1)))) {
          problems.push(`F68 checkpoint has missing heading ${target}`);
        }
        continue;
      }
      const [rawPath, rawAnchor] = target.split('#');
      const decodedPath = decodeURIComponent(rawPath ?? '');
      const absoluteTarget = path.resolve(ROOT, decodedPath);
      if (!fs.existsSync(absoluteTarget)) {
        problems.push(`F68 checkpoint has missing link target ${target}`);
        continue;
      }
      if (rawAnchor && absoluteTarget.endsWith('.md')) {
        if (!headingSlugs(fs.readFileSync(absoluteTarget, 'utf8')).has(decodeURIComponent(rawAnchor))) {
          problems.push(`F68 checkpoint has missing anchor #${rawAnchor} in ${decodedPath}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('lists every manifest stage and does not depend on git-excluded memory', () => {
    const markdown = read(CHECKPOINT);
    for (const stageId of stageIdentifiers()) {
      expect(markdown, `checkpoint covers ${stageId}`).toMatch(
        new RegExp(`(?:^|[^A-Za-z0-9])${stageId}(?:[^A-Za-z0-9]|$)`),
      );
    }
    expect(markdown).not.toMatch(/agent-memory\//);
    expect(markdown).not.toMatch(/PROGRESS\.md/);
    expect(markdown).toContain('Live model quality, latency and billed cost | NOT RUN');
    expect(markdown).toContain('Manual screen-reader/keyboard walkthrough | NOT RUN');
    expect(markdown).toContain('No core implementation claim');
  });
});
