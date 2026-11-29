export type OpenRouterStreamEvent =
  | { readonly kind: 'text_delta'; readonly text: string }
  | { readonly kind: 'usage'; readonly rawUsage: unknown }
  | { readonly kind: 'done'; readonly finishReason: string | null }
  | {
      readonly kind: 'error';
      readonly code: 'UNAVAILABLE' | 'TIMEOUT' | 'SCHEMA_INVALID';
      readonly message: string;
      readonly truncated: boolean;
    };

interface ChunkShape {
  readonly choices?: ReadonlyArray<{
    readonly delta?: { readonly content?: unknown };
    readonly finish_reason?: unknown;
  }>;
  readonly usage?: unknown;
  readonly error?: { readonly message?: unknown; readonly code?: unknown };
}

function decode(chunk: string | Uint8Array): string {
  return typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
}

function parseDataLine(line: string): ChunkShape | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) {
    return null;
  }
  const payload = trimmed.slice(5).trim();
  if (payload === '' || payload === '[DONE]') {
    return null;
  }
  try {
    return JSON.parse(payload) as ChunkShape;
  } catch {
    return null;
  }
}

/**
 * Parse an OpenRouter/OpenAI-compatible SSE stream. A stream that ends without
 * `[DONE]` or a finish reason is reported as a truncated error; the caller must
 * treat the charge as uncertain, never as a successful final answer.
 */
export async function* parseOpenRouterStream(
  source: AsyncIterable<string | Uint8Array>,
): AsyncGenerator<OpenRouterStreamEvent> {
  let buffer = '';
  let sawDone = false;
  let finishReason: string | null = null;
  let sawContent = false;

  for await (const chunk of source) {
    buffer += decode(chunk);
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const trimmed = line.trim();
      if (trimmed === 'data: [DONE]') {
        sawDone = true;
        newline = buffer.indexOf('\n');
        continue;
      }
      const parsed = parseDataLine(trimmed);
      if (parsed) {
        if (parsed.error) {
          yield {
            kind: 'error',
            code: 'UNAVAILABLE',
            message:
              typeof parsed.error.message === 'string'
                ? parsed.error.message.slice(0, 500)
                : 'Provider stream reported an error',
            truncated: false,
          };
          return;
        }
        const choice = parsed.choices?.[0];
        const content = choice?.delta?.content;
        if (typeof content === 'string' && content !== '') {
          sawContent = true;
          yield { kind: 'text_delta', text: content };
        }
        if (typeof choice?.finish_reason === 'string' && choice.finish_reason !== '') {
          finishReason = choice.finish_reason;
        }
        if (parsed.usage !== undefined) {
          yield { kind: 'usage', rawUsage: parsed.usage };
        }
      }
      newline = buffer.indexOf('\n');
    }
  }

  if (!sawDone && finishReason === null) {
    yield {
      kind: 'error',
      code: 'UNAVAILABLE',
      message: sawContent
        ? 'Provider stream ended before its terminal event; the charge is uncertain'
        : 'Provider stream ended without content or a terminal event',
      truncated: true,
    };
    return;
  }
  yield { kind: 'done', finishReason };
}
