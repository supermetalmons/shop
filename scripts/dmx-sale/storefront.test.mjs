import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {configureStorefront} from './storefront.mjs';
import v2 from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};

test('the mainnet storefront starts hidden and can be published and hidden idempotently', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../../cloud/workers/api/ops-migrations/0023_dmx_mainnet_storefront.sql', import.meta.url), 'utf8'));
  const control = (...args) => configureStorefront(args, sql => db.prepare(sql).all(), {active: () => v2});
  assert.equal(control().storefrontVisible, false);
  for (const command of ['show', 'show', 'hide', 'hide']) {
    const expected = command === 'show';
    assert.equal(control(command).storefrontVisible, expected);
    assert.equal(control('status').storefrontVisible, expected);
  }
  assert.throws(() => control('open'));
  assert.throws(() => control('show', 'extra'));
});

test('pre-binding V3 visibility requires the frozen target and never overwrites the V2 row', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../../cloud/workers/api/ops-migrations/0023_dmx_mainnet_storefront.sql', import.meta.url), 'utf8'));
  const controller = '0x' + 'ab'.repeat(20);
  let current = v2;
  const control = (...args) => configureStorefront(args, sql => db.prepare(sql).all(), {
    active: () => current, staged: () => controller,
  });
  assert.equal(control('show').controller, v2.controller);
  assert.equal(control('status', '--controller', controller).storefrontVisible, false);
  assert.equal(control('show', '--controller', controller).storefrontVisible, true);
  assert.equal(control('status').controller, v2.controller);
  current = {controller};
  assert.equal(control().storefrontVisible, true);
  assert.equal(control('hide').storefrontVisible, false);
  assert.equal(control('status', '--controller', v2.controller).storefrontVisible, true);
  assert.throws(() => control('show', '--controller', '0x' + '12'.repeat(20)), /frozen/);
  assert.throws(() => control('show', '--controller', controller, '--controller', v2.controller), /one controller/);
  assert.throws(() => control('show', '--controller', 'invalid'));
  assert.equal(control().storefrontVisible, false);
});
