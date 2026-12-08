import { describe, expect, it } from 'vitest';
import {
  deriveFakeChatOutput,
  fakeEmbedding,
  startMetadataFake,
} from '../helpers/f81-metadata-fake.js';

const SENTINEL = 'SENTINEL-F89A1';
const EVIDENCE_ID = 'f89e0000-0000-4000-8000-000000000001';

function chatBody(input: {
  schema: string | null;
  texts: readonly string[];
  tools?: string[];
}): Record<string, unknown> {
  return {
    model: 'anthropic/claude-haiku-5.5',
    messages: [
      {
        role: 'user',
        content: input.texts.map((text) => ({ type: 'text', text })),
      },
    ],
    ...(input.schema === null
      ? {}
      : {
          response_format: {
            type: 'json_schema',
            json_schema: { name: input.schema, schema: {} },
          },
        }),
    ...(input.tools === undefined
      ? {}
      : { tools: input.tools.map((name) => ({ type: 'function', function: { name } })) }),
  };
}

describe('F89 controlled provider fake', () => {
  it('derives extraction fields and source spans from the provided page text', () => {
    const page =
      'Supplier: Baltic Components OU\n' +
      'Purchase order: PO-2026-1001\n' +
      'Revised promised arrival: 2026-11-20\n' +
      'Revised quantity: 100\n' +
      `Notice token ${SENTINEL}\n`;
    const output = deriveFakeChatOutput(
      'document.extraction.v1',
      chatBody({
        schema: 'document.extraction.v1',
        texts: [`Document kind: supply_exception\n--- page 1 ---\n${page}`],
      }),
    ) as {
      kind: string;
      fields: Array<{
        field: string;
        value: string | null;
        source: { page: number; start: number; end: number } | null;
        status: string;
      }>;
    };
    expect(output.kind).toBe('supply_exception');
    const supplier = output.fields.find((field) => field.field === 'supplier_name');
    expect(supplier?.value).toBe('Baltic Components OU');
    expect(supplier?.source).not.toBeNull();
    const slice = Array.from(page)
      .slice(supplier!.source!.start, supplier!.source!.end)
      .join('');
    expect(slice).toBe('Baltic Components OU');
    expect(output.fields.find((field) => field.field === 'purchase_order_number')?.value).toBe(
      'PO-2026-1001',
    );
  });

  it('derives analysis options, the complete plan and assistant citations from the request', () => {
    const analysis = deriveFakeChatOutput(
      'analysis.recommendation.v1',
      chatBody({
        schema: 'analysis.recommendation.v1',
        texts: [
          `Options (alias|commitment|arrival|suppliers): option-13|891000|2026-11-10T09:00:00.000Z|SUP-BALTIC+SUP-IBERIA;option-1|138000|2026-11-07T09:00:00.000Z|SUP-BALTIC\nComplete plan alias: option-13\nToken ${SENTINEL}`,
        ],
      }),
    ) as {
      recommendedOptionId: string | null;
      options: Array<{ optionId: string; costMinor: string | null }>;
    };
    expect(analysis.recommendedOptionId).toBe('option-13');
    expect(analysis.options[0]).toMatchObject({ optionId: 'option-13' });

    const reply = deriveFakeChatOutput(
      'assistant.reply.v1',
      chatBody({
        schema: 'assistant.reply.v1',
        texts: [
          `Allowed evidence ids; cite only these ids: ${EVIDENCE_ID}`,
          `${SENTINEL} summarize the case`,
        ],
      }),
    ) as { answer: string; abstained: boolean; citations: Array<{ evidenceId: string }> };
    expect(reply.abstained).toBe(false);
    expect(reply.citations[0]?.evidenceId).toBe(EVIDENCE_ID);
    expect(reply.answer).toContain(SENTINEL);

    const abstained = deriveFakeChatOutput(
      'assistant.reply.v1',
      chatBody({ schema: 'assistant.reply.v1', texts: ['No evidence is available.'] }),
    ) as { abstained: boolean; citations: unknown[] };
    expect(abstained.abstained).toBe(true);
    expect(abstained.citations).toEqual([]);
  });

  it('serves chat, streaming, native tools and embeddings over the controlled HTTP boundary', async () => {
    const fake = await startMetadataFake();
    try {
      const structured = await fetch(`${fake.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          chatBody({
            schema: 'document.classification.v1',
            texts: [`Invoice for purchase order PO-2026-1001 ${SENTINEL}`],
          }),
        ),
      });
      expect(structured.status).toBe(200);
      const structuredBody = (await structured.json()) as {
        id: string;
        provider: string;
        choices: Array<{ message: { content: string } }>;
      };
      expect(structuredBody.provider).toBe('Azure');
      expect(JSON.parse(structuredBody.choices[0]!.message.content)).toMatchObject({
        kind: 'invoice',
      });
      expect(fake.chatRequests).toHaveLength(1);
      expect(fake.chatRequests[0]?.sentinels).toContain(SENTINEL);

      const streamed = await fetch(`${fake.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...chatBody({ schema: null, texts: ['stream'] }), stream: true }),
      });
      expect(streamed.status).toBe(200);
      const streamText = await streamed.text();
      expect(streamText).toContain('data: [DONE]');

      fake.armToolCall({ name: 'cases.search', arguments: { query: SENTINEL } });
      const toolResponse = await fetch(`${fake.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          chatBody({
            schema: null,
            texts: ['search'],
            tools: ['cases.search'],
          }),
        ),
      });
      const toolBody = (await toolResponse.json()) as {
        choices: Array<{ message: { tool_calls: Array<{ function: { name: string } }> } }>;
      };
      expect(toolBody.choices[0]?.message.tool_calls[0]?.function.name).toBe('cases.search');

      const embeddings = await fetch(`${fake.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/text-embedding-3-small',
          input: ['alpha', SENTINEL],
          dimensions: 1536,
        }),
      });
      const embeddingBody = (await embeddings.json()) as {
        data: Array<{ embedding: number[] }>;
      };
      expect(embeddingBody.data).toHaveLength(2);
      expect(embeddingBody.data[0]?.embedding).toEqual(fakeEmbedding('alpha', 1536));
      expect(fake.embeddingRequests[0]?.dimensions).toBe(1536);

      fake.queueChatError(429);
      const failed = await fetch(`${fake.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chatBody({ schema: null, texts: ['fail'] })),
      });
      expect(failed.status).toBe(429);
      fake.setEmbeddingError(401);
      const failedEmbedding = await fetch(`${fake.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'openai/text-embedding-3-small', input: ['x'] }),
      });
      expect(failedEmbedding.status).toBe(401);
    } finally {
      await fake.close();
    }
  });
});
