import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../../tools/generate-openapi.mjs';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

describe('F03 OpenAPI fixture parity', () => {
  it('matches the checked-in generated contract document', () => {
    const generated = `${JSON.stringify(generateOpenApiDocument(), null, 2)}\n`;
    const checkedIn = readFileSync(path.join(root, 'docs/openapi.json'), 'utf8');
    expect(generated).toBe(checkedIn);
  });

  it('exposes the stable components and current auth implementation status', () => {
    const document = generateOpenApiDocument() as unknown as {
      paths: Record<string, unknown>;
      components: { schemas: Record<string, unknown> };
      'x-nexus-implementation-status': Record<string, unknown>;
    };
    expect(Object.keys(document.paths).sort()).toEqual([
      '/api/v1/admin/failures',
      '/api/v1/admin/failures/{failureId}/retry',
      '/api/v1/admin/limits',
      '/api/v1/admin/limits/revisions',
      '/api/v1/admin/limits/revisions/{revisionId}/activate',
      '/api/v1/admin/models',
      '/api/v1/admin/models/attest',
      '/api/v1/admin/models/catalog',
      '/api/v1/admin/models/revisions',
      '/api/v1/admin/models/{validationId}/lifecycle',
      '/api/v1/admin/runtime-capabilities',
      '/api/v1/admin/storage',
      '/api/v1/admin/storage/holds',
      '/api/v1/admin/storage/holds/{holdId}/release',
      '/api/v1/admin/storage/retention-runs',
      '/api/v1/admin/storage/retention-runs/{runId}',
      '/api/v1/admin/usage',
      '/api/v1/approvals',
      '/api/v1/auth/csrf',
      '/api/v1/auth/login',
      '/api/v1/auth/logout',
      '/api/v1/auth/me',
      '/api/v1/briefings',
      '/api/v1/briefings/{briefingId}',
      '/api/v1/cases',
      '/api/v1/cases/{caseId}',
      '/api/v1/cases/{caseId}/evidence',
      '/api/v1/cases/{caseId}/history',
      '/api/v1/cases/{caseId}/proposals',
      '/api/v1/cases/{caseId}/resolve-no-action',
      '/api/v1/cases/{caseId}/run',
      '/api/v1/cases/{caseId}/verification',
      '/api/v1/cases/{caseId}/verification/disagreement',
      '/api/v1/dashboard',
      '/api/v1/demo/reset',
      '/api/v1/demo/reset/{resetId}',
      '/api/v1/demo/reset/{resetId}/resume',
      '/api/v1/demo/scenarios',
      '/api/v1/demo/scenarios/{scenarioId}/launch',
      '/api/v1/documents',
      '/api/v1/documents/{documentId}',
      '/api/v1/documents/{documentId}/content',
      '/api/v1/documents/{documentId}/extraction',
      '/api/v1/documents/{documentId}/pages',
      '/api/v1/documents/{documentId}/structured-extractions',
      '/api/v1/documents/{documentId}/structured-extractions/latest',
      '/api/v1/evaluations',
      '/api/v1/evaluations/{runId}',
      '/api/v1/evidence/{evidenceId}',
      '/api/v1/knowledge',
      '/api/v1/knowledge/index-batches',
      '/api/v1/knowledge/index-batches/latest',
      '/api/v1/knowledge/index-status',
      '/api/v1/knowledge/query-jobs',
      '/api/v1/knowledge/query-jobs/{jobId}',
      '/api/v1/knowledge/search',
      '/api/v1/knowledge/{documentId}',
      '/api/v1/knowledge/{documentId}/publish',
      '/api/v1/knowledge/{documentId}/revoke',
      '/api/v1/proposals/{proposalId}',
      '/api/v1/proposals/{proposalId}/approve',
      '/api/v1/proposals/{proposalId}/clarification',
      '/api/v1/proposals/{proposalId}/progress',
      '/api/v1/proposals/{proposalId}/reanalyse',
      '/api/v1/proposals/{proposalId}/reject',
      '/api/v1/runs/{runId}',
      '/api/v1/runs/{runId}/cancel',
      '/api/v1/runs/{runId}/events',
      '/api/v1/runs/{runId}/events/page',
      '/api/v1/runs/{runId}/resume',
      '/api/v1/sandbox',
    ]);
    expect(document['x-nexus-implementation-status']).toMatchObject({
      stage: 'F73',
      httpControllers:
        'auth, case reads, durable case intake, proposal create/edit/read and progress read, human decisions/clarification/reanalysis, no-action control, run control and run read/SSE, document upload/list/detail/content, extraction read/pages and extraction corrections, standalone structured-extraction commands and job reads, knowledge catalog/ingest/publication/revocation, document detail and index status, and lexical search, dashboard snapshot and worker briefing, replay demo catalog and launch, admin sandbox reset request/status/resume, verification review read and disagreement, runtime capabilities and model configuration admin, bounded model-revision, usage and runtime-limit administration, admin failure inspection with safe dead-letter retry, admin storage retention/holds status and run request, and versioned offline evaluation catalog/run/report reads and offline-run start',
    });
    const upload = document.paths['/api/v1/documents'] as {
      post: {
        requestBody: {
          content: {
            'multipart/form-data': { schema: { required?: string[] } };
          };
        };
      };
    };
    expect(
      upload.post.requestBody.content['multipart/form-data'].schema.required,
    ).toContain('file');
    for (const readPath of [
      '/api/v1/runs/{runId}',
      '/api/v1/runs/{runId}/events/page',
      '/api/v1/runs/{runId}/events',
    ]) {
      const operation = document.paths[readPath] as {
        get: { responses: Record<string, unknown> };
      };
      expect(operation.get.responses['409'], readPath).toBeDefined();
      expect(operation.get.responses['503'], readPath).toBeDefined();
    }
    expect(Object.keys(document.components.schemas)).toEqual(
      expect.arrayContaining([
        'Money',
        'Problem',
        'ActionDraftPlan',
        'ActionRevision',
        'GatewayResult',
        'UiDescriptor',
        'EventEnvelope',
      ]),
    );

    const refs = [...JSON.stringify(document).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)]
      .map((match) => match[1])
      .filter((name): name is string => typeof name === 'string');
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(document.components.schemas[ref], ref).toBeDefined();
    }

    const money = document.components.schemas['Money'] as {
      properties: { amountMinor: { pattern: string } };
    };
    const cost = document.components.schemas['Cost'] as {
      properties: { amountMicrousd: { pattern: string } };
    };
    const moneyPattern = new RegExp(money.properties.amountMinor.pattern);
    const costPattern = new RegExp(cost.properties.amountMicrousd.pattern);
    expect(moneyPattern.test('1000000000000')).toBe(true);
    expect(moneyPattern.test('1000000000001')).toBe(false);
    expect(moneyPattern.test('-0')).toBe(false);
    expect(costPattern.test('0')).toBe(true);
    expect(costPattern.test('-1')).toBe(false);
  });
});
