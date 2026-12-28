import assert from 'node:assert/strict';
import test from 'node:test';
import { decodedBoxMinterConfig } from '../../../../tests/helpers/boxMinterConfig.ts';
import { DEPLOYMENT_DROPS, projectDeploymentPaymentRouting } from '../../../../shared/deploymentRegistry.ts';
import { API_DROPS } from '../src/dropConfig.ts';
import { matchesCommittedDropConfig } from '../../../../shared/committedDropConfig.ts';
import { miNoteDropFixture } from '../../../../tests/helpers/miNoteDropFixture.ts';

test('committed configuration matches API projections and reveal payment adapters for every registered drop', () => {
  for (const [dropId, drop] of Object.entries(DEPLOYMENT_DROPS)) {
    const decoded = decodedBoxMinterConfig(API_DROPS[dropId]);
    assert.equal(matchesCommittedDropConfig(decoded, API_DROPS[dropId]), true, dropId);
    assert.equal(matchesCommittedDropConfig(decoded, { ...drop, ...projectDeploymentPaymentRouting(drop) }), true, dropId);
  }
});

test('two-config validation requires exact role values and keeps operations minting disabled', () => {
  const drop = miNoteDropFixture();
  const expected = { ...drop, ...projectDeploymentPaymentRouting(drop) };
  const mint = decodedBoxMinterConfig(expected, 'mint');
  const operations = decodedBoxMinterConfig(expected, 'operations');
  assert.equal(matchesCommittedDropConfig(mint, expected, 'mint'), true);
  assert.equal(matchesCommittedDropConfig(operations, expected, 'operations'), true);
  assert.equal(matchesCommittedDropConfig(mint, expected, 'operations'), false);
  assert.equal(matchesCommittedDropConfig(operations, expected, 'mint'), false);
  for (const changed of [{ started: true }, { minted: 1 }, { maxSupply: 704 }, { itemsPerBox: 0 }]) {
    assert.equal(matchesCommittedDropConfig({ ...operations, ...changed }, expected, 'operations'), false);
  }
});

test('committed configuration rejects each shared field mismatch and accepts configured metadata aliases', () => {
  const expected = { ...Object.values(API_DROPS)[0], metadataBaseAliases: ['https://example.com/prior/'] };
  const decoded = decodedBoxMinterConfig(expected);
  const differentKey = new Uint8Array(32).fill(7);
  for (const changed of [
    { coreCollection: differentKey }, { treasury: differentKey },
    { itemsPerBox: decoded.itemsPerBox + 1 }, { maxSupply: decoded.maxSupply + 1 },
    { discountMintsPerWallet: decoded.discountMintsPerWallet + 1 },
    { uriBase: 'https://example.com/unrelated/' }, { paymentRouting: undefined },
  ]) assert.equal(matchesCommittedDropConfig({ ...decoded, ...changed }, expected), false, JSON.stringify(changed));
  assert.equal(matchesCommittedDropConfig({ ...decoded, uriBase: 'https://example.com/prior/' }, expected), true);
});

test('committed configuration checks routing schema, receiver, ordered recipients and percentages', () => {
  const expected = Object.values(API_DROPS).find((drop) => drop.paymentRouting)!;
  assert.ok(expected);
  const decoded = decodedBoxMinterConfig(expected);
  const routing = decoded.paymentRouting!;
  assert.equal(routing.schema, 'split-payments-v1');
  const differentKey = new Uint8Array(32).fill(7);
  const recipients = routing.mintProceeds;
  for (const paymentRouting of [
    { ...routing, schema: 'legacy' as const },
    { ...routing, deliveryPaymentReceiver: differentKey },
    { ...routing, mintProceeds: recipients.slice(1) },
    { ...routing, mintProceeds: [...recipients].reverse() },
    { ...routing, mintProceeds: recipients.map((recipient, index) => index ? recipient : { ...recipient, address: differentKey }) },
    { ...routing, mintProceeds: recipients.map((recipient, index) => index ? recipient : { ...recipient, percentage: recipient.percentage + 1 }) },
  ]) assert.equal(matchesCommittedDropConfig({ ...decoded, paymentRouting }, expected), false);
  assert.equal(matchesCommittedDropConfig(decoded, { ...expected, paymentRouting: undefined }), false);
});
