import type {
  JsonValue,
  ToolInvocationContext,
  ToolTrace,
} from '@nexus/contracts';

/**
 * Trusted native read/compute tool boundary used by the model gateway when a
 * provider requests a tool call. Implementations must validate the name,
 * arguments, permissions, sandbox and bounded result through the shared
 * registry; the model never executes anything itself.
 */
export interface NativeToolDispatcherPort {
  schemaFor(name: string): unknown;
  execute(input: {
    readonly name: string;
    readonly arguments: JsonValue;
    readonly context: ToolInvocationContext;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly output: JsonValue; readonly trace: ToolTrace }>;
}
