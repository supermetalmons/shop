import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {configureStorefront} from './storefront.mjs';
import v3 from '../../releases/dmx-sale-mainnet-v3/deployment.json' with {type: 'json'};
import v2 from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};

test('the mainnet storefront starts hidden and can be published and hidden idempotently', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../../cloud/workers/api/ops-migrations/0023_dmx_mainnet_storefront.sql', import.meta.url), 'utf8'));
  const control = (...args) => configureStorefront(args, sql => db.prepare(sql).all());
  assert.deepEqual(control(), {chainId: 1, controller: v3.controller, storefrontVisible: false});
  assert.throws(() => control('show', '--controller', v2.controller));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM dmx_mainnet_storefront').get().count, 0);
  for (const command of ['show', 'show', 'hide', 'hide']) {
    const expected = command === 'show';
    assert.equal(control(command).storefrontVisible, expected);
    assert.equal(control('status').storefrontVisible, expected);
  }
  assert.throws(() => control('open'));
  assert.throws(() => control('show', 'extra'));
});
