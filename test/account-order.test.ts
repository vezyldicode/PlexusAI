import assert from 'node:assert/strict';
import test from 'node:test';
import { moveAccount } from '../ui/src/account-order.ts';
import { testHome } from './helpers.ts';

test('moving an account to the top persists its rank across providers', async () => {
  testHome('plexus-account-order');
  const { buildApi } = await import('../src/server/api.ts');
  const app = await buildApi('order-test');
  const headers = { 'x-plexus-token': 'order-test' };
  const list = async () => (await app.inject({ method: 'GET', url: '/api/accounts', headers })).json() as { id: string; priority: number }[];
  try {
    for (const [id, provider, priority] of [['z', 'claude', 10], ['a', 'mock', 10], ['m', 'mock', -1]]) {
      const response = await app.inject({ method: 'POST', url: '/api/accounts', headers, payload: { id, provider, priority } });
      assert.equal(response.statusCode, 200);
    }
    const ids = (await list()).map(a => a.id);
    assert.deepEqual(ids, ['m', 'a', 'z']);
    const order = moveAccount(ids, 2, 0);
    for (const [i, id] of order.entries()) {
      const response = await app.inject({ method: 'PATCH', url: `/api/accounts/${id}`, headers, payload: { priority: i + 1 } });
      assert.equal(response.statusCode, 200);
    }
    assert.deepEqual((await list()).map(a => [a.id, a.priority]), [['z', 1], ['m', 2], ['a', 3]]);
    assert.deepEqual(moveAccount(order, 0, 2), ids);
    assert.equal(moveAccount(order, 0, -1), order);
    assert.equal(moveAccount(order, 2, 3), order);
  } finally {
    await app.close();
  }
});
