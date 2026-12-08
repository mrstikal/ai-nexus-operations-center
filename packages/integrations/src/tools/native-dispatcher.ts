import { z } from 'zod';
import type { JsonValue } from '@nexus/contracts';
import type { NativeToolDispatcherPort } from '@nexus/application/ports/native-tools';
import type { ToolRegistryPort } from '@nexus/application/ports/tools';
import type { ToolDefinition } from './registry.js';

/**
 * F88 native-tool dispatcher. Tool definitions are serialized from the same
 * registry descriptors used by deterministic scenario steps, and execution is
 * delegated to the registry's validation of name, arguments, permissions,
 * sandbox and result bounds.
 */
export function createRegistryNativeToolDispatcher(input: {
  readonly definitions: readonly ToolDefinition[];
  readonly registry: ToolRegistryPort;
}): NativeToolDispatcherPort {
  const byName = new Map<string, ToolDefinition>(
    input.definitions.map((definition) => [
      String(definition.descriptor.name),
      definition,
    ]),
  );
  const schemas = new Map<string, unknown>();
  return {
    schemaFor(name: string): unknown {
      const cached = schemas.get(name);
      if (cached !== undefined) {
        return cached;
      }
      const definition = byName.get(name);
      if (!definition) {
        throw new Error(`Native tool ${name} is not registered`);
      }
      const schema = z.toJSONSchema(definition.argumentSchema);
      schemas.set(name, schema);
      return schema;
    },

    async execute({ name, arguments: args, context, signal }) {
      const outcome = await input.registry.executeTool(name, args, context, {
        ...(signal === undefined ? {} : { signal }),
      });
      return {
        output: outcome.output as JsonValue,
        trace: outcome.trace,
      };
    },
  };
}
