import assert from 'node:assert/strict';
import test from 'node:test';
import { LITTLE_SWAG_BOXES_FIGURE_MEDIA } from '../../../../shared/dropMediaDefaults.ts';
import { LITTLE_SWAG_BOXES_DROP_ID } from '../../../../shared/fulfillmentDuplicates.ts';
import { fulfillmentOrderFromRecord } from '../../../../shared/fulfillmentReadModel.ts';
import { getMediaIdForTokenId } from '../../../../shared/mediaMap.ts';
import { createDuplicateFigureSummary } from '../src/fulfillmentDuplicates.ts';

function loose(...ids: number[]) {
  return ids.map(refId => ({ kind: 'dude', refId }));
}

test('duplicates reserve one original until a copy ships and keep the smallest figure across batches', () => {
  const summary = createDuplicateFigureSummary();
  assert.deepEqual(summary.result(), []);
  summary.add({ documentId: '3', data: { items: loose(677), fulfillmentStatus: 'Preparing' } });
  assert.deepEqual(summary.result(), []);
  summary.add({ documentId: '2', data: { items: loose(344) } });
  const first = summary.result();
  assert.deepEqual(first, [{ figureId: 344, mediaId: 1, count: 1 }]);
  summary.add({ documentId: '1', data: { items: loose(1), fulfillmentStatus: 'Shipped' } });
  assert.deepEqual(summary.result(), [{ figureId: 1, mediaId: 1, count: 2 }]);
  assert.deepEqual(first, [{ figureId: 344, mediaId: 1, count: 1 }]);
});

test('groups sort by total occurrences then numeric media ID, independent of the displayed count', () => {
  const summary = createDuplicateFigureSummary();
  summary.add({ documentId: '1', data: { items: loose(90, 353, 686, 17, 350), fulfillmentStatus: 'Shipped' } });
  summary.add({ documentId: '2', data: { items: loose(2, 335, 668, 423, 10, 343, 676, 7) } });
  assert.deepEqual(summary.result(), [
    { figureId: 90, mediaId: 90, count: 1 },
    { figureId: 2, mediaId: 2, count: 2 },
    { figureId: 10, mediaId: 10, count: 2 },
  ]);
});

test('the first valid delivery wins, including legacy document IDs, packing replacements and undated orders', () => {
  const summary = createDuplicateFigureSummary();
  summary.add({ documentId: '8', data: { source: ' admin_irl_redeem ', items: loose(2, 335) } });
  summary.add({ documentId: '7', data: { source: 'dmx_redemption', items: loose(3, 336) } });
  summary.add({ documentId: '6', data: { deliveryId: 0, items: loose(4, 337) } });
  summary.add({ documentId: 'bad', data: { items: loose(5, 338) } });
  summary.add({ documentId: 'legacy', data: { deliveryId: '9.0', items: loose(6), fulfillmentStatus: 'Shipped' } });
  summary.add({ documentId: '9', data: { items: loose(7, 340) } });
  summary.add({ documentId: '1', data: { source: 'admin_receipt_issuance', items: loose(339), fulfillmentStatus: ' Shipped ' } });
  assert.deepEqual(summary.result(), [{ figureId: 6, mediaId: 6, count: 1 }]);
});

test('box counts match the fulfillment read model for repeated boxes, last claim wins, and loose figures', () => {
  const data = {
    items: [{ kind: 'dude', refId: '1.8' }, ...loose(1), { kind: 'box', refId: 5 }, { kind: 'box', refId: '5' },
      { kind: 'box', refId: 9 }, { kind: 'relic', refId: 1 }, null],
    irlClaims: [
      { boxId: 5, dudeIds: [2, 2] },
      { boxId: '5', dudeIds: [344, '677', 0, -3, 'bad', 4] },
      { boxId: 6, dudeIds: [3, 3] },
      { boxId: 9, dudeIds: [8, 8] },
      { boxId: 9 },
    ],
  };
  const order = fulfillmentOrderFromRecord('42', data, {
    dropId: LITTLE_SWAG_BOXES_DROP_ID, canViewSensitiveAddress: false, decryptAddress: () => assert.fail(),
  });
  assert.ok(order);
  const figures = [...order.looseDudes, ...order.boxes.flatMap(box => box.dudeIds)];
  assert.deepEqual(figures, [1, 1, 344, 677, 4, 344, 677, 4]);
  const summary = createDuplicateFigureSummary();
  summary.add({ documentId: '42', data });
  assert.deepEqual(summary.result(), [
    { figureId: 1, mediaId: 1, count: 5 },
    { figureId: 4, mediaId: 4, count: 1 },
  ]);
});

test('the complete collection matches the cyclic media map and all its overrides', () => {
  const summary = createDuplicateFigureSummary();
  const byMedia = new Map<number, number[]>();
  for (let figureId = 1; figureId <= 999; figureId++) {
    const mediaId = getMediaIdForTokenId(figureId, LITTLE_SWAG_BOXES_FIGURE_MEDIA)!;
    const ids = byMedia.get(mediaId) ?? [];
    ids.push(figureId);
    byMedia.set(mediaId, ids);
    summary.add({ documentId: String(figureId), data: { items: loose(figureId) } });
  }
  const expected = [...byMedia].filter(([, ids]) => ids.length > 1)
    .map(([mediaId, ids]) => ({ figureId: ids[0], mediaId, count: ids.length - 1 }))
    .sort((a, b) => b.count - a.count || a.mediaId - b.mediaId);
  assert.deepEqual(summary.result(), expected);
});
