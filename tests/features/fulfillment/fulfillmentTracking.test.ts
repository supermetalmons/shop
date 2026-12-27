import test from 'node:test';
import assert from 'node:assert/strict';
import {
  automaticShipStationTrackingUpdate,
  fulfillmentTrackingForShipment,
  normalizeOptionalFulfillmentTrackingCode,
  resolveFulfillmentTrackingHref,
  sanitizeFulfillmentTrackingCode,
  shipStationLabelForTracking,
  shipStationTrackingCodeUpdate,
  shipStationTrackingHref,
  shouldDisplayFulfillmentTrackingCode,
} from '../../../shared/fulfillmentTracking.ts';

test('fulfillment tracking code sanitizers trim outer whitespace only', () => {
  const trackingLink = 'https://carrier.example/track?id=AB 123&ref=CD';
  assert.equal(sanitizeFulfillmentTrackingCode(`  ${trackingLink}\t\n`), trackingLink);
});

test('fulfillment tracking code normalizers omit empty sanitized values', () => {
  assert.equal(normalizeOptionalFulfillmentTrackingCode('   \t\n'), undefined);
});

test('fulfillment tracking hrefs allow absolute https urls only', () => {
  const cases: Array<{ name: string; value: unknown; expected: string | undefined }> = [
    {
      name: 'trimmed HTTPS URL',
      value: ' https://carrier.example/track?id=AB123 ',
      expected: 'https://carrier.example/track?id=AB123',
    },
    {
      name: 'uppercase HTTPS scheme',
      value: 'HTTPS://carrier.example/track?id=AB123',
      expected: 'HTTPS://carrier.example/track?id=AB123',
    },
    { name: 'HTTP URL', value: 'http://carrier.example/track?id=AB123', expected: undefined },
    { name: 'javascript URL', value: 'javascript:alert(1)', expected: undefined },
    { name: 'data URL', value: 'data:text/html,hello', expected: undefined },
    { name: 'protocol-relative URL', value: '//carrier.example/track?id=AB123', expected: undefined },
    { name: 'malformed HTTPS URL', value: 'https:carrier.example/track?id=AB123', expected: undefined },
    { name: 'hostless HTTPS URL', value: 'https://', expected: undefined },
    { name: 'invalid port', value: 'https://carrier.example:99999/track', expected: undefined },
    { name: 'plain tracking code', value: 'AB123', expected: undefined },
    { name: 'empty value', value: '   ', expected: undefined },
    { name: 'non-string value', value: null, expected: undefined },
  ];

  for (const entry of cases) {
    assert.equal(resolveFulfillmentTrackingHref(entry.value), entry.expected, entry.name);
  }
});

test('fulfillment tracking code display requires Shipped status and a non-empty code', () => {
  assert.equal(shouldDisplayFulfillmentTrackingCode('Shipped', 'AB 123'), true);
  assert.equal(shouldDisplayFulfillmentTrackingCode('Preparing', 'AB 123'), false);
  assert.equal(shouldDisplayFulfillmentTrackingCode('', 'AB 123'), false);
  assert.equal(shouldDisplayFulfillmentTrackingCode('Shipped', '   '), false);
});

const label = { labelId: 'label-1', shipmentId: 'shipment-1', status: 'completed' as const, carrierCode: 'stamps_com', trackingNumber: 'AB123' };
const usps = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=AB123';

test('ShipStation tracking uses the carrier code and routes GlobalPost services separately', () => {
  for (const carrierCode of ['usps', 'usps_walleted', ' StAmPs_CoM ', 'endicia']) {
    assert.equal(shipStationTrackingHref({ ...label, carrierCode }), usps);
  }
  for (const serviceCode of ['globalpost_economy', 'globalpost_priority_smart_saver', ' GP_PLUS ']) {
    assert.equal(shipStationTrackingHref({ ...label, serviceCode }), 'https://www.goglobalpost.com/track-detail/?t=AB123');
  }
  assert.equal(shipStationTrackingHref({ ...label, carrierCode: ' GlobalPost ' }),
    'https://www.goglobalpost.com/track-detail/?t=AB123');
  assert.equal(shipStationTrackingHref({ ...label, carrierCode: 'other', serviceCode: 'globalpost_priority' }), undefined);
  for (const carrierCode of ['dhl_express', ' DHL_ecommerce ', 'dhl_global_mail', 'deutsche_post_dhl']) {
    assert.equal(shipStationTrackingHref({ ...label, carrierCode, status: 'processing' }),
      'https://www.dhl.com/us-en/home/tracking.html?tracking-id=AB123&submit=1');
  }
});

test('carrier tracking keeps special characters inside a single query parameter', () => {
  const trackingNumber = '  001+A/B &other=1#ref  ';
  const url = new URL(shipStationTrackingHref({ ...label, trackingNumber })!);
  assert.equal(url.hostname, 'tools.usps.com');
  assert.deepEqual([...url.searchParams], [['tLabels', trackingNumber.trim()]]);
  assert.equal(url.hash, '');
});

test('unsupported and untrackable labels keep the number, inactive labels clear only automatic tracking', () => {
  for (const overrides of [{ carrierCode: undefined }, { carrierCode: 'usps_other' }, { trackable: false }]) {
    const next = { ...label, ...overrides };
    assert.equal(shipStationTrackingHref(next), undefined);
    assert.equal(shipStationTrackingCodeUpdate(undefined, undefined, next), label.trackingNumber);
  }
  assert.equal(shipStationTrackingHref({ ...label, trackingNumber: ' ' }), undefined);
  for (const status of ['error', 'voided'] as const) {
    const next = { ...label, status };
    assert.equal(shipStationTrackingHref(next), undefined);
    assert.equal(shipStationTrackingCodeUpdate(usps, label, next), null);
    assert.equal(shipStationTrackingCodeUpdate('https://manual.example/one', label, next), undefined);
  }
});

test('an unavailable carrier URL stays manual unless its label is voided or the shipment conflicts', () => {
  const replacement = { ...label, labelId: 'label-2', trackingNumber: 'NEW' };
  for (const previous of [{ ...label, trackable: false }, { ...label, status: 'error' }, { ...label, status: 'voided' }] as const) {
    const voided = previous.status === 'voided';
    assert.equal(shipStationTrackingCodeUpdate(usps, previous, previous, 'Shipped'), voided ? null : undefined);
    assert.equal(shipStationTrackingCodeUpdate(usps, previous, replacement, 'Shipped'), voided ? shipStationTrackingHref(replacement) : undefined);
    const conflicting = { ...previous, shipmentId: 'another-shipment' };
    assert.equal(shipStationTrackingCodeUpdate(usps, conflicting, replacement, 'Shipped'), shipStationTrackingHref(replacement));
    assert.equal(shipStationTrackingCodeUpdate('https://tracking.example/manual', conflicting, replacement, 'Shipped'), undefined);
  }
});

test('a confirmed void overrides stale label status for carrier links and saved automatic tracking', () => {
  for (const status of ['completed', 'processing', 'error', 'voided'] as const) {
    const stored = { ...label, status };
    const retired = shipStationLabelForTracking(stored, [label.labelId]);
    assert.equal(retired?.status, 'voided');
    assert.equal(stored.status, status);
    assert.equal(shipStationTrackingHref(retired), undefined);
    for (const code of [undefined, label.trackingNumber, usps]) {
      assert.equal(fulfillmentTrackingForShipment(code, retired, 'Preparing'), undefined);
      assert.equal(fulfillmentTrackingForShipment(code, retired, 'Shipped'), undefined);
    }
    assert.equal(fulfillmentTrackingForShipment('MANUAL', retired, 'Shipped'), 'MANUAL');
  }
  assert.equal(shipStationTrackingHref(shipStationLabelForTracking(label, ['unrelated'])), usps);
});

test('a replacement label updates legacy numbers and automatic links without clobbering manual values', () => {
  const replacement = { ...label, labelId: 'label-2', trackingNumber: 'NEW' };
  const expected = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW';
  assert.equal(shipStationTrackingCodeUpdate(label.trackingNumber, label, replacement), expected);
  assert.equal(shipStationTrackingCodeUpdate(usps, label, replacement), expected);
  assert.equal(shipStationTrackingCodeUpdate(usps, label, { ...replacement, trackingNumber: undefined }), null);
  for (const manual of ['MANUAL', 'https://tracking.example/custom']) {
    assert.equal(shipStationTrackingCodeUpdate(manual, undefined, label), undefined);
    assert.equal(shipStationTrackingCodeUpdate(manual, label, replacement), undefined);
  }
});

test('a shipped order distinguishes a newly assigned number from tracking cleared by staff', () => {
  const pending = { ...label, status: 'processing' as const, trackingNumber: undefined };
  assert.equal(shipStationTrackingCodeUpdate(undefined, pending, label, 'Shipped'), usps);
  assert.equal(shipStationTrackingCodeUpdate(undefined, { ...label, status: 'error' }, label, 'Shipped'), usps);
  assert.equal(shipStationTrackingCodeUpdate(undefined, label, label, 'Shipped'), undefined);
});

test('correcting a label shipment preserves a staff clear but allows a first number or a new label', () => {
  const previous = { ...label, shipmentId: 'previous', trackingNumber: 'OLD' };
  for (const status of ['completed', 'processing'] as const) {
    const active = { ...previous, status };
    assert.equal(shipStationTrackingCodeUpdate(undefined, active, label, 'Shipped'), undefined);
    assert.equal(shipStationTrackingCodeUpdate(undefined, active, label, 'Preparing'), usps);
    assert.equal(shipStationTrackingCodeUpdate(undefined, { ...active, trackingNumber: undefined }, label, 'Shipped'), usps);
    assert.equal(shipStationTrackingCodeUpdate(undefined, active, { ...label, labelId: 'replacement' }, 'Shipped'), usps);
  }
});

test('correcting a label shipment without a number removes only the previous shipment tracking', () => {
  const corrected = { ...label, shipmentId: 'current', trackingNumber: undefined };
  for (const code of [label.trackingNumber, usps]) {
    assert.equal(shipStationTrackingCodeUpdate(code, label, corrected, 'Shipped'), null);
  }
  assert.equal(shipStationTrackingCodeUpdate('MANUAL', label, corrected, 'Shipped'), undefined);
});

test('automatic tracking survives a brief number gap only on the same shipment and label', () => {
  const pending = { ...label, status: 'processing' as const, trackingNumber: undefined };
  assert.equal(automaticShipStationTrackingUpdate(usps, label, pending), undefined);
  assert.equal(automaticShipStationTrackingUpdate(usps, label, { ...pending, labelId: 'next' }), null);
  assert.equal(automaticShipStationTrackingUpdate(usps, label, { ...pending, shipmentId: 'next' }), null);
  assert.equal(automaticShipStationTrackingUpdate(usps, label, undefined), null);
  assert.equal(automaticShipStationTrackingUpdate(undefined, pending, label), usps);
});
