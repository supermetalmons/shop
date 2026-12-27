import assert from 'node:assert/strict';
import test from 'node:test';
import { validateBoxMinterInitInputs } from '../../../scripts/shared/deploymentInputValidation.ts';

const drop = {
  maxPerTx: 15,
  priceSol: 0.5,
  discountPriceSol: 0.01,
  namePrefix: '🎁🎁',
  figureNamePrefix: '🎁🎁🎁',
  symbol: 'é'.repeat(5),
  metadataBase: 'https://example.org/' + 'é'.repeat(38),
};

test('box minter accepts the transaction and UTF-8 limits and returns both prices in lamports', () => {
  assert.deepEqual(validateBoxMinterInitInputs(drop), {
    priceLamports: 500_000_000n,
    discountPriceLamports: 10_000_000n,
  });
  for (const field of ['namePrefix', 'figureNamePrefix', 'symbol', 'metadataBase'] as const) {
    assert.throws(
      () => validateBoxMinterInitInputs({ ...drop, [field]: drop[field] + 'x' }),
      new RegExp(`${field}.*UTF-8 bytes`),
    );
  }
});

test('box minter requires an integer maxPerTx from 1 through 15', () => {
  validateBoxMinterInitInputs({ ...drop, maxPerTx: 1 });
  for (const maxPerTx of [0, 1.5, 16, 257]) {
    assert.throws(() => validateBoxMinterInitInputs({ ...drop, maxPerTx }), /maxPerTx/);
  }
});

test('box minter checks both prices for positive safe lamports before encoding', () => {
  for (const field of ['priceSol', 'discountPriceSol']) {
    for (const price of [-1, 0, 0.49e-9, NaN, Infinity, 1e7]) {
      assert.throws(
        () => validateBoxMinterInitInputs({ ...drop, [field]: price }),
        new RegExp(`${field}.*lamports`),
      );
    }
  }
});

test('box minter compares rounded lamports and accepts equal prices', () => {
  const minimum = { ...drop, priceSol: 0.5e-9, discountPriceSol: 1.49e-9 };
  assert.deepEqual(validateBoxMinterInitInputs(minimum), {
    priceLamports: 1n,
    discountPriceLamports: 1n,
  });
  assert.throws(
    () => validateBoxMinterInitInputs({ ...minimum, discountPriceSol: 1.5e-9 }),
    /discountPriceSol.*priceSol/,
  );
  validateBoxMinterInitInputs({ ...drop, priceSol: 1_000_000, discountPriceSol: 1_000_000 });
});

test('box minter requires a metadata root with the on-chain URI syntax', () => {
  for (const metadataBase of ['http://localhost:3000/b', 'ipfs://bafycompactdrop/rf']) {
    validateBoxMinterInitInputs({ ...drop, metadataBase });
  }
  for (const metadataBase of [
    'HTTPS://example.org/drop',
    'https://example.org/drop name',
    'https://example.org/collection',
    'https://example.org/b1',
    'https://example.org/f2',
    'ipfs://bafycompactdrop/rb3',
    'ipfs://bafycompactdrop/rf4',
    'https://example.org/collection.json',
    'https://example.org/drop?file=1',
  ]) {
    assert.throws(() => validateBoxMinterInitInputs({ ...drop, metadataBase }), /metadataBase/);
  }
});
