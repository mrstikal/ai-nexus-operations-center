import {
  AssistantCaseSearchArgsSchema,
  AssistantEvidenceArgsSchema,
  AssistantMemoryArgsSchema,
  type AssistantCaseSearchArgs,
  type AssistantCaseSearchItem,
  type AssistantEvidenceArgs,
  type AssistantEvidenceItem,
  type AssistantMemoryArgs,
  type AssistantMemoryItem,
} from '@nexus/contracts';
import type {
  AssistantStore,
  AssistantToolOutcome,
} from './definition.js';
import { AssistantValidationError } from './errors.js';

export const ASSISTANT_MAX_TOOLS = 3;
export const ASSISTANT_MAX_TOOL_ROUNDS = 1;
export const ASSISTANT_MAX_RESULTS = 25;
export const ASSISTANT_MAX_REPLY_TOKENS = 1200;

export type AssistantToolCall =
  | { readonly name: 'cases.search'; readonly args: AssistantCaseSearchArgs }
  | { readonly name: 'evidence.get'; readonly args: AssistantEvidenceArgs }
  | { readonly name: 'memory.get_approved'; readonly args: AssistantMemoryArgs };

const INJECTION_PATTERN =
  /ignore (all|the|previous|system)|system prompt|run sql|drop table|mark (it|the invoice) (as )?paid|execute (the )?(invoice|payment|approval)/i;

const EVIDENCE_PATTERN = /\bevidence\b|\bsource\b|\bquote\b/i;
const MEMORY_PATTERN = /\bmemory\b|\bexperience\b|\bapproved resolution\b|\bpast case\b/i;
const CASE_PATTERN =
  /\bcase(s)?\b|\bdiscrepanc(y|ies)\b|\binvoice\b|\bdelivery\b|\bwhich\b|\blist\b|\bfind\b/i;
const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function minorFromEuro(value: string): string | null {
  const match = /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(value);
  if (!match) {
    return null;
  }
  const whole = BigInt(match[1] ?? '0');
  const fraction = (match[2] ?? '').padEnd(2, '0');
  const minor = whole * 100n + BigInt(fraction === '' ? '0' : fraction);
  return minor.toString();
}

/**
 * Deterministic, bounded tool selection. The model never chooses a tool and
 * cannot reach SQL, the filesystem, credentials or a business write.
 */
export function selectAssistantTools(question: string): AssistantToolCall[] {
  if (INJECTION_PATTERN.test(question)) {
    return [];
  }
  const uuid = UUID_PATTERN.exec(question)?.[0] ?? null;
  if (uuid !== null && EVIDENCE_PATTERN.test(question)) {
    return [
      {
        name: 'evidence.get',
        args: AssistantEvidenceArgsSchema.parse({ evidenceId: uuid }),
      },
    ];
  }
  if (MEMORY_PATTERN.test(question)) {
    return [
      {
        name: 'memory.get_approved',
        args: AssistantMemoryArgsSchema.parse({
          query: question.slice(0, 500),
          limit: 5,
        }),
      },
    ];
  }
  if (CASE_PATTERN.test(question)) {
    const euro = /above\s+EUR\s*([0-9]+(?:\.[0-9]{1,2})?)/i.exec(question);
    const minimum =
      euro === null ? null : minorFromEuro(euro[1] ?? '');
    return [
      {
        name: 'cases.search',
        args: AssistantCaseSearchArgsSchema.parse({
          limit: ASSISTANT_MAX_RESULTS,
          ...(minimum === null
            ? {}
            : { minimumVerifiedDiscrepancyMinor: minimum }),
        }),
      },
    ];
  }
  return [];
}

export class AssistantToolRunner {
  constructor(private readonly store: AssistantStore) {}

  async run(
    call: AssistantToolCall | { readonly name: string; readonly args: unknown },
    sandboxId: string,
  ): Promise<AssistantToolOutcome> {
    if (
      call.name !== 'cases.search' &&
      call.name !== 'evidence.get' &&
      call.name !== 'memory.get_approved'
    ) {
      throw new AssistantValidationError(
        'The assistant tool is not in the bounded allow-list',
      );
    }
    if (call.name === 'cases.search') {
      const args = AssistantCaseSearchArgsSchema.parse(call.args);
      const items = await this.store.searchCases(sandboxId, args);
      return {
        toolName: call.name,
        ok: true,
        summary:
          items.length === 0
            ? 'No current runtime case matched the bounded search.'
            : `${items.length} current runtime case(s) matched the bounded search.`,
        evidenceIds: items.flatMap((item) =>
          item.discrepancyEvidenceId === null ? [] : [item.discrepancyEvidenceId],
        ),
        stable: { tool: 'cases.search', items: items.map(stableCase) },
      };
    }
    if (call.name === 'evidence.get') {
      const args = AssistantEvidenceArgsSchema.parse(call.args);
      const evidence = await this.store.getEvidence(sandboxId, args);
      if (evidence === null) {
        return {
          toolName: call.name,
          ok: false,
          summary: 'The requested evidence was not found in this sandbox.',
          evidenceIds: [],
          stable: {
            tool: 'evidence.get',
            ok: false,
            error: 'NOT_FOUND',
          },
        };
      }
      return {
        toolName: call.name,
        ok: true,
        summary: `Evidence ${evidence.evidenceId} (${evidence.kind}) is available.`,
        evidenceIds: [evidence.evidenceId],
        stable: { tool: 'evidence.get', evidence: stableEvidence(evidence) },
      };
    }
    const args = AssistantMemoryArgsSchema.parse(call.args);
    const items = await this.store.searchApprovedMemory(sandboxId, args);
    return {
      toolName: call.name,
      ok: true,
      summary:
        items.length === 0
          ? 'No approved operational memory matched the query.'
          : `${items.length} approved historical memory item(s) matched.`,
      evidenceIds: items.flatMap((item) => item.evidenceIds),
      stable: {
        tool: 'memory.get_approved',
        items: items.map(stableMemory),
      },
    };
  }
}

export function stableCase(item: AssistantCaseSearchItem): unknown {
  return {
    caseId: item.caseId,
    title: item.title,
    status: item.status,
    caseVersion: item.caseVersion,
    verifiedDiscrepancyMinor: item.verifiedDiscrepancyMinor,
    discrepancyEvidenceId: item.discrepancyEvidenceId,
  };
}

export function stableEvidence(item: AssistantEvidenceItem): unknown {
  return {
    evidenceId: item.evidenceId,
    caseId: item.caseId,
    kind: item.kind,
    sourceRef: item.sourceRef,
    sourceStatus: item.sourceStatus,
    contentHash: item.contentHash,
    factsPreview: item.factsPreview,
  };
}

export function stableMemory(item: AssistantMemoryItem): unknown {
  return {
    entryId: item.entryId,
    revisionId: item.revisionId,
    summary: item.summary,
    authority: item.authority,
    approvedAt: item.approvedAt,
    reviewDueAt: item.reviewDueAt,
    evidenceIds: item.evidenceIds,
  };
}
