import type { AssistantEventDraft } from './definition.js';

export const ASSISTANT_TEXT_DELTA_CHARS = 160;
export const ASSISTANT_MAX_TEXT_DELTAS = 50;

/**
 * Provisional conversational text is sliced deterministically for streaming.
 * A provisional delta is never a final answer, approval or action.
 */
export function assistantTextDeltas(answer: string): AssistantEventDraft[] {
  const characters = [...answer];
  const deltas: AssistantEventDraft[] = [];
  for (
    let index = 0;
    index < characters.length &&
    deltas.length < ASSISTANT_MAX_TEXT_DELTAS;
    index += ASSISTANT_TEXT_DELTA_CHARS
  ) {
    const text = characters
      .slice(index, index + ASSISTANT_TEXT_DELTA_CHARS)
      .join('')
      .trim();
    if (text.length > 0) {
      deltas.push({
        event: 'text_delta',
        data: { kind: 'text_delta', text, provisional: true },
      });
    }
  }
  return deltas;
}
