import { mockMethod } from '../../helpers/mockMethod.ts';
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createElement } from 'react';
import { fulfillmentProductForDrop } from '../../../shared/fulfillmentProducts.ts';
import { FRONTEND_DROPS } from '../../../src/config/deployment.ts';
import { figureMetadataCacheKey, loadFigureMetadata } from '../../../src/lib/figureMetadata.ts';
import type { FulfillmentOrder } from '../../../src/types.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

setupFrontendDom();

const { cleanup, fireEvent, render, within } = await import('@testing-library/react');
const { FulfillmentOrderCard } = await import('../../../src/fulfillment/FulfillmentOrderCard.tsx');
const { FulfillmentFigureTiles } = await import('../../../src/fulfillment/FulfillmentMedia.tsx');
type Props = Parameters<typeof FulfillmentOrderCard>[0];
const cardDrop = FRONTEND_DROPS.card_nft_2;

afterEach(cleanup);

function order(overrides: Partial<FulfillmentOrder> = {}): FulfillmentOrder {
  return {
    dropId: cardDrop.dropId,
    deliveryId: 42,
    owner: 'owner-wallet',
    status: 'processed',
    fulfillmentStatus: 'Preparing',
    address: {
      full: 'Ada Example\n123 Main Street\nUS',
      countryCode: 'US',
      email: 'ada@example.com',
      phone: '+1 555 0100',
    },
    boxes: [],
    looseDudes: [],
    relics: [],
    cardClaims: [],
    ...overrides,
  };
}

function props(overrides: Partial<Props> = {}): Props {
  return {
    order: order(),
    drop: cardDrop,
    figureMetadataByKey: {},
    canAdminEditFulfillmentAddress: true,
    secretCodeDownloadDisabled: false,
    onEditAddress: () => undefined,
    onEditStatus: () => undefined,
    onPrintLabel: () => undefined,
    onDownloadSecretCode: () => undefined,
    ...overrides,
  };
}

function figureMetadata(...ids: number[]): Props['figureMetadataByKey'] {
  return Object.fromEntries(ids.map((id) => [
    figureMetadataCacheKey(cardDrop.dropId, id),
    { dropId: cardDrop.dropId, id, name: `Card ${id}`, image: `https://assets.example.com/${id}.png` },
  ]));
}

function assertPngButtonIgnoresKeyRepeats(button: HTMLElement) {
  for (const key of ['Enter', ' ']) {
    assert.equal(fireEvent.keyDown(button, { key }), true);
    assert.equal(fireEvent.keyDown(button, { key, repeat: true }), false);
  }
}

test('an unknown drop renders no order or actions', () => {
  const view = render(createElement(FulfillmentOrderCard, props({ drop: undefined })));
  assert.equal(view.container.childElementCount, 0);
});

test('testnet DMX physical orders show original card IDs, preserve status editing, and hide claim and label actions', t => {
  const onEditStatus = t.mock.fn<Props['onEditStatus']>();
  const current = order({dropId: 'divination_machina_x_testnet', source: 'stripe_offchain', fulfillmentMode: 'dmx_physical',
    looseDudes: [2, 777], cardClaims: [{figureId: 2, receiptClaimCode: 'DO-NOT-EXPOSE'}]});
  const view = render(createElement(FulfillmentOrderCard, props({order: current, drop: undefined, onEditStatus})));
  assert.ok(view.getByText('Divination Machina X · Ethereum testnet'));
  for (const id of [2, 777]) {
    assert.ok(view.getByText(`Card #${id}`));
    const image = view.getByRole('img', {name: `Card #${id}`});
    assert.equal(image.getAttribute('src'), `https://cdn.lil.org/nft/dmx/cards/${id}.webp`);
    assert.ok(image.classList.contains('dmx-card--listed'));
  }
  assert.equal(view.queryByText('DO-NOT-EXPOSE'), null);
  assert.equal(view.queryByRole('button', {name: 'Print Label'}), null);
  assert.equal(view.queryByRole('button', {name: /Download|Claim/}), null);
  fireEvent.click(view.getByRole('button', {name: 'Edit status'}));
  assert.equal(onEditStatus.mock.calls[0].arguments[0], 'divination_machina_x_testnet:42');
});

for (const countryCode of ['US', 'CA']) {
  test(`mainnet DMX ${countryCode} orders expose label printing without exposing original claim codes`, t => {
    const onPrintLabel = t.mock.fn<Props['onPrintLabel']>();
    const onDownloadSecretCode = t.mock.fn<Props['onDownloadSecretCode']>();
    const current = order({dropId: 'divination_machina_x', source: 'stripe_offchain', fulfillmentMode: 'dmx_physical',
      address: {full: `Ada Example\n123 Main Street\n${countryCode}`, countryCode},
      looseDudes: [2, 777], cardClaims: [{figureId: 2, receiptClaimCode: 'DO-NOT-EXPOSE'}]});
    const inputs = props({order: current, drop: undefined, onPrintLabel, onDownloadSecretCode});
    const view = render(createElement(FulfillmentOrderCard, inputs));
    assert.ok(view.getByText('Divination Machina X · Ethereum mainnet'));
    assert.equal(view.queryByText('Divination Machina X · Ethereum testnet'), null);
    assert.equal(view.queryByText('DO-NOT-EXPOSE'), null);
    assert.equal(view.queryByRole('button', {name: /Download|Claim/}), null);
    fireEvent.click(view.getByRole('button', {name: 'Print Label'}));
    assert.deepEqual(onPrintLabel.mock.calls.map(call => call.arguments), [['divination_machina_x:42']]);
    assert.equal(onDownloadSecretCode.mock.callCount(), 0);

    view.rerender(createElement(FulfillmentOrderCard, {...inputs, order: {...current, fulfillmentStatus: 'Shipped'}}));
    assert.equal(view.queryByRole('button', {name: 'Print Label'}), null);
    view.rerender(createElement(FulfillmentOrderCard, {...inputs,
      order: {...current, fulfillmentStatus: 'Shipped', shipstationShipmentId: 'shipment-42'}}));
    assert.ok(view.getByRole('button', {name: 'Print Label'}));
  });
}

for (const chainId of [1, 11155111] as const) {
  test(`DMX ${chainId} redemptions use existing fulfillment cards and matching transaction explorer`, () => {
    const hash = `0x${'44'.repeat(32)}`;
    const current = order({ dropId: chainId === 1 ? 'divination_machina_x' : 'divination_machina_x_testnet',
      source: 'dmx_redemption', fulfillmentMode: 'dmx_physical', looseDudes: [2],
      ethereumTransaction: { chainId, hash } });
    const view = render(createElement(FulfillmentOrderCard, props({ order: current, drop: undefined })));
    assert.ok(view.getByText('Card #2'));
    assert.equal(view.getByRole('link', { name: 'View delivery transaction' }).getAttribute('href'),
      `https://${chainId === 1 ? '' : 'sepolia.'}etherscan.io/tx/${hash}`);
    assert.equal(view.queryByRole('button', { name: /Download|Claim/ }), null);
  });
}

test('Ethereum relic fulfillment shows the matching relic without contents or code actions', async (t) => {
  const urls: URL[] = [];
  mockMethod(t, globalThis, 'fetch', async input => {
    urls.push(new URL(String(input)));
    return Response.json({ name: 'Relic Receipt #18', image: 'https://cdn.lil.org/nft/111k/placeholder.png' });
  });
  const view = render(createElement(FulfillmentOrderCard, props({
    order: order({ dropId: '111k_devnet', source: 'ethereum', relics: [18] }), drop: undefined,
  })));
  assert.ok(view.getByText('Relic #18'));
  const image = await view.findByRole('img', { name: 'relic receipt #18' });
  assert.equal(image.getAttribute('src'), 'https://cdn.lil.org/nft/111k/placeholder.png');
  assert.ok(urls.some(url => url.searchParams.get('kind') === 'relic_receipt' && url.searchParams.get('displayId') === '18'));
  assert.equal(view.queryByRole('button', { name: 'Show contents' }), null);
  assert.equal(view.queryByRole('button', { name: 'Download code PNG' }), null);
  assert.equal(view.queryByRole('button', { name: 'Print Label' }), null);
});

for (const dropId of [cardDrop.dropId, '111k_devnet']) {
  test(`${dropId} shows a clean address while retaining its original editable text`, () => {
    const full = 'Ada, Example\n12 Example Road,\nLondon, , SW1A 1AA\nGB';
    const current = order({ dropId, address: { full, countryCode: 'GB' } });
    const view = render(createElement(FulfillmentOrderCard, props({
      order: current,
      drop: dropId === cardDrop.dropId ? cardDrop : undefined,
    })));

    assert.ok(view.getByText('Ada, Example 12 Example Road, London, SW1A 1AA United Kingdom'));
    assert.equal(current.address.full, full);
  });
}

test('disabled 111K codes hide the code and PNG button while retaining crate details', t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ name: 'Receipt', image: 'data:image/svg+xml;base64,PHN2Zy8+' }));
  const product = fulfillmentProductForDrop('111k_devnet');
  assert.ok(product);
  t.mock.property(product, 'claimCodes', 'none');
  const current = order({ dropId: product.dropId, source: 'ethereum',
    boxes: [{ boxId: 1, claimCode: 'ABCDEF123456', dudeIds: [111112, 111113] }] });
  const view = render(createElement(FulfillmentOrderCard, props({ order: current, drop: undefined })));
  assert.ok(view.getByText('Crate #1 · 2 artworks'));
  assert.equal(view.queryByText('ABCDEF123456'), null);
  assert.equal(view.queryByRole('button', { name: 'Download code PNG' }), null);
});

test('Ethereum test orders display their 31 artwork contents and keep external shipping actions unavailable', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ name: 'Receipt', image: 'data:image/svg+xml;base64,PHN2Zy8+' }));
  const onEditStatus = t.mock.fn<Props['onEditStatus']>();
  const onDownloadSecretCode = t.mock.fn<Props['onDownloadSecretCode']>();
  const ethereumOrder = order({ dropId: '111k_devnet', source: 'ethereum', owner: '0x1111111111111111111111111111111111111111',
    boxes: [{ boxId: 5555, claimCode: 'ABCDEF123456', dudeIds: Array.from({ length: 31 }, (_, index) => 111081 + index) }] });
  const view = render(createElement(FulfillmentOrderCard, props({ order: ethereumOrder, drop: undefined, onEditStatus, onDownloadSecretCode })));
  assert.ok(view.getByText('Crate #5555 · 31 artworks'));
  assert.equal(view.queryByRole('button', { name: 'Print Label' }), null);
  fireEvent.click(view.getByRole('button', { name: 'Show contents' }));
  assert.ok(view.getByText('Artwork #111111'));
  assert.ok(await view.findByRole('img', { name: 'artwork receipt #111111' }));
  fireEvent.click(view.getByRole('button', { name: 'Edit status' }));
  const png = view.getByRole('button', { name: 'Download code PNG' });
  assertPngButtonIgnoresKeyRepeats(png);
  fireEvent.click(png);
  assert.deepEqual(onEditStatus.mock.calls[0].arguments, ['111k_devnet:42']);
  assert.equal(onDownloadSecretCode.mock.callCount(), 1);
  assert.deepEqual(onDownloadSecretCode.mock.calls[0].arguments, [ethereumOrder, { kind: 'box', index: 0 }]);
  view.rerender(createElement(FulfillmentOrderCard, props({ order: { ...ethereumOrder,
    address: { full: '***', email: 'private@example.com' },
    boxes: [{ ...ethereumOrder.boxes[0], receiptClaimStatus: 'claimed' }],
  }, drop: undefined, canAdminEditFulfillmentAddress: false })));
  assert.equal(view.queryByText('private@example.com'), null);
  assert.equal(view.queryByRole('button', { name: 'Download code PNG' }), null);
});

test('Ethereum re-mined claims show confirming and keep codes unavailable until released', (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ name: 'Receipt', image: 'data:image/svg+xml;base64,PHN2Zy8+' }));
  const claimProps = (receiptClaimStatus: string) => props({ drop: undefined, order: order({
    dropId: '111k_devnet', source: 'ethereum',
    boxes: [{ boxId: 5554, claimCode: 'ABCDEF123456', dudeIds: [111081], receiptClaimStatus }],
  }) });
  const view = render(createElement(FulfillmentOrderCard, claimProps('claimed')));
  assert.ok(view.getByText('Claimed'));
  view.rerender(createElement(FulfillmentOrderCard, claimProps('pending')));
  assert.ok(view.getByText('Confirming'));
  assert.equal(view.queryByText('Claimed'), null);
  assert.equal(view.queryByText('ABCDEF123456'), null);
  assert.equal(view.queryByRole('button', { name: 'Download code PNG' }), null);
  view.rerender(createElement(FulfillmentOrderCard, claimProps('unclaimed')));
  assert.ok(view.getByText('ABCDEF123456'));
  assert.ok(view.getByRole('button', { name: 'Download code PNG' }));
});

test('Ethereum fulfillment links valid Sepolia transactions and omits local or malformed references', () => {
  const hash = `0x${'ab'.repeat(32)}`;
  const ethereumOrder = order({ dropId: '111k_devnet', source: 'ethereum',
    ethereumTransaction: { chainId: 11155111, hash } });
  const view = render(createElement(FulfillmentOrderCard, props({ order: ethereumOrder, drop: undefined })));
  const link = view.getByRole('link', { name: 'View delivery transaction' });
  assert.equal(link.getAttribute('href'), `https://sepolia.etherscan.io/tx/${hash}`);
  assert.equal(link.getAttribute('target'), '_blank');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  const unavailable: FulfillmentOrder['ethereumTransaction'][] = [
    { chainId: 31337, hash }, { chainId: 11155111, hash: 'javascript:alert(1)' }, undefined,
  ];
  for (const ethereumTransaction of unavailable) {
    view.rerender(createElement(FulfillmentOrderCard, props({
      order: { ...ethereumOrder, ethereumTransaction }, drop: undefined,
    })));
    assert.equal(view.queryByRole('link', { name: 'View delivery transaction' }), null);
  }
});

test('grouped orders show shared contact once while retaining each order’s own actions', (t) => {
  const onEditAddress = t.mock.fn<Props['onEditAddress']>();
  const onEditStatus = t.mock.fn<Props['onEditStatus']>();
  const onPrintLabel = t.mock.fn<Props['onPrintLabel']>();
  const first = order();
  const second = order({ deliveryId: 43 });
  const common = props({ onEditAddress, onEditStatus, onPrintLabel });
  const view = render(createElement('div', null,
    createElement(FulfillmentOrderCard, { ...common, order: first }),
    createElement(FulfillmentOrderCard, { ...common, order: second, showContactInfo: false, showFullAddress: false }),
  ));
  assert.equal(view.getAllByText('ada@example.com').length, 1);
  assert.equal(view.getAllByText('+1 555 0100').length, 1);
  assert.equal(view.getAllByText('Ada Example 123 Main Street United States').length, 1);
  fireEvent.click(view.getByRole('button', { name: 'Edit address for order 42' }));
  assert.equal(view.queryByRole('button', { name: 'Edit address for order 43' }), null);
  view.getAllByRole('button', { name: 'Edit status' }).forEach((button) => fireEvent.click(button));
  view.getAllByRole('button', { name: 'Print Label' }).forEach((button) => fireEvent.click(button));
  assert.deepEqual(onEditAddress.mock.calls.map((call) => call.arguments), [[first]]);
  assert.deepEqual(onEditStatus.mock.calls.map((call) => call.arguments), [['card_nft_2:42'], ['card_nft_2:43']]);
  assert.deepEqual(onPrintLabel.mock.calls.map((call) => call.arguments), [['card_nft_2:42'], ['card_nft_2:43']]);
});

test('address editing respects permission, visibility, ShipStation ownership, and IRL redemption', () => {
  const view = render(createElement(FulfillmentOrderCard, props()));
  const blocked: Partial<Props>[] = [
    { canAdminEditFulfillmentAddress: false },
    { showFullAddress: false },
    { showContactInfo: false },
    { order: order({ shipstationShipmentId: 'shipment-42' }) },
    { order: order({ shipstationPurchaseUnknown: true }) },
    { order: order({ shipstationLabel: { labelId: 'label-42', shipmentId: 'shipment-42', status: 'completed' } }) },
    { order: order({ shipstationLabel: { labelId: 'label-42', shipmentId: 'shipment-42', status: 'processing' } }) },
    { order: order({ source: 'admin_irl_redeem' }) },
    { order: order({ source: 'admin_receipt_issuance' }) },
  ];
  assert.ok(view.getByRole('button', { name: 'Edit address for order 42' }));
  for (const overrides of blocked) {
    view.rerender(createElement(FulfillmentOrderCard, props(overrides)));
    assert.equal(view.queryByRole('button', { name: 'Edit address for order 42' }), null, JSON.stringify(overrides));
  }
  view.rerender(createElement(FulfillmentOrderCard, props({
    order: order({ shipstationLabel: { labelId: 'label-42', shipmentId: 'shipment-42', status: 'voided' } }),
  })));
  assert.ok(view.getByRole('button', { name: 'Edit address for order 42' }));
});

test('redacted contacts remain hidden and unavailable plaintext shows the encrypted address', () => {
  const view = render(createElement(FulfillmentOrderCard, props({
    order: order({ address: { full: '***', email: 'hidden@example.com', phone: 'hidden phone', countryCode: 'US' } }),
    canAdminEditFulfillmentAddress: false,
  })));
  assert.equal(view.queryByText('hidden@example.com'), null);
  assert.equal(view.queryByText('hidden phone'), null);
  assert.ok(view.getByText('United States'));
  view.rerender(createElement(FulfillmentOrderCard, props({ order: order({ address: { encrypted: 'encrypted-payload' } }) })));
  assert.ok(view.getByText('Encrypted address payload'));
  assert.ok(view.getByText('encrypted-payload'));
});

test('a ShipStation label error replaces printing with a warning and a review action', t => {
  const onPrintLabel = t.mock.fn<Props['onPrintLabel']>();
  const label = { labelId: 'label-42', shipmentId: 'shipment-42', trackingNumber: 'TRACK-42' };
  const view = render(createElement(FulfillmentOrderCard, props({
    order: order({ shipstationShipmentId: label.shipmentId, shipstationLabel: { ...label, status: 'error' } }),
    onPrintLabel,
  })));
  assert.ok(view.getByText('ShipStation label error'));
  assert.ok(view.getByText(/Tracking assigned.*Postage may have been charged/));
  assert.equal(view.queryByRole('button', { name: 'Print Label' }), null);
  fireEvent.click(view.getByRole('button', { name: 'Review label' }));
  assert.deepEqual(onPrintLabel.mock.calls[0].arguments, ['card_nft_2:42']);

  view.rerender(createElement(FulfillmentOrderCard, props({
    order: order({ shipstationUnlinkedLabelError: true }),
  })));
  assert.ok(view.getByRole('button', { name: 'Edit address for order 42' }));
  assert.ok(view.getByRole('button', { name: 'Review label' }));

  view.rerender(createElement(FulfillmentOrderCard, props({
    order: order({ shipstationShipmentId: label.shipmentId, shipstationLabel: { ...label, status: 'voided' } }),
  })));
  assert.equal(view.queryByText('ShipStation label error'), null);
  assert.ok(view.getByRole('button', { name: 'Print Label' }));
});

test('label printing stays available for existing ShipStation shipments but never IRL orders', () => {
  const view = render(createElement(FulfillmentOrderCard, props()));
  assert.ok(view.getByRole('button', { name: 'Print Label' }));
  view.rerender(createElement(FulfillmentOrderCard, props({ order: order({ fulfillmentStatus: 'Shipped' }) })));
  assert.equal(view.queryByRole('button', { name: 'Print Label' }), null);
  view.rerender(createElement(FulfillmentOrderCard, props({
    order: order({ fulfillmentStatus: 'Shipped', shipstationShipmentId: 'shipment-42' }),
  })));
  assert.ok(view.getByRole('button', { name: 'Print Label' }));
  view.rerender(createElement(FulfillmentOrderCard, props({
    order: order({ source: 'admin_irl_redeem', shipstationShipmentId: 'shipment-42' }),
  })));
  assert.equal(view.queryByRole('button', { name: 'Print Label' }), null);
});

test('packing replacement receipts expose downloadable codes without shipment actions', (t) => {
  const binder = FRONTEND_DROPS.card_nft_binder;
  const onDownloadSecretCode = t.mock.fn<Props['onDownloadSecretCode']>();
  const replacementOrder = order({
    dropId: binder.dropId, source: 'admin_receipt_issuance', address: { full: 'Packing replacements' },
    boxes: [{ boxId: 21, receiptClaimCode: 'ABCDEF-1234567890', receiptClaimStatus: 'unclaimed', dudeIds: [] }],
  });
  const view = render(createElement(FulfillmentOrderCard, props({ order: replacementOrder, drop: binder, onDownloadSecretCode })));
  assert.ok(view.getByText('Packing replacements'));
  assert.equal(view.queryByRole('button', { name: 'Print Label' }), null);
  assert.equal(view.queryByRole('button', { name: 'Edit address for order 42' }), null);
  const png = view.getByRole('button', { name: 'Download PNG for secret code ABCDEF-1234567890' });
  assertPngButtonIgnoresKeyRepeats(png);
  fireEvent.click(png);
  assert.equal(onDownloadSecretCode.mock.callCount(), 1);
  assert.deepEqual(onDownloadSecretCode.mock.calls[0].arguments, [replacementOrder, { kind: 'box', index: 0 }]);
});

test('only shipped orders expose tracking, with HTTPS links and plain tracking identifiers', () => {
  const tracked = order({ fulfillmentTrackingCode: '  https://tracking.example.com/42  ' });
  const view = render(createElement(FulfillmentOrderCard, props({ order: tracked })));
  assert.equal(view.queryByRole('link', { name: 'Tracking' }), null);
  view.rerender(createElement(FulfillmentOrderCard, props({ order: { ...tracked, fulfillmentStatus: 'Shipped' } })));
  const link = view.getByRole('link', { name: 'Tracking' });
  assert.equal(link.getAttribute('href'), 'https://tracking.example.com/42');
  assert.equal(link.getAttribute('target'), '_blank');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  view.rerender(createElement(FulfillmentOrderCard, props({
    order: order({ fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: '  TRACK-42  ' }),
  })));
  assert.ok(view.getByText('TRACK-42'));
  assert.equal(view.queryByRole('link', { name: 'Tracking' }), null);
  view.rerender(createElement(FulfillmentOrderCard, props({ order: order({ fulfillmentStatus: undefined }) })));
  assert.ok(view.getByText('Not set'));
  assert.ok(view.getByRole('button', { name: 'Set status' }));
});

test('pack and card downloads retain original indices while used codes and duplicate claims remain correctly displayed', (t) => {
  const onDownloadSecretCode = t.mock.fn<Props['onDownloadSecretCode']>();
  const current = order({
    boxes: [
      { boxId: 11, receiptClaimCode: 'USED-PACK', receiptClaimStatus: 'claimed', dudeIds: [101] },
      { boxId: 12, receiptClaimCode: ' PACK-SECRET ', claimCode: 'OLD-CODE', dudeIds: [102] },
      { boxId: 13, dudeIds: [] },
    ],
    cardClaims: [
      { figureId: 103, receiptClaimCode: 'PROCESSING-CARD', receiptClaimStatus: 'processing' },
      { figureId: 104, receiptClaimCode: ' CARD-SECRET ', receiptClaimStatus: 'unclaimed' },
      { figureId: 105, receiptClaimCode: '' },
    ],
    looseDudes: [103, 104, 106],
  });
  const inputs = props({ order: current, figureMetadataByKey: figureMetadata(101, 102, 103, 104, 105, 106), onDownloadSecretCode });
  const view = render(createElement(FulfillmentOrderCard, inputs));
  assert.equal(view.queryByRole('button', { name: 'Download PNG for secret code USED-PACK' }), null);
  assert.equal(view.queryByRole('button', { name: 'Download PNG for secret code PROCESSING-CARD' }), null);
  assert.ok(view.getByText('USED-PACK').classList.contains('fulfillment-secret-code--used'));
  assert.ok(view.getByText('PROCESSING-CARD').classList.contains('fulfillment-secret-code--used'));
  assert.equal(view.queryByText('OLD-CODE'), null);
  assert.equal(view.getAllByText('Secret code unavailable').length, 2);
  assert.equal(view.getAllByRole('img', { name: 'Card 103' }).length, 1);
  assert.equal(view.getAllByRole('img', { name: 'Card 104' }).length, 1);
  assert.ok(view.getByRole('img', { name: 'Card 106' }));
  const packImage = view.container.querySelector('.box-contents .fulfillment-pack-secret-image');
  assert.ok(packImage);
  assert.equal(packImage.getAttribute('aria-hidden'), 'true');
  fireEvent.click(view.getByRole('button', { name: 'Download PNG for secret code PACK-SECRET' }));
  fireEvent.click(view.getByRole('button', { name: 'Download PNG for secret code CARD-SECRET' }));
  assert.deepEqual(onDownloadSecretCode.mock.calls.map((call) => call.arguments), [
    [current, { kind: 'box', index: 1 }],
    [current, { kind: 'card-claim', index: 1 }],
  ]);
  view.rerender(createElement(FulfillmentOrderCard, { ...inputs, secretCodeDownloadDisabled: true }));
  for (const button of view.getAllByRole('button', { name: /^Download PNG/ })) {
    assert.equal((button as HTMLButtonElement).disabled, true);
    fireEvent.click(button);
  }
  assert.equal(onDownloadSecretCode.mock.callCount(), 2);
});

for (const dropId of ['mi_note_cards', 'mi_note_cards_devnet']) {
  test(`${dropId} fulfillment shows clean packs while codes or contents are pending and clean cards`, async () => {
    const drop = FRONTEND_DROPS[dropId];
    const records = await Promise.all([1, 9, 1401, 1430].map(id => loadFigureMetadata(dropId, id)));
    const figureMetadataByKey: Props['figureMetadataByKey'] = {};
    for (const record of records) {
      assert.ok(record);
      figureMetadataByKey[figureMetadataCacheKey(dropId, record.id)] = record;
    }
    const view = render(createElement(FulfillmentOrderCard, props({
      drop,
      figureMetadataByKey,
      order: order({
        dropId,
        boxes: [
          { boxId: 1, claimCode: 'PENDING-CONTENTS', dudeIds: [] },
          { boxId: 9, dudeIds: [] },
          { boxId: 704, claimCode: 'PACK-SECRET', dudeIds: [1401, 1430] },
        ],
        looseDudes: [1],
        cardClaims: [{ figureId: 9, receiptClaimCode: 'CARD-SECRET' }],
      }),
    })));
    assert.deepEqual(
      Array.from(view.container.querySelectorAll('.fulfillment-pack-secret-image'), image => image.getAttribute('src')),
      [1, 9, 2].map(id => `https://cdn.lil.org/nft/mi_note_cards/packs/clean/${id}.webp`),
    );
    assert.ok(view.getByText('Assigned cards pending'));
    assert.ok(view.getByText('Secret code unavailable'));
    assert.deepEqual(
      Array.from(view.container.querySelectorAll('.figure-image'), image => image.getAttribute('src')).sort(),
      [1, 9, 1401, 1430].map(id => `https://cdn.lil.org/nft/mi_note_cards/clean/${id}.webp`).sort(),
    );
  });
}

test('direct-delivery boxes render product tiles and preserve code status and download targets', (t) => {
  const drop = FRONTEND_DROPS.card_nft_binder;
  const current = order({
    dropId: drop.dropId,
    boxes: [
      { boxId: 7, claimCode: 'USED-BINDER', receiptClaimStatus: 'processing', dudeIds: [] },
      { boxId: 8, claimCode: 'BINDER-SECRET', dudeIds: [] },
    ],
  });
  const onDownloadSecretCode = t.mock.fn<Props['onDownloadSecretCode']>();
  const view = render(createElement(FulfillmentOrderCard, props({ drop, order: current, onDownloadSecretCode })));
  assert.equal(view.container.querySelector('.box-contents'), null);
  const tiles = view.container.querySelectorAll('.figure-tile');
  assert.equal(tiles.length, 2);
  assert.ok(within(tiles[0] as HTMLElement).getByRole('img', { name: /binder.*7/i }));
  assert.ok(within(tiles[1] as HTMLElement).getByRole('img', { name: /binder.*8/i }));
  assert.equal(view.queryByRole('button', { name: 'Download PNG for secret code USED-BINDER' }), null);
  fireEvent.click(view.getByRole('button', { name: 'Download PNG for secret code BINDER-SECRET' }));
  assert.deepEqual(onDownloadSecretCode.mock.calls[0].arguments, [current, { kind: 'box', index: 1 }]);
});

test('shared figure tiles support duplicate summaries without replacing image descriptions', () => {
  const view = render(createElement(FulfillmentFigureTiles, {
    drop: cardDrop,
    dropId: cardDrop.dropId,
    figureIds: [101, 102],
    keyPrefix: 'duplicates',
    previewMode: 'metadata_stills',
    figureMetadataByKey: figureMetadata(101, 102),
    labelOverride: ({ figureId, index }) => `${figureId} x ${index + 2}`,
  }));
  assert.ok(view.getByText('101 x 2'));
  assert.ok(view.getByText('102 x 3'));
  assert.equal(view.getByRole('img', { name: 'Card 101' }).getAttribute('src'), 'https://assets.example.com/101.png');
  assert.equal(view.getByRole('img', { name: 'Card 102' }).getAttribute('src'), 'https://assets.example.com/102.png');
});
