import test from 'node:test';
import assert from 'node:assert/strict';
import { LITTLE_SWAG_BOXES_FIGURE_CLEAN_BASE_URL } from '../src/config/dropMediaDefaults.ts';
import { FRONTEND_DROPS } from '../src/config/deployment.ts';
import {
  buildFulfillmentAddressExport,
  buildFulfillmentCardClaimSecretCodeExportEntry,
  buildFulfillmentExportFilename,
  buildFulfillmentOrdersExport,
  buildFulfillmentSecretCodeExportEntry,
  buildFulfillmentSecretCodeExportEntries,
  countFulfillmentSecretCodeExportEntries,
  formatFulfillmentAddressText,
} from '../src/lib/fulfillmentExports.ts';
import { normalizeBoxDisplayImage } from '../src/lib/dropContent.ts';
import { figureMetadataCacheKey } from '../src/lib/figureMetadata.ts';
import { fulfillmentOrderFromRecord } from '../shared/fulfillmentReadModel.ts';
import { ADMIN_IRL_REDEEM_DELIVERY_ORDER_SOURCE } from '../shared/fulfillmentSources.ts';
import { parseShipStationShipTo } from '../shared/shipstationAddress.ts';
import {
  filterFulfillmentOrdersByVisibility,
} from '../src/lib/fulfillmentOrderVisibility.ts';
import type { FulfillmentOrder } from '../src/types.ts';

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
  const order = fulfillmentOrderFromRecord('7', record, {
    dropId: cardDrop.dropId, canViewSensitiveAddress: false, decryptAddress: () => null,
  });
  assert.ok(order);
  return order;
}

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

test('box exports consider only compatible statuses and never guess between two fallback codes', () => {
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
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([order]).map(entry => entry.secretCode), [code]);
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
  const available = readReceiptOrder({
    ...direct,
    stripeReceiptClaimsByBoxId: { box_16: { code: 'FEDCBA-0987654321', status: 'claimed' } },
    stripeReceiptClaims: [{ boxId: 16, receiptAssetId: 'different-asset', status: 'processing' }],
  });
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([available]).map(entry => entry.secretCode), [code]);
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
