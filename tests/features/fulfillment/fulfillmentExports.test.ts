import test from 'node:test';
import assert from 'node:assert/strict';
import { LITTLE_SWAG_BOXES_FIGURE_CLEAN_BASE_URL } from '../../../src/config/dropMediaDefaults.ts';
import { FRONTEND_DROPS } from '../../../src/config/deployment.ts';
import {
  buildFulfillmentAddressExport,
  buildFulfillmentCardClaimSecretCodeExportEntry,
  buildFulfillmentExportFilename,
  buildFulfillmentOrdersExport,
  buildFulfillmentSecretCodeExportEntry,
  buildFulfillmentSecretCodeExportEntries,
  countFulfillmentSecretCodeExportEntries,
  formatFulfillmentAddressText,
} from '../../../src/lib/fulfillmentExports.ts';
import { normalizeBoxDisplayImage } from '../../../src/lib/dropContent.ts';
import { figureMetadataCacheKey } from '../../../src/lib/figureMetadata.ts';
import { resolveAppRoute } from '../../../src/routes.ts';
import { fulfillmentProductForDrop } from '../../../shared/fulfillmentProducts.ts';
import { fulfillmentOrderFromRecord } from '../../../shared/fulfillmentReadModel.ts';
import { ADMIN_IRL_REDEEM_DELIVERY_ORDER_SOURCE } from '../../../shared/fulfillmentSources.ts';
import { parseShipStationShipTo } from '../../../shared/shipstationAddress.ts';
import {
  filterFulfillmentOrdersByVisibility,
} from '../../../src/lib/fulfillmentOrderVisibility.ts';
import type { FulfillmentOrder } from '../../../src/types.ts';

const cardDrop = FRONTEND_DROPS.card_nft_2;
const littleSwagBoxesDrop = FRONTEND_DROPS.little_swag_boxes;
const hoodieDrop = FRONTEND_DROPS.little_swag_hoodies;
const dropById = new Map([
  [cardDrop.dropId, cardDrop],
  [littleSwagBoxesDrop.dropId, littleSwagBoxesDrop],
  [hoodieDrop.dropId, hoodieDrop],
]);

function cardOrder(overrides?: Partial<FulfillmentOrder>): FulfillmentOrder {
  return {
    dropId: cardDrop.dropId,
    deliveryId: 7,
    owner: 'owner-wallet',
    status: 'ready_to_ship',
    processedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    fulfillmentStatus: 'Preparing',
    fulfillmentInternalStatus: 'internal-note',
    fulfillmentUpdatedAt: Date.UTC(2026, 0, 3),
    address: {
      full: 'Ada Lovelace\n123 Main St\nUS',
      email: 'ada@example.com',
      phone: '+1 555 0100',
      country: 'US',
      countryCode: 'US',
      encrypted: 'cipher-text',
      hint: 'A...US',
      label: 'home',
    },
    boxes: [
      {
        boxId: 11,
        claimCode: 'legacy-code',
        receiptClaimCode: 'PACK-SECRET-1',
        receiptClaimStatus: 'unclaimed',
        assetId: 'asset-11',
        dudeIds: [11133, 11134],
      },
    ],
    looseDudes: [42],
    relics: [],
    cardClaims: [],
    ...overrides,
  };
}

test('buildFulfillmentOrdersExport keeps fulfillment-visible data without address internals', () => {
  const payload = buildFulfillmentOrdersExport([cardOrder()], { dropById });

  assert.deepEqual(payload, [
    {
      orderId: 'card_nft_2:7',
      country: 'United States',
      boxes: [
        {
          secretCode: 'PACK-SECRET-1',
          style: 'yellow',
          figures: [11133, 11134],
        },
      ],
      looseFigures: [42],
    },
  ]);

  const serialized = JSON.stringify(payload);
  assert.doesNotMatch(serialized, /123 Main St/);
  assert.doesNotMatch(serialized, /ada@example.com/);
  assert.doesNotMatch(serialized, /\+1 555 0100/);
  assert.doesNotMatch(serialized, /cipher-text/);
  assert.doesNotMatch(serialized, /A\.\.\.US/);
  assert.doesNotMatch(serialized, /owner-wallet/);
  assert.doesNotMatch(serialized, /ready_to_ship/);
  assert.doesNotMatch(serialized, /internal-note/);
  assert.doesNotMatch(serialized, /fulfillmentStatus/);
  assert.doesNotMatch(serialized, /countryCode/);
  assert.doesNotMatch(serialized, /deliveryId/);
  assert.doesNotMatch(serialized, /dropId/);
  assert.doesNotMatch(serialized, /boxId/);
  assert.doesNotMatch(serialized, /label/);
});

test('Ethereum fulfillment exports preserve fixed artwork numbers and link codes to the correct receipt', () => {
  const figures = Array.from({ length: 31 }, (_, index) => 111081 + index);
  const order = cardOrder({ dropId: '111k_devnet', source: 'ethereum', boxes: [{ boxId: 5555,
    claimCode: 'ABCDEF123456', dudeIds: figures }], looseDudes: [821, 840] });
  const [exported] = buildFulfillmentOrdersExport([order], { dropById });
  assert.deepEqual(exported.boxes, [{ secretCode: 'ABCDEF123456', figures }]);
  assert.deepEqual(exported.looseFigures, [821, 840]);
  const [entry] = buildFulfillmentSecretCodeExportEntries([order], { dropById });
  assert.equal(entry.claimUrl, 'https://mons.shop/111k_devnet?receiptId=2005555&claim=ABCDEF123456');
  assert.equal(entry.boxId, 5555);
  assert.equal(entry.secretCode, 'ABCDEF123456');
  assert.equal(entry.orderId, '111k_devnet:7');
  for (const status of ['claimed', 'pending']) {
    order.boxes[0].receiptClaimStatus = status;
    assert.equal(buildFulfillmentSecretCodeExportEntry({ order, boxIndex: 0, options: { dropById } }), null);
    assert.deepEqual(buildFulfillmentSecretCodeExportEntries([order], { dropById }), []);
    assert.equal(countFulfillmentSecretCodeExportEntries([order]), 0);
  }
});

test('disabling 111K claim codes preserves packing data and suppresses every code export', t => {
  const order = cardOrder({ dropId: '111k_devnet', source: 'ethereum',
    boxes: [{ boxId: 1, claimCode: 'ABCDEF123456', dudeIds: [111112, 111113] }], looseDudes: [42], relics: [1, 18] });
  const product = fulfillmentProductForDrop(order.dropId);
  assert.ok(product);
  t.mock.property(product, 'claimCodes', 'none');

  assert.equal(countFulfillmentSecretCodeExportEntries([order]), 0);
  assert.equal(buildFulfillmentSecretCodeExportEntry({ order, boxIndex: 0, options: { dropById } }), null);
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([order], { dropById }), []);
  assert.deepEqual(buildFulfillmentOrdersExport([order], { dropById }), [{
    orderId: '111k_devnet:7', country: 'United States', boxes: [{ figures: [111112, 111113] }],
    looseFigures: [42], relics: [1, 18],
  }]);
});

test('unregistered products cannot export box or card codes through the Solana fallback', () => {
  const order = cardOrder({ dropId: 'unknown', cardClaims: [{ figureId: 42, receiptClaimCode: 'CARD-SECRET' }] });
  assert.equal(countFulfillmentSecretCodeExportEntries([order]), 0);
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([order]), []);
  const [packing] = buildFulfillmentOrdersExport([order], { dropById });
  assert.equal(packing.boxes?.length, 1);
  assert.equal(Object.hasOwn(packing.boxes![0], 'secretCode'), false);
});

test('single and bulk 111K codes open the correct receipt at both ends of the crate range', () => {
  const order = cardOrder({ dropId: '111k_devnet', source: 'ethereum', boxes: [
    { boxId: 1, claimCode: 'abcdef123456', dudeIds: [1] },
    { boxId: 5555, claimCode: '0123456789AB', dudeIds: [111111] },
  ] });
  const entries = buildFulfillmentSecretCodeExportEntries([order], { dropById });
  assert.equal(entries.length, 2);
  for (const [boxIndex, receiptId] of ['2000001', '2005555'].entries()) {
    const single = buildFulfillmentSecretCodeExportEntry({ order, boxIndex, options: { dropById } });
    assert.equal(single?.claimUrl, entries[boxIndex].claimUrl);
    const route = resolveAppRoute(new URL(entries[boxIndex].claimUrl));
    assert.equal(route.ethereum?.page, '111k');
    assert.equal(route.ethereumClaimReceiptId, receiptId);
    assert.equal(route.ethereumClaimCode, order.boxes[boxIndex].claimCode?.toUpperCase());
    assert.equal(route.claimDeepLinkCode, null);
  }
});

test('111K routes ignore out-of-range and malformed receipt claims while retaining checkout returns', () => {
  for (const [receiptId, claim] of [
    ['2000000', 'ABCDEF123456'], ['2005556', 'ABCDEF123456'], ['02000001', 'ABCDEF123456'],
    ['2000001.0', 'ABCDEF123456'], ['2000001', 'ABCDEF12345'], ['2000001', 'ABCDEF12345G'],
  ]) {
    const search = new URLSearchParams({ receiptId, claim, checkout_id: 'checkout' }).toString();
    const route = resolveAppRoute({ pathname: '/111k_devnet', search });
    assert.equal(route.ethereumCheckoutReturnId, 'checkout');
    assert.equal(route.ethereumClaimReceiptId, undefined);
    assert.equal(route.ethereumClaimCode, undefined);
  }
});

test('111K exports reject nonexistent crate receipts before producing a claim link', () => {
  for (const boxId of [0, 5556, 6601, 6701]) {
    const order = cardOrder({ dropId: '111k_devnet', source: 'ethereum',
      boxes: [{ boxId, claimCode: 'ABCDEF123456', dudeIds: [] }] });
    assert.throws(() => buildFulfillmentSecretCodeExportEntry({ order, boxIndex: 0 }), /Invalid item number/);
    assert.throws(() => buildFulfillmentSecretCodeExportEntries([order]), /Invalid item number/);
  }
});

test('Ethereum relic exports retain relic numbers without generating contents or secret codes', () => {
  const order = cardOrder({ dropId: '111k_devnet', source: 'ethereum', boxes: [], looseDudes: [], relics: [1, 18] });
  assert.deepEqual(buildFulfillmentOrdersExport([order], { dropById }), [{
    orderId: '111k_devnet:7', country: 'United States', relics: [1, 18],
  }]);
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([order], { dropById }), []);
  assert.equal(countFulfillmentSecretCodeExportEntries([order]), 0);
  assert.equal(buildFulfillmentSecretCodeExportEntry({ order, boxIndex: 0, options: { dropById } }), null);
});

test('fulfillment exports contain only orders from the selected visibility list', () => {
  const standardOrder = cardOrder({ deliveryId: 7 });
  const redeemedOrder = cardOrder({
    deliveryId: 8,
    source: ADMIN_IRL_REDEEM_DELIVERY_ORDER_SOURCE,
    fulfillmentStatus: 'Shipped',
  });
  const orders = [standardOrder, redeemedOrder];

  assert.deepEqual(
    buildFulfillmentOrdersExport(filterFulfillmentOrdersByVisibility(orders, 'redeemed_for_irl'), { dropById }).map(
      (order) => order.orderId,
    ),
    ['card_nft_2:8'],
  );
  assert.deepEqual(
    buildFulfillmentOrdersExport(filterFulfillmentOrdersByVisibility(orders, 'all'), { dropById }).map(
      (order) => order.orderId,
    ),
    ['card_nft_2:7'],
  );
});

test('buildFulfillmentOrdersExport keeps direct-delivery box secrets without hidden assigned figures', () => {
  const payload = buildFulfillmentOrdersExport(
    [
      cardOrder({
        dropId: hoodieDrop.dropId,
        deliveryId: 8,
        fulfillmentStatus: undefined,
        address: { full: '***', email: 'hidden@example.com', phone: '+90 555 0100', countryCode: 'TR' },
        boxes: [{ boxId: 16, claimCode: 'HOODIE-SECRET', dudeIds: [99] }],
        looseDudes: [],
      }),
    ],
    { dropById },
  );

  assert.deepEqual(payload, [
    {
      orderId: 'little_swag_hoodies:8',
      country: 'Turkey',
      boxes: [
        {
          secretCode: 'HOODIE-SECRET',
          variant: 'XL',
        },
      ],
    },
  ]);
  assert.equal('email' in payload[0], false);
  assert.equal('phone' in payload[0], false);
  assert.equal('looseFigures' in payload[0], false);
  const directDeliveryBox = payload[0].boxes?.[0];
  assert.ok(directDeliveryBox);
  assert.equal('figures' in directDeliveryBox, false);

  const standardBox = buildFulfillmentOrdersExport([cardOrder()], { dropById })[0].boxes?.[0];
  assert.ok(standardBox);
  assert.equal('variant' in standardBox, false);
  assert.equal('style' in directDeliveryBox, false);
});

test('buildFulfillmentOrdersExport omits empty boxes and loose figure fields', () => {
  const payload = buildFulfillmentOrdersExport(
    [
      cardOrder({
        boxes: [],
        looseDudes: [],
      }),
    ],
    { dropById },
  );

  assert.deepEqual(payload, [
    {
      orderId: 'card_nft_2:7',
      country: 'United States',
    },
  ]);
});

test('buildFulfillmentOrdersExport includes card-claim figures exactly once', () => {
  const payload = buildFulfillmentOrdersExport(
    [
      cardOrder({
        boxes: [],
        looseDudes: [42, 99],
        cardClaims: [{ figureId: 42, receiptClaimCode: 'CARD-SECRET-42' }],
      }),
      cardOrder({
        deliveryId: 8,
        boxes: [],
        looseDudes: [],
        cardClaims: [{ figureId: 101, receiptClaimCode: 'CARD-SECRET-101' }],
      }),
    ],
    { dropById },
  );

  assert.deepEqual(payload[0].looseFigures, [42, 99]);
  assert.deepEqual(payload[1].looseFigures, [101]);
});

test('buildFulfillmentOrdersExport exports numeric fulfillment labels for figures', () => {
  const payload = buildFulfillmentOrdersExport(
    [
      cardOrder({
        dropId: littleSwagBoxesDrop.dropId,
        boxes: [
          {
            boxId: 11,
            claimCode: 'LSB-SECRET-1',
            assetId: 'asset-11',
            dudeIds: [344, 353],
          },
        ],
        looseDudes: [360],
      }),
    ],
    { dropById },
  );

  const box = payload[0].boxes?.[0];
  assert.ok(box);
  assert.deepEqual(box.figures, [1, 90]);
  assert.equal('style' in box, false);
  assert.deepEqual(payload[0].looseFigures, [3]);
});

for (const [countryCode, country, locality, displayedLocality] of [
  ['GB', 'United Kingdom', 'London, , SW1A 1AA', 'London, SW1A 1AA'],
  ['HK', 'Hong Kong', 'Hong Kong, Kowloon,', 'Hong Kong, Kowloon'],
  ['IE', 'Ireland', 'Dublin, ,', 'Dublin'],
  ['AR', 'Argentina', '9 de Julio, ,', '9 de Julio'],
  ['IE', 'Ireland', 'Dublin, Dublin, Leinster,', 'Dublin, Dublin, Leinster'],
]) {
  test(`address display and export remove empty locality slots in ${locality} without changing shipping data`, () => {
    const streetLines = ['Ada, Example', '12 Example Road,', 'Building A,, Unit 2'];
    const full = [...streetLines, locality, country].join('\n');
    const order = cardOrder({ address: { full, country, countryCode } });
    const shippingBefore = parseShipStationShipTo(full, countryCode, country);
    assert.equal(shippingBefore.ok, true, JSON.stringify(shippingBefore));
    const expectedLines = [...streetLines, displayedLocality, country];

    assert.equal(formatFulfillmentAddressText(order.address), expectedLines.join('\n'));
    assert.deepEqual(buildFulfillmentAddressExport([order])['card_nft_2:7'].address, expectedLines);

    assert.equal(order.address.full, full);
    assert.deepEqual(parseShipStationShipTo(order.address.full, order.address.countryCode, order.address.country), shippingBefore);
  });
}

test('address display cleans locality slots without requiring matching country metadata', () => {
  const full = 'Ada Example\n12 Example Road\nLondon, , SW1A 1AA\nUnited Kingdom';
  const expected = 'Ada Example\n12 Example Road\nLondon, SW1A 1AA\nUnited Kingdom';
  for (const address of [{ full }, { full, country: 'France', countryCode: 'FR' }]) {
    assert.equal(formatFulfillmentAddressText(address), expected);
    assert.deepEqual(buildFulfillmentAddressExport([cardOrder({ address })])['card_nft_2:7'].address, expected.split('\n'));
    assert.equal(address.full, full);
  }
});

test('buildFulfillmentAddressExport maps unique order ids to sensitive address contact entries', () => {
  const sensitivePayload = buildFulfillmentAddressExport([
    cardOrder(),
    cardOrder({
      dropId: hoodieDrop.dropId,
      deliveryId: 7,
      address: { full: '***', countryCode: 'TR', encrypted: 'hidden-cipher' },
      boxes: [],
      looseDudes: [],
    }),
    cardOrder({
      deliveryId: 9,
      address: { encrypted: 'cipher-without-full', countryCode: 'US' },
      boxes: [],
      looseDudes: [],
    }),
  ]);

  assert.deepEqual(sensitivePayload, {
    'card_nft_2:7': {
      address: ['Ada Lovelace', '123 Main St', 'United States'],
      email: 'ada@example.com',
      phone: '+1 555 0100',
    },
    'little_swag_hoodies:7': { address: null },
    'card_nft_2:9': { address: null },
  });
  assert.doesNotMatch(JSON.stringify(sensitivePayload), /\\n/);
});

function readReceiptOrder(record: Record<string, unknown>) {
  const order = fulfillmentOrderFromRecord('7', { source: 'stripe_offchain', ...record }, {
    dropId: cardDrop.dropId, canViewSensitiveAddress: false, decryptAddress: () => null,
  });
  assert.ok(order);
  return order;
}

function assertExportedBoxes(record: Record<string, unknown>, expected: string[]) {
  const order = readReceiptOrder(record);
  assert.equal(countFulfillmentSecretCodeExportEntries([order]), expected.length);
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([order]).map(entry => entry.secretCode), expected);
  const singles = order.boxes.map((_, boxIndex) => buildFulfillmentSecretCodeExportEntry({ order, boxIndex })?.secretCode);
  assert.deepEqual(singles.filter(Boolean), expected);
  const [json] = buildFulfillmentOrdersExport([order], { dropById });
  assert.deepEqual(json.boxes?.map(box => box.secretCode).filter(Boolean) ?? [], expected);
  return order;
}

test('ambiguous receipt assignments suppress both fallback codes and receipt codes in every export', () => {
  const available = { boxId: 16, code: 'ABCDEF-1234567890', status: 'unclaimed' };
  const used = { boxId: '016.0', code: 'ABCDEF-0987654321', status: 'claimed' };
  const other = { boxId: 17, code: 'UVWXYZ-2222222222', status: 'unclaimed' };
  for (const listed of [[available, used], [used, available], [available, { ...available }]]) {
    for (const canonical of [undefined, { status: 'unclaimed' }, available]) {
      for (const code of [used.code, '1234567890']) {
        const order = assertExportedBoxes({
          items: [{ kind: 'box', refId: 16 }, { kind: 'box', refId: 17 }],
          stripeReceiptClaimsByBoxId: { box_17: other, ...(canonical && { box_16: canonical }) },
          stripeReceiptClaims: listed,
          irlClaims: [{ boxId: 16, code }],
        }, [other.code]);
        assert.equal(order.boxes[0].receiptClaimCode, undefined);
        assert.equal(order.boxes[0].claimCode, undefined);
      }
    }
  }
});

test('a receipt reserved for a recipient cannot print as unclaimed', () => {
  const first = { boxId: 16, code: 'ABCDEF-1234567890', status: 'unclaimed' };
  const other = { boxId: 17, code: 'UVWXYZ-2222222222', status: 'unclaimed' };
  const items = [{ kind: 'box', refId: 16 }, { kind: 'box', refId: 17 }];
  for (const recipient of [42, '', 'nb', 'So11111111111111111111111111111111111111112']) {
    assertExportedBoxes({
      items, stripeReceiptClaimsByBoxId: { box_16: first, box_17: other },
      stripeReceiptClaim: { ...first, recipient },
      irlClaims: [{ boxId: 16, code: '1234567890' }],
    }, [other.code]);
  }
});

test('a singular-only assignment is valid until the order has plural receipt records', () => {
  const first = { code: 'ABCDEF-1234567890', status: 'unclaimed' };
  const other = { code: 'UVWXYZ-2222222222', boxId: 17, status: 'unclaimed' };
  for (const singular of [first, { ...first, boxId: 16 }]) {
    const base = {
      items: [{ kind: 'box', refId: 16 }, { kind: 'box', refId: 17 }],
      stripeReceiptClaim: singular, irlClaims: [{ boxId: 16, code: '1234567890' }],
    };
    assertExportedBoxes(base, [first.code]);
    assertExportedBoxes({ ...base, stripeReceiptClaimsByBoxId: { box_17: other } }, [other.code]);
    assertExportedBoxes({ ...base, stripeReceiptClaims: [other] }, [other.code]);
    assertExportedBoxes({ ...base, stripeReceiptClaimsByBoxId: { box_16: first, box_17: other } }, [first.code, other.code]);
  }
});

test('a missing or non-box first item cannot assign a singular receipt to later boxes', () => {
  const singular = { code: 'ABCDEF-1234567890', status: 'unclaimed' };
  const other = { code: 'UVWXYZ-2222222222', boxId: 17, status: 'unclaimed' };
  for (const first of [null, { kind: 'box' }, { kind: 'box', refId: null }, { kind: 'dude', refId: 16 }]) {
    const base = {
      items: [first, { kind: 'box', refId: 16 }, { kind: 'box', refId: 17 }],
      stripeReceiptClaim: singular, irlClaims: [{ boxId: 16, code: '1234567890' }],
    };
    const order = assertExportedBoxes(base, []);
    assert.deepEqual(order.boxes.map(box => box.receiptClaimCode ?? box.claimCode), [undefined, undefined]);
    assertExportedBoxes({ ...base, stripeReceiptClaim: { ...singular, boxId: 16 } }, [singular.code]);
    assertExportedBoxes({ ...base, stripeReceiptClaims: [other] }, [other.code]);
    const statusOnly = { status: 'unclaimed' };
    assertExportedBoxes({ ...base, stripeReceiptClaimsByBoxId: { box_16: statusOnly, box_17: other } }, [other.code]);
    assertExportedBoxes({ ...base, stripeReceiptClaims: [{ boxId: '016.0', ...statusOnly }, other] }, [other.code]);
    assertExportedBoxes({ ...base, stripeReceiptClaimsByBoxId: { box_16: singular, box_17: other } }, [singular.code, other.code]);
  }
});

test('receipt exports require a unique exact item and assignment for each box', () => {
  const first = { code: 'ABCDEF-1234567890', status: 'unclaimed' };
  const other = { code: 'UVWXYZ-2222222222', status: 'unclaimed' };
  const box = (refId: unknown) => ({ kind: 'box', refId });
  const base = {
    items: [box('016.0'), box(17)], stripeReceiptClaimsByBoxId: { box_16: first, box_17: other },
    irlClaims: [{ boxId: 16, code: '1234567890' }],
  };
  assertExportedBoxes(base, [first.code, other.code]);
  for (const refs of [[16.5], ['16.5'], ['1.6e1'], [[16]], [16, '016.0'], [16, 16.5]]) {
    const items = [...refs.map(box), box(17)];
    const order = assertExportedBoxes({ ...base, items }, [other.code]);
    assert.deepEqual(order.boxes.map(item => item.boxId), [...refs.map(() => 16), 17]);
    assertExportedBoxes({ items, irlClaims: base.irlClaims }, []);
  }
  for (const boxId of [16, '016.0', 16.5]) {
    assertExportedBoxes({ ...base, irlClaims: [...base.irlClaims, { boxId }] }, [other.code]);
  }
  assertExportedBoxes({ ...base, stripeReceiptClaimsByBoxId: { ...base.stripeReceiptClaimsByBoxId, '16.5': first } }, [other.code]);
  assertExportedBoxes({ ...base, stripeReceiptClaimsByBoxId: { box_16: first, box_17: first } }, []);
  assertExportedBoxes({ ...base, stripeReceiptClaimsByBoxId: { box_16: { ...first, boxId: 17 }, box_17: other } }, []);
  assertExportedBoxes({ ...base, stripeReceiptClaimsByBoxId: { box_16: { ...first, code: 'bad-code' }, box_17: other } }, [other.code]);
  assertExportedBoxes({ ...base, deliveryId: '7.5' }, []);
  assertExportedBoxes({ ...base, dropId: 'unrelated' }, []);
  assertExportedBoxes({ ...base, dropId: ' CARD_NFT_2 ' }, [first.code, other.code]);
});

test('receipt rules preserve unrelated legacy codes and numeric-only packing orders', () => {
  const base = { items: [{ kind: 'box', refId: 16 }], irlClaims: [{ boxId: 16, code: '1234567890' }] };
  assertExportedBoxes(base, ['1234567890']);
  for (const empty of [{ stripeReceiptClaims: [] }, { stripeReceiptClaimsByBoxId: {} },
    { stripeReceiptClaims: [], stripeReceiptClaimsByBoxId: {} }]) {
    assertExportedBoxes({ ...base, ...empty }, ['1234567890']);
    assertExportedBoxes({ ...base, ...empty, source: 'legacy' }, ['1234567890']);
    assertExportedBoxes({ ...base, ...empty, stripeReceiptClaim: { recipient: 'reserved' } }, []);
    assertExportedBoxes({ ...base, ...empty, irlClaims: [...base.irlClaims, ...base.irlClaims] }, []);
  }
  for (const invalid of [{ stripeReceiptClaims: {} }, { stripeReceiptClaimsByBoxId: [] }, { stripeReceiptClaims: [null] }]) {
    assertExportedBoxes({ ...base, ...invalid }, []);
    assertExportedBoxes({ ...base, ...invalid, source: 'legacy' }, []);
  }
  assertExportedBoxes({ ...base, items: [...base.items, { kind: 'box', refId: '016' }] }, []);
  assertExportedBoxes({ ...base, irlClaims: [...base.irlClaims, ...base.irlClaims] }, []);
  assertExportedBoxes({
    items: [...base.items, { kind: 'box', refId: 17 }],
    irlClaims: [...base.irlClaims, { boxId: 17, code: '1234567891' }],
  }, ['1234567890', '1234567891']);
  assertExportedBoxes({ ...base, source: 'legacy' }, ['1234567890']);
  assertExportedBoxes({ ...base, source: 'legacy', irlClaims: [{ boxId: 16, code: 'legacy-code' }] }, ['legacy-code']);
});

test('box exports combine status-only and coded records in either order without suppressing another box', () => {
  const code = 'ABCDEF-1234567890';
  const other = 'FEDCBA-0987654321';
  const available = { code, status: 'unclaimed' };
  for (const status of ['pending', 'processing', 'claimed']) {
    const used = { boxId: ' 016.0 ', status: ` ${status} ` };
    for (const [canonical, numeric] of [[available, used], [used, available]]) {
      const order = readReceiptOrder({
        items: [{ kind: 'box', refId: 16 }, { kind: 'box', refId: 17 }],
        stripeReceiptClaimsByBoxId: { box_16: canonical, 16: numeric, box_17: { code: other, status: 'unclaimed' } },
        irlClaims: [{ boxId: 16, code: 'legacy-code' }],
      });
      assert.equal(order.boxes[0].receiptClaimCode, code);
      assert.equal(order.boxes[0].receiptClaimStatus, status);
      assert.equal(buildFulfillmentSecretCodeExportEntry({ order, boxIndex: 0 }), null);
      assert.deepEqual(buildFulfillmentSecretCodeExportEntries([order]).map(entry => entry.secretCode), [other]);
      const [exported] = buildFulfillmentOrdersExport([order], { dropById });
      assert.deepEqual(exported.boxes?.map(box => box.secretCode), [undefined, other]);
    }
  }
});

test('box exports reject competing codes even when one is canonical', () => {
  const code = 'ABCDEF-1234567890';
  const other = 'FEDCBA-0987654321';
  const order = readReceiptOrder({
    items: [{ kind: 'box', refId: 16 }, { kind: 'box', refId: 17 }],
    stripeReceiptClaimsByBoxId: {
      box_16: { code, status: 'unclaimed' }, 16: { code: other, status: 'claimed' },
      box_17: { status: 'unclaimed' }, 17: { code: 'UVWXYZ-1111111111' },
    },
    stripeReceiptClaims: [{ boxId: 17, code: 'UVWXYZ-2222222222' }],
    stripeReceiptClaim: { status: 'processing' },
  });
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([order]), []);
});

test('a malformed direct IRL card claim cannot supply a box code', () => {
  const claim = { code: 'ABCDEF-1234567890', boxId: 17, receiptKind: 'figure', figureId: 16, receiptAssetId: 'card-16' };
  for (const stripeReceiptClaim of [claim, { ...claim, figureId: 17, receiptAssetId: '' }, undefined]) {
    const order = assertExportedBoxes({
      source: ADMIN_IRL_REDEEM_DELIVERY_ORDER_SOURCE,
      adminIrlRedeem: { targetKind: 'card_receipt' },
      items: [{ kind: 'dude', refId: 16, assetId: 'card-16' }, { kind: 'box', refId: 17, assetId: 'pack-17' }],
      stripeReceiptClaim,
      irlClaims: [{ boxId: 17, code: '1234567890' }],
    }, []);
    assert.deepEqual(order.boxes, [{ boxId: 17, assetId: 'pack-17', dudeIds: [] }]);
    assert.deepEqual(order.looseDudes, [16]);
  }
});

test('direct IRL card exports use the strongest compatible status while retaining the singular identity', () => {
  const code = 'ABCDEF-1234567890';
  const direct = {
    source: ADMIN_IRL_REDEEM_DELIVERY_ORDER_SOURCE,
    adminIrlRedeem: { targetKind: 'card_receipt' },
    items: [{ kind: 'dude', refId: 16, assetId: 'receipt-16' }],
    stripeReceiptClaim: { receiptKind: 'figure', figureId: 16, receiptAssetId: 'receipt-16', code, status: 'unclaimed' },
  };
  for (const mirror of [{ code: ' abcdef-1234567890 ' }, {}]) {
    const order = readReceiptOrder({
      ...direct,
      stripeReceiptClaimsByBoxId: { box_16: { ...mirror, status: ' claimed ' } },
      stripeReceiptClaims: [{ boxId: 16, status: 'processing' }],
    });
    assert.deepEqual(order.cardClaims, [{
      figureId: 16, assetId: 'receipt-16', receiptClaimCode: code, receiptClaimStatus: 'claimed',
    }]);
    assert.equal(buildFulfillmentCardClaimSecretCodeExportEntry({ order, cardClaimIndex: 0 }), null);
    assert.deepEqual(buildFulfillmentSecretCodeExportEntries([order]), []);
    assert.equal(countFulfillmentSecretCodeExportEntries([order]), 0);
  }
  const conflicting = readReceiptOrder({
    ...direct,
    stripeReceiptClaimsByBoxId: { box_16: { code: 'FEDCBA-0987654321', status: 'claimed' } },
    stripeReceiptClaims: [{ boxId: 16, receiptAssetId: 'different-asset', status: 'processing' }],
  });
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([conflicting]), []);
  const sibling = { kind: 'dude', refId: 17, assetId: 'receipt-17' };
  for (const items of [[sibling, ...direct.items], [...direct.items, sibling]]) {
    const claimed = readReceiptOrder({
      ...direct, items,
      stripeReceiptClaim: { ...direct.stripeReceiptClaim, code: undefined, status: 'claimed' },
      stripeReceiptClaimsByBoxId: { box_16: { code, status: 'unclaimed' } },
    });
    assert.equal(claimed.cardClaims[0].receiptClaimStatus, 'claimed');
    assert.deepEqual(buildFulfillmentSecretCodeExportEntries([claimed]), []);
  }
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([readReceiptOrder(direct)]).map(entry => entry.secretCode), [code]);
  const padded = readReceiptOrder({
    ...direct, stripeReceiptClaims: [{ boxId: 16, receiptAssetId: ' receipt-16 ' }],
  });
  assert.equal(buildFulfillmentCardClaimSecretCodeExportEntry({ order: padded, cardClaimIndex: 0 })?.secretCode, code);
  for (const items of [
    [...direct.items, { ...direct.items[0], refId: '016.0' }],
    [{ kind: 'dude', refId: 16 }], [{ ...direct.items[0], refId: 16.5 }],
    [{ ...direct.items[0], assetId: 'different-asset' }],
  ]) {
    const invalid = readReceiptOrder({ ...direct, items });
    assert.deepEqual(invalid.looseDudes, items.map(() => 16));
    assert.deepEqual(buildFulfillmentSecretCodeExportEntries([invalid]), []);
    assert.equal(buildFulfillmentCardClaimSecretCodeExportEntry({ order: invalid, cardClaimIndex: 0 }), null);
  }
  const used = readReceiptOrder({
    ...direct,
    stripeReceiptClaim: { ...direct.stripeReceiptClaim, boxId: 16, code: '', status: 'pending' },
    stripeReceiptClaims: [{ boxId: 16, code, status: 'unclaimed' }],
  });
  assert.equal(used.cardClaims[0].receiptClaimCode, code);
  assert.equal(used.cardClaims[0].receiptClaimStatus, 'pending');
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([used]), []);
});

test('buildFulfillmentSecretCodeExportEntries maps box secret codes to png jobs', () => {
  const entries = buildFulfillmentSecretCodeExportEntries([
    cardOrder({
      boxes: [
        {
          boxId: 11,
          claimCode: 'legacy-code',
          receiptClaimCode: 'PACK-SECRET-1',
          dudeIds: [],
        },
        {
          boxId: 12,
          claimCode: 'A/B C',
          dudeIds: [],
        },
      ],
    }),
  ]);

  assert.deepEqual(entries, [
    {
      orderId: 'card_nft_2:7',
      boxId: 11,
      boxIndex: 0,
      secretCode: 'PACK-SECRET-1',
      claimUrl: 'https://mons.shop/claim/?code=PACK-SECRET-1',
      filename: '7-1.png',
    },
    {
      orderId: 'card_nft_2:7',
      boxId: 12,
      boxIndex: 1,
      secretCode: 'A/B C',
      claimUrl: 'https://mons.shop/claim/?code=A%2FB%20C',
      filename: '7-2.png',
    },
  ]);
});

test('buildFulfillmentSecretCodeExportEntry maps one box secret code to a png job', () => {
  const order = cardOrder({
    boxes: [
      { boxId: 11, receiptClaimCode: '   ', claimCode: '   ', dudeIds: [] },
      { boxId: 12, receiptClaimCode: 'FIRST-SECRET', dudeIds: [] },
      { boxId: 13, receiptClaimCode: 'SECOND-SECRET', dudeIds: [] },
    ],
  });

  assert.deepEqual(buildFulfillmentSecretCodeExportEntry({ order, boxIndex: 2 }), {
    orderId: 'card_nft_2:7',
    boxId: 13,
    boxIndex: 2,
    secretCode: 'SECOND-SECRET',
    claimUrl: 'https://mons.shop/claim/?code=SECOND-SECRET',
    filename: '7-2.png',
  });
});

test('card claim secret-code exports support individual and ZIP jobs and suppress used codes', () => {
  const order = cardOrder({
    boxes: [{ boxId: 11, receiptClaimCode: 'PACK-SECRET', dudeIds: [] }],
    cardClaims: [
      { figureId: 101, assetId: 'receipt-101', receiptClaimCode: 'CARD-SECRET-101', receiptClaimStatus: 'unclaimed' },
      { figureId: 102, receiptClaimCode: 'CARD-SECRET-102', receiptClaimStatus: 'processing' },
      { figureId: 103, receiptClaimCode: 'CARD-SECRET-103', receiptClaimStatus: 'claimed' },
      { figureId: 104, receiptClaimCode: '   ', receiptClaimStatus: 'unclaimed' },
    ],
  });

  assert.deepEqual(buildFulfillmentCardClaimSecretCodeExportEntry({ order, cardClaimIndex: 0 }), {
    orderId: 'card_nft_2:7',
    figureId: 101,
    cardClaimIndex: 0,
    secretCode: 'CARD-SECRET-101',
    claimUrl: 'https://mons.shop/claim/?code=CARD-SECRET-101',
    filename: '7-2.png',
  });
  assert.equal(buildFulfillmentCardClaimSecretCodeExportEntry({ order, cardClaimIndex: 1 }), null);
  assert.equal(buildFulfillmentCardClaimSecretCodeExportEntry({ order, cardClaimIndex: 2 }), null);

  const entries = buildFulfillmentSecretCodeExportEntries([order]);
  assert.deepEqual(
    entries.map((entry) => ({
      boxId: entry.boxId,
      figureId: entry.figureId,
      secretCode: entry.secretCode,
      filename: entry.filename,
    })),
    [
      { boxId: 11, figureId: undefined, secretCode: 'PACK-SECRET', filename: '7-1.png' },
      { boxId: undefined, figureId: 101, secretCode: 'CARD-SECRET-101', filename: '7-2.png' },
    ],
  );
  assert.equal(countFulfillmentSecretCodeExportEntries([order]), 2);
});

test('card claim secret-code export uses the claimed card preview image', () => {
  const order = cardOrder({
    boxes: [],
    looseDudes: [101],
    cardClaims: [{ figureId: 101, receiptClaimCode: 'CARD-SECRET-101' }],
  });
  const figureMetadataByKey = {
    [figureMetadataCacheKey(cardDrop.dropId, 101)]: {
      dropId: cardDrop.dropId,
      id: 101,
      image: 'https://assets.example.com/card-101.webp',
    },
  };

  const entry = buildFulfillmentCardClaimSecretCodeExportEntry({
    order,
    cardClaimIndex: 0,
    options: { dropById, figureMetadataByKey },
  });
  assert.deepEqual(entry?.previewImages, [{ src: 'https://assets.example.com/card-101.webp' }]);
});

test('buildFulfillmentSecretCodeExportEntries adds direct-delivery box preview images', () => {
  const previewSrc = normalizeBoxDisplayImage({ dropId: hoodieDrop.dropId, boxId: 16 });
  assert.ok(previewSrc);

  const entries = buildFulfillmentSecretCodeExportEntries(
    [
      cardOrder({
        dropId: hoodieDrop.dropId,
        deliveryId: 8,
        boxes: [{ boxId: 16, claimCode: 'HOODIE-SECRET', dudeIds: [99] }],
        looseDudes: [],
      }),
    ],
    { dropById },
  );

  assert.deepEqual(entries[0].previewImages, [{ src: previewSrc }]);
});

test('buildFulfillmentSecretCodeExportEntries maps pack item ids to fulfillment media previews', () => {
  const entries = buildFulfillmentSecretCodeExportEntries(
    [
      cardOrder({
        dropId: littleSwagBoxesDrop.dropId,
        boxes: [
          {
            boxId: 11,
            receiptClaimCode: 'LSB-SECRET-1',
            dudeIds: [344, 353, 360],
          },
        ],
        looseDudes: [],
      }),
    ],
    { dropById },
  );

  assert.deepEqual(entries[0].previewImages, [
    { src: `${LITTLE_SWAG_BOXES_FIGURE_CLEAN_BASE_URL}/1.webp` },
    { src: `${LITTLE_SWAG_BOXES_FIGURE_CLEAN_BASE_URL}/90.webp` },
    { src: `${LITTLE_SWAG_BOXES_FIGURE_CLEAN_BASE_URL}/3.webp` },
  ]);
});

test('buildFulfillmentSecretCodeExportEntries uses metadata-backed card preview images', () => {
  const figureMetadataByKey = {
    [figureMetadataCacheKey(cardDrop.dropId, 101)]: {
      dropId: cardDrop.dropId,
      id: 101,
      image: 'https://assets.example.com/card-101.webp',
    },
    [figureMetadataCacheKey(cardDrop.dropId, 102)]: {
      dropId: cardDrop.dropId,
      id: 102,
      image: 'https://assets.example.com/card-102.webp',
    },
  };

  const entries = buildFulfillmentSecretCodeExportEntries(
    [
      cardOrder({
        boxes: [
          {
            boxId: 11,
            receiptClaimCode: 'PACK-SECRET-1',
            dudeIds: [101, 102],
          },
        ],
        looseDudes: [],
      }),
    ],
    { dropById, figureMetadataByKey },
  );

  assert.deepEqual(entries[0].previewImages, [
    { src: 'https://assets.example.com/card-101.webp' },
    { src: 'https://assets.example.com/card-102.webp' },
  ]);
});

test('buildFulfillmentSecretCodeExportEntries requires metadata-backed card preview images when export options are provided', () => {
  assert.throws(
    () =>
      buildFulfillmentSecretCodeExportEntries(
        [
          cardOrder({
            boxes: [
              {
                boxId: 11,
                receiptClaimCode: 'PACK-SECRET-1',
                dudeIds: [101],
              },
            ],
            looseDudes: [],
          }),
        ],
        { dropById },
      ),
    /Missing figure preview image/,
  );
});

test('buildFulfillmentSecretCodeExportEntries omits blank codes and numbers nonblank codes within each order', () => {
  const entries = buildFulfillmentSecretCodeExportEntries([
    cardOrder({
      boxes: [
        { boxId: 11, receiptClaimCode: '   ', claimCode: '   ', dudeIds: [] },
        { boxId: 12, receiptClaimCode: 'SAME-SECRET', dudeIds: [] },
        { boxId: 12, receiptClaimCode: 'SAME-SECRET', dudeIds: [] },
      ],
    }),
  ]);

  assert.deepEqual(
    entries.map((entry) => entry.filename),
    ['7-1.png', '7-2.png'],
  );
  assert.deepEqual(entries.map((entry) => entry.secretCode), ['SAME-SECRET', 'SAME-SECRET']);
});

test('buildFulfillmentSecretCodeExportEntries keeps duplicate order-number filenames unique', () => {
  const entries = buildFulfillmentSecretCodeExportEntries([
    cardOrder({ boxes: [{ boxId: 11, receiptClaimCode: 'FIRST', dudeIds: [] }] }),
    cardOrder({ boxes: [{ boxId: 12, receiptClaimCode: 'SECOND', dudeIds: [] }] }),
  ]);

  assert.deepEqual(
    entries.map((entry) => entry.filename),
    ['7-1.png', '7-1-2.png'],
  );
});

test('buildFulfillmentExportFilename includes kind, selection, status, and date', () => {
  assert.equal(
    buildFulfillmentExportFilename({
      kind: 'orders',
      selectedDropId: 'card_nft_2',
      orderVisibilityFilter: 'all',
      now: new Date('2026-06-19T12:00:00Z'),
    }),
    'orders-card-nft-2-all-2026-06-19.json',
  );

  assert.equal(
    buildFulfillmentExportFilename({
      kind: 'addresses-sensitive',
      selectedDropId: '',
      orderVisibilityFilter: 'not_shipped',
      now: new Date('2026-06-19T12:00:00Z'),
    }),
    'addresses-SENSITIVE-all-drops-not-shipped-2026-06-19.json',
  );

  assert.equal(
    buildFulfillmentExportFilename({
      kind: 'secret-codes',
      selectedDropId: 'little_swag_hoodies',
      orderVisibilityFilter: 'not_shipped',
      now: new Date('2026-06-19T12:00:00Z'),
    }),
    'secret-codes-little-swag-hoodies-not-shipped-2026-06-19.zip',
  );
});
