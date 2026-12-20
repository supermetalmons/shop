import assert from 'node:assert/strict';
import test from 'node:test';
import { DudeAssignmentPoolExhaustedError, pickDudeIdsForAssignment } from '../../../../shared/assignDudesPicker.ts';
import { CARD_NFT_2_MAX_CARD_ID } from '../../../../shared/cardNft2AssetCore.ts';
import {
  CARD_NFT_2_AS_GOOD_AS_SUPER_RARE_CARD_ID_SET as rare,
  CARD_NFT_2_COMMON_CARD_ID_SET as common,
} from '../../../../shared/cardNft2RevealIds.ts';
import { createInventoryPicker, type InventoryWord } from '../src/commerceInventoryPicker.ts';

function inventory(ids: number[], positions: number[]) {
  const words: InventoryWord[] = [];
  for (const [index, id] of ids.entries()) {
    const position = positions[index];
    const start = position - position % 32;
    if (words.at(-1)?.start !== start) words.push({ start, available: 0, rare: 0, common: 0 });
    const word = words.at(-1)!;
    const bit = 2 ** (position - start);
    word.available += bit;
    if (rare.has(id)) word.rare += bit;
    if (common.has(id)) word.common += bit;
  }
  return words;
}

async function compareBoxes(
  dropFamily: string, ids: number[], positions: number[], fractions: number[], boxes: number, itemsPerBox: number,
) {
  const words = inventory(ids, positions);
  const picker = createInventoryPicker(words);
  const pool = [...ids];
  const positionById = new Map(ids.map((id, i) => [id, positions[i]]));
  const expectedCalls: number[] = [];
  const actualCalls: number[] = [];
  const rng = (calls: number[]) => (maximum: number) => {
    const fraction = fractions[calls.length % fractions.length];
    calls.push(maximum);
    return fraction * maximum;
  };
  assert.equal(picker.remaining, pool.length);
  for (let i = 0; i < boxes; i++) {
    const expected = await pickDudeIdsForAssignment({
      dropFamily, itemsPerBox, pool, maxDudeId: CARD_NFT_2_MAX_CARD_ID, randomInt: rng(expectedCalls), isAssigned: () => false,
    });
    const actual = await picker.pick(dropFamily, itemsPerBox, rng(actualCalls));
    assert.deepEqual(actual, expected.chosen.map(id => positionById.get(id)));
    assert.deepEqual(actualCalls, expectedCalls);
    assert.equal(picker.remaining, pool.length);
  }
  if (!pool.length) assert.ok(words.every(word => word.available === 0 && word.rare === 0 && word.common === 0));
}

const allCards = Array.from({ length: CARD_NFT_2_MAX_CARD_ID }, (_, i) => i + 1);
const neither = allCards.filter(id => !rare.has(id) && !common.has(id));

test('ranked inventory matches ordered draws across sparse words, high bits and bounded random indexes', async () => {
  const positions = [0, 1, 31, 32, 63, 95, 2 ** 32, Number.MAX_SAFE_INTEGER];
  for (const fractions of [[0], [1], [0.53, 0.12, 0.99], [NaN, Infinity, -1, 2]]) {
    await compareBoxes('mi_note_cards', [39, 12, 3, 192, 6, 91, 42, 17], positions, fractions, 4, 2);
  }
});

test('ranked rarity draws preserve interleaved common fallback, depleted extras and Fisher-Yates order', async () => {
  const r = [...rare].slice(0, 6);
  const c = [...common].slice(0, 6);
  const n = neither.slice(0, 6);
  const positions = [0, 31, 32, 63, 64, 159];
  for (const ids of [
    [r[0], n[0], r[1], n[1], r[2], n[2]],
    [c[0], r[0], n[0], r[1], c[1], n[1]],
    [n[0], c[0], n[1], c[1], c[2], c[3]],
    [c[0], r[0], c[1], r[1], c[2], r[2]],
    r, c, n,
  ]) {
    for (const fractions of [[0], [0.999], [0.7, 0.21, 0.8, 0.37, 0.19, 0.41]]) {
      await compareBoxes('card_nft_2', ids, positions, fractions, 2, 3);
    }
  }
});

test('a shipment of 32 boxes consumes one mutable full card inventory in array picker order', async () => {
  await compareBoxes('card_nft_2', allCards, allCards.map(id => id - 1), [0.51, 0.9999, 0, 0.12, 0.34, 0.78], 32, 3);
});

test('ranked inventory exhaustion reports selected positions and skips random calls for empty buckets', async () => {
  const picker = createInventoryPicker([{ start: 0, available: 0x80000001, rare: 0, common: 0x80000000 }]);
  const bounds: number[] = [];
  const draw = (maximum: number) => { bounds.push(maximum); return 0; };
  await assert.rejects(picker.pick('card_nft_2', 1, draw), (error: unknown) => {
    assert.ok(error instanceof DudeAssignmentPoolExhaustedError);
    assert.equal(error.bucket, 'as_good_as_super_rare');
    assert.equal(error.poolLen, 2);
    return true;
  });
  await assert.rejects(picker.pick('card_nft_2', 3, draw), (error: unknown) => {
    assert.ok(error instanceof DudeAssignmentPoolExhaustedError);
    assert.equal(error.bucket, 'any');
    assert.equal(error.poolLen, 0);
    assert.equal(error.candidatesChecked, 2);
    assert.equal(error.staleAssigned, 0);
    assert.deepEqual(error.chosen, [31, 0]);
    return true;
  });
  assert.deepEqual(bounds, [1, 1]);
  assert.equal(picker.remaining, 0);
});
