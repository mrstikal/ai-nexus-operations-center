import { createHash } from 'node:crypto';
import type { ModelRole } from '@nexus/contracts';
import { classifyPromptV1 } from './classify/v1.js';
import { extractPromptV1 } from './extract/v1.js';
import { visionPromptV1 } from './vision/v1.js';
import { embedPromptV1 } from './embed/v1.js';
import { analysePromptV1 } from './analyse/v1.js';
import { verifyPromptV1 } from './verify/v1.js';
import { writePromptV1 } from './write/v1.js';
import { evaluationJudgePromptV1 } from './evaluation-judge/v1.js';

export interface PromptDefinition {
  readonly role: ModelRole;
  readonly version: string;
  readonly instructions: string;
}

export interface ResolvedPrompt extends PromptDefinition {
  /** SHA-256 of the exact trusted instruction text. */
  readonly contentHash: string;
}

const ROLE_PROMPTS: Record<ModelRole, Record<string, PromptDefinition>> = {
  classify: { [classifyPromptV1.version]: classifyPromptV1 },
  extract: { [extractPromptV1.version]: extractPromptV1 },
  vision: { [visionPromptV1.version]: visionPromptV1 },
  embed: { [embedPromptV1.version]: embedPromptV1 },
  analyse: { [analysePromptV1.version]: analysePromptV1 },
  verify: {
    [verifyPromptV1.version]: verifyPromptV1,
    [evaluationJudgePromptV1.version]: evaluationJudgePromptV1,
  },
  write: { [writePromptV1.version]: writePromptV1 },
};

export function promptContentHash(prompt: PromptDefinition): string {
  return createHash('sha256').update(prompt.instructions, 'utf8').digest('hex');
}

export function resolvePrompt(
  role: ModelRole,
  version: string,
): ResolvedPrompt | null {
  const prompt = ROLE_PROMPTS[role]?.[version];
  if (!prompt) {
    return null;
  }
  return { ...prompt, contentHash: promptContentHash(prompt) };
}

export function listPromptVersions(): Record<ModelRole, string> {
  return {
    classify: promptContentHash(classifyPromptV1),
    extract: promptContentHash(extractPromptV1),
    vision: promptContentHash(visionPromptV1),
    embed: promptContentHash(embedPromptV1),
    analyse: promptContentHash(analysePromptV1),
    verify: promptContentHash(verifyPromptV1),
    write: promptContentHash(writePromptV1),
  };
}

export {
  classifyPromptV1,
  extractPromptV1,
  visionPromptV1,
  embedPromptV1,
  analysePromptV1,
  verifyPromptV1,
  writePromptV1,
  evaluationJudgePromptV1,
};
