import type { AssistantService } from '@nexus/application/assistant/service';

export const NEXUS_ASSISTANT = 'NEXUS_ASSISTANT';

export interface AssistantApi {
  readonly service: AssistantService;
}
