import assert from 'node:assert/strict';
import test from 'node:test';
import { runDeliveryRecoveryStateControl } from '../../scripts/ops/deliveryRecoveryStateControl.ts';
import { runNotificationOutboxControl } from '../../scripts/ops/notificationOutboxControl.ts';
import { runPackStatusOutboxControl } from '../../scripts/ops/packStatusOutboxControl.ts';
import { runStripeCheckoutStateControl } from '../../scripts/ops/stripeCheckoutStateControl.ts';
import { readCommerceMigrations, replayCommerceMigrations } from '../../scripts/shared/commerceMigrationReplay.ts';
import { commerceTestQuery } from '../helpers/commerceDatabase.ts';

const inspectors = [runNotificationOutboxControl, runStripeCheckoutStateControl,
  runPackStatusOutboxControl, runDeliveryRecoveryStateControl];

test('storage diagnostics on 0062 report inactive controls without initializing them', async t => {
  const database = replayCommerceMigrations(readCommerceMigrations().slice(0, 62));
  t.after(() => database.close());
  const read = commerceTestQuery(database);
  const query = (sql: string) => {
    assert.match(sql, /^SELECT\b/);
    return read(sql);
  };
  for (const inspect of inspectors) {
    const status = await inspect(['status'], { query });
    assert.equal(status.mode, 'legacy');
    assert.equal(status.preparation, 'idle');
    assert.match(status.validationError ?? '', /Storage is not initialized.*commerce_operations\.md/);
    assert.deepEqual(status.groups, []);
  }
});

test('storage inspectors reject future source revisions before reading business records', async t => {
  const database = replayCommerceMigrations(readCommerceMigrations());
  t.after(() => database.close());
  database.exec('UPDATE commerce_authority_control SET documents_revision = 5');
  const read = commerceTestQuery(database);
  for (const inspect of inspectors) {
    const summary = await inspect(['summary'], { query: read });
    assert.equal(summary.validation, 'not_run');
    assert.equal(summary.sourceDocumentsRevision, 0);
    assert.equal(summary.documentsRevision, 5);
    for (const command of ['status', 'validate', 'summary']) {
      let reads = 0;
      const query = (sql: string) => {
        reads++;
        return read(sql).map(row => ({ ...row, source_documents_revision: 6 }));
      };
      await assert.rejects(inspect([command], { query }), /source revision exceeds/, `${inspect.name} ${command}`);
      assert.equal(reads, 1);
    }
  }
});
