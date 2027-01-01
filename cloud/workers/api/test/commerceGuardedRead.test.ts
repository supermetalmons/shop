import assert from 'node:assert/strict';
import test from 'node:test';
import { executeGuardedCommerceRead } from '../src/commerceGuardedRead.ts';
import { CommerceRepositoryError } from '../src/commerceRepositoryTypes.ts';
import { createCommerceD1Harness, type CommerceD1CallObservation } from './commerceD1Harness.ts';

test('guarded reads validate runtime authority in the same batch as the data read', async t => {
  const calls: CommerceD1CallObservation[] = [];
  const { db, database } = createCommerceD1Harness({ observeCall: call => calls.push(call) });
  t.after(() => database.close());
  const result = await executeGuardedCommerceRead(db, () => db.prepare('SELECT 1 AS data'));
  assert.equal(result.results[0].data, 1);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.method, 'batch');
  assert.equal(call.statements.length, 2);
  assert.match(call.statements[0].sql, /commerce_runtime_authority/);
  assert.equal(call.statements[1].sql, 'SELECT 1 AS data');
});

test('every preparation and execution failure is logged once with its original cause', async t => {
  for (const phase of ['authority', 'data', 'batch']) {
    await t.test(phase, async t => {
      const cause = new Error(`${phase} failed`);
      const log = t.mock.method(console, 'error', () => {});
      const { db, database } = createCommerceD1Harness();
      t.after(() => database.close());
      const fail = () => { throw cause; };
      if (phase === 'authority') t.mock.method(db, 'prepare', fail);
      if (phase === 'batch') t.mock.method(db, 'batch', fail);
      await assert.rejects(executeGuardedCommerceRead(db, phase === 'data' ? fail : () => db.prepare('SELECT 1')), (error: unknown) => {
        assert.ok(error instanceof CommerceRepositoryError);
        assert.equal(error.code, 'unavailable');
        assert.equal(error.cause, cause);
        return true;
      });
      assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [[{
        event: 'commerce_d1_read_failed',
        error: { name: 'Error', message: cause.message },
      }]]);
    });
  }
});
