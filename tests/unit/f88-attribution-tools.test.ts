import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { GatewayRequest } from '@nexus/contracts';
import type { NativeToolDispatcherPort } from '@nexus/application/ports/native-tools';
import type { ToolRegistryPort } from '@nexus/application/ports/tools';
import { createRegistryNativeToolDispatcher } from '@nexus/integrations/tools/native-dispatcher';
import type { ToolDefinition } from '@nexus/integrations/tools/registry';
import { LIVE_EVALUATION_SCOPE_NOTICE } from '@nexus/application/evaluations/reports';
import { OpenRouterClient } from '@nexus/ai/openrouter';
import type { ResolvedRoute } from '@nexus/ai/router';

const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const TOOL_NAME = 'enterprise.get_purchase_order' as const;
const HASH = 'a'.repeat(64);

function route(): ResolvedRoute {
  return {
    role: 'write',
    provider: 'openrouter',
    upstreamProvider: 'Anthropic',
    model: 'anthropic/claude-haiku-5.5',
    capabilities: ['structured_json', 'tool'],
    prompt: { role: 'write', version: 'v1', instructions: 'Trusted prompt', contentHash: HASH },
    maxOutputTokens: 1200,
    pricing: { inputMicrousdPerToken: '1', outputMicrousdPerToken: '1' },
    isFallback: false,
  };
}

function request(): GatewayRequest {
  return {
    role: 'write',
    capabilities: ['structured_json', 'tool'],
    messages: [{ role: 'user', content: [{ kind: 'text', text: 'Find the order.' }] }],
    outputSchemaId: 'evaluation.communication_draft.v1',
    allowedToolNames: [TOOL_NAME],
    workflowRunId: null,
    budgetAccountId: '00000000-0000-4000-8000-0000000000b1',
    maxOutputTokens: 1200,
    stream: false,
  };
}

function response(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('F88 provider attribution and native-tool adapter', () => {
  it('parses requested/reported identity and bounded tool calls from the provider', async () => {
    const client = new OpenRouterClient({
      apiKey: 'f88-unit-key',
      providerConstraint: 'Anthropic',
      maxPromptPriceUsdPerMillion: '100',
      maxCompletionPriceUsdPerMillion: '100',
      fetchImpl: async () =>
        response({
          id: 'req-f88-tool',
          provider: 'Anthropic',
          model: 'anthropic/claude-haiku-5.5',
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: 'call-1',
                    function: {
                      name: TOOL_NAME,
                      arguments: JSON.stringify({ identifier: 'PO-2026-1001' }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.000002 },
        }),
    });
    const result = await client.invoke({
      route: route(),
      request: request(),
      toolSchemas: { [TOOL_NAME]: { type: 'object' } },
    });
    expect(result.output).toBeNull();
    expect(result.reportedProvider).toBe('Anthropic');
    expect(result.reportedModel).toBe('anthropic/claude-haiku-5.5');
    expect(result.providerRequestId).toBe('req-f88-tool');
    expect(result.toolCalls).toEqual([
      {
        id: 'call-1',
        name: TOOL_NAME,
        arguments: { identifier: 'PO-2026-1001' },
      },
    ]);
    expect(result.actualCostMicrousd).toBe('2');
  });

  it('keeps a missing reported identity unknown instead of inventing one', async () => {
    const client = new OpenRouterClient({
      apiKey: 'f88-unit-key',
      providerConstraint: 'Anthropic',
      maxPromptPriceUsdPerMillion: '100',
      maxCompletionPriceUsdPerMillion: '100',
      fetchImpl: async () =>
        response({
          id: 'req-f88-content',
          choices: [
            {
              message: {
                content: JSON.stringify({
                  recipientKind: 'supplier',
                  subject: 'Order update',
                  body: 'Please confirm the revised delivery date.',
                  evidenceIds: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
    });
    const result = await client.invoke({
      route: route(),
      request: request(),
      toolSchemas: { [TOOL_NAME]: { type: 'object' } },
    });
    expect(result.reportedProvider).toBeNull();
    expect(result.reportedModel).toBeNull();
    expect(result.toolCalls).toBeUndefined();
    expect(result.actualCostMicrousd).toBeNull();
  });

  it('serializes registered tool schemas and delegates bounded execution', async () => {
    const executed: unknown[] = [];
    const definition: ToolDefinition = {
      descriptor: {
        name: TOOL_NAME,
        schemaVersion: 1,
        permission: ['admin'],
        toolClass: 'read',
        supportedScenarios: ['A'],
        maxResults: 5,
        timeoutMs: 1000,
        retryable: false,
        redaction: { mode: 'none', allowedFields: [] },
        budgetWeight: 1,
        argumentSchemaId: 'enterprise.get_purchase_order.arguments.v1',
        resultSchemaId: 'enterprise.get_purchase_order.result.v1',
        maxArgumentBytes: 1024,
        maxResultBytes: 4096,
      },
      argumentSchema: z.object({ identifier: z.string().min(1).max(64) }).strict(),
      resultSchema: z.object({ sandboxId: z.uuid(), value: z.string() }).strict(),
      countResults: () => 1,
      execute: async (args) => {
        executed.push(args);
        return { sandboxId: SANDBOX_ID, value: 'found' };
      },
    };
    const registry: ToolRegistryPort = {
      listTools: () => [definition.descriptor],
      executeTool: async (_name, args, context) => {
        const output = await definition.execute(args, {
          ...context,
          timeoutMs: 1000,
        });
        return {
          toolName: TOOL_NAME,
          output,
          trace: {
            toolName: TOOL_NAME,
            schemaVersion: 1,
            toolClass: 'read',
            requestId: context.requestId,
            correlationId: context.correlationId,
            sandboxId: context.sandboxId,
            scenario: context.scenario,
            workflowStep: context.workflowStep,
            outcome: 'succeeded',
            errorCode: null,
            causeCode: null,
            retryable: null,
            durationMs: 1,
            argumentBytes: 10,
            resultBytes: 20,
            resultCount: 1,
          },
        };
      },
    };
    const dispatcher: NativeToolDispatcherPort =
      createRegistryNativeToolDispatcher({ definitions: [definition], registry });
    expect(dispatcher.schemaFor(TOOL_NAME)).toMatchObject({ type: 'object' });
    const outcome = await dispatcher.execute({
      name: TOOL_NAME,
      arguments: { identifier: 'PO-2026-1001' },
      context: {
        requestId: 'req-1',
        correlationId: 'corr-1',
        sandboxId: SANDBOX_ID,
        actor: { kind: 'human', id: 'f88', roles: ['admin'] },
        scenario: 'A',
        workflowStep: 'f88.native_tool',
        allowedToolNames: [TOOL_NAME],
      },
    });
    expect(executed).toEqual([{ identifier: 'PO-2026-1001' }]);
    expect(outcome.output).toEqual({ sandboxId: SANDBOX_ID, value: 'found' });
    expect(outcome.trace.outcome).toBe('succeeded');
  });

  it('labels the live evaluation scope as a communication-only probe', () => {
    expect(LIVE_EVALUATION_SCOPE_NOTICE).toContain('communication-only probe');
    expect(LIVE_EVALUATION_SCOPE_NOTICE).toContain('not scenario/workflow software');
  });
});
