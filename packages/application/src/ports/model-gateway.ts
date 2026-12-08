import type {
  GatewayInvocationOptions,
  GatewayRequest,
  GatewayResult,
} from '@nexus/contracts';

/**
 * Business-facing model gateway port. Concrete replay/live adapters live in
 * @nexus/ai; application code only depends on this narrow interface.
 */
export interface ModelGatewayPort {
  invoke(
    request: GatewayRequest,
    options?: GatewayInvocationOptions,
  ): Promise<GatewayResult>;
}
