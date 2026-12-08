import { describe, expect, it } from 'vitest';
import type { Actor } from '@nexus/contracts';
import { assertOperationAuthorization } from '../../apps/api/src/execution/controller.js';

function actor(roles: Actor['roles']): Actor {
  return { kind: 'human', id: 'f84-role-test', roles };
}

describe('F84 operation admission authorization', () => {
  it('lets an administrator admit indexing without operator permissions', () => {
    expect(() =>
      assertOperationAuthorization(actor(['admin', 'viewer']), 'indexing'),
    ).not.toThrow();
  });

  it('keeps other operation kinds operator-owned', () => {
    expect(() =>
      assertOperationAuthorization(actor(['admin', 'viewer']), 'supply'),
    ).toThrow(/Required role/);
    expect(() =>
      assertOperationAuthorization(actor(['admin', 'viewer']), 'assistant'),
    ).toThrow(/Required role/);
  });

  it('keeps operator authorization for the operations it owns', () => {
    expect(() =>
      assertOperationAuthorization(actor(['operator']), 'supply'),
    ).not.toThrow();
    expect(() =>
      assertOperationAuthorization(actor(['operator']), 'indexing'),
    ).not.toThrow();
  });
});
