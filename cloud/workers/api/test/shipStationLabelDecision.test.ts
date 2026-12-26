import assert from 'node:assert/strict';
import test from 'node:test';
import type { FulfillmentShipStationLabel as Label } from '../../../../shared/contracts.ts';
import { shouldClearShipStationPurchaseState } from '../../../../shared/shipstationLabels.ts';
import { decideLabelScan, decideStoredLabel, type LabelSearch } from '../src/shipstation/labelDiscovery.ts';
import { PostageAttempt, purchaseState } from '../src/shipstation/purchaseState.ts';
import { parseDeliveryOrderShipStation } from '../src/deliveryOrderReadModel.ts';

const base: LabelSearch = { voidedLabelIds: new Set(['retired']), errorPeers: [] };
const error = (labelId: string, purchasedAt?: number): Label => ({
  labelId, status: 'error', shipmentId: 'shipment', purchasedAt,
});

function permutations<T>(values: T[]): T[][] {
  if (values.length < 2) return [values];
  return values.flatMap((value, index) =>
    permutations(values.filter((_, i) => i !== index)).map(rest => [value, ...rest]));
}

test('fixed error sets converge across listing order, missing dates, and sparse direct lookups', () => {
  for (const first of [undefined, 10, 20]) {
    for (const second of [undefined, 10, 20]) {
      for (const third of [undefined, 10, 20]) {
        const rows = [error('c', first), error('a', second), error('b', third)];
        const orders = permutations(rows);
        const initial = decideLabelScan(base, rows, new Map(), 'initial');
        if (initial.kind !== 'adopt') return assert.fail();
        const { label, errorPeers } = initial.result;
        const dates = [first, second, third];
        assert.equal(label.purchasedAt ?? 0, Math.max(...dates.map(time => time ?? 0)));
        for (const listed of orders) {
          assert.deepEqual(decideLabelScan(base, listed, new Map(), 'initial'), initial);
          for (const inactiveDate of [undefined, label.purchasedAt]) {
            const checked = {
              ...base, inactive: { ...label, purchasedAt: label.purchasedAt ?? 1000 },
              inactiveDate, errorPeers: errorPeers ?? [], latestVoidedLabelCreatedAt: 5,
            };
            const retry = decideLabelScan(checked, listed, new Map(), 'retry');
            assert.equal(retry.kind, dates.includes(undefined) ? 'review' : 'check-pending');
            if (retry.kind !== 'check-pending') continue;
            for (const partial of [listed, listed.slice(1), [listed[0]], []]) {
              const next = decideLabelScan({ ...checked, inactiveDate: retry.inactiveDate }, partial, new Map(), 'recheck');
              assert.equal(next.kind, 'clear');
            }
          }
        }
      }
    }
  }
});

test('a tied group never absorbs new IDs, tracking changes or a verified active peer', () => {
  const rows = ['a', 'b', 'c'].map(id => error(id, 10));
  const initial = decideLabelScan(base, rows, new Map(), 'initial');
  if (initial.kind !== 'adopt' || !initial.result.errorPeers) return assert.fail();
  const checked = { ...base, inactive: initial.result.label, errorPeers: initial.result.errorPeers };
  for (const phase of ['retry', 'recheck'] as const) {
    for (const next of [error('other', 10), { ...rows[1], trackingNumber: 'changed' }, error('new', 20)]) {
      const result = decideLabelScan(checked, [rows[2], next], new Map(), phase);
      if (result.kind !== 'adopt') return assert.fail();
      assert.equal(result.result.label, next);
    }
    const active = { ...rows[1], status: 'completed' as const, trackingNumber: 'verified' };
    const verified = new Map([[active.labelId, { label: active }]]);
    const result = decideLabelScan(checked, [{ ...active, trackingNumber: 'listed' }], verified, phase);
    assert.deepEqual(result, { kind: 'adopt', result: { label: active, source: 'lookup' } });
  }
});

test('subsecond evidence refines the same ID without hiding another error in the same second', () => {
  const current = error('current', 1800);
  const peer = error('peer', 1800);
  for (const inactiveDate of [undefined, 1000, 1800]) {
    const checked = {
      ...base, inactive: current, inactiveDate, errorCreatedAt: current.purchasedAt,
      errorPeers: [{ labelId: peer.labelId, trackingNumber: 'KNOWN' }],
    };
    for (const phase of ['retry', 'recheck'] as const) {
      for (const listed of [[peer], [current, peer], [peer, error('current', 1000)]]) {
        const unchanged = decideLabelScan(checked, [...listed, error('old', 1799)], new Map(), phase);
        assert.deepEqual(unchanged, { kind: phase === 'retry' ? 'check-pending' : 'clear', inactiveDate: 1800 });
        for (const changed of [error('new', 1800), error('new', 1801), { ...peer, trackingNumber: 'CHANGED' }]) {
          const result = decideLabelScan(checked, [...listed.filter(row => row.labelId !== changed.labelId), changed], new Map(), phase);
          if (result.kind !== 'adopt') return assert.fail();
          assert.equal(result.result.label, changed);
        }
      }
    }
  }
});

test('each competing error uses its own timestamp evidence before filtering or ranking', () => {
  const current = error('current', 1800);
  const checked = {
    ...base, inactive: current, inactiveDate: 1000, errorCreatedAt: 1800,
    errorPeers: [{ labelId: 'peer', trackingNumber: 'OLD' }],
  };
  const direct = { ...error('candidate', 1000), trackingNumber: 'DIRECT' };
  const verified = new Map([[direct.labelId, { label: direct }]]);
  for (const phase of ['retry', 'recheck'] as const) {
    for (const time of [1400, 1799, 1800, 1801, 1900]) {
      const row = { ...error('candidate', time), status: 'processing' as const, trackingNumber: 'LISTED' };
      for (const rows of permutations([row, current])) {
        const decision = decideLabelScan(checked, rows, verified, phase);
        if (time < 1800) {
          assert.equal(decision.kind, phase === 'recheck' ? 'clear' : 'check-pending');
        } else {
          if (decision.kind !== 'adopt') return assert.fail();
          assert.equal(decision.result.source, 'lookup');
          assert.deepEqual(decision.result.label, { ...direct, purchasedAt: time });
        }
      }
    }
    const newer = { ...error('candidate', 1900), status: 'completed' as const };
    const changed = { ...error('peer', 1000), trackingNumber: 'CHANGED' };
    for (const rows of permutations([newer, changed, error('middle', 1850)])) {
      const decision = decideLabelScan(checked, rows, verified, phase);
      if (decision.kind !== 'adopt') return assert.fail();
      assert.deepEqual(decision.result.label, { ...direct, purchasedAt: 1900 });
    }
    for (const trackingNumber of [undefined, 'OLD', 'CHANGED']) {
      const peer = { ...error('peer', 1000), trackingNumber };
      const decision = decideLabelScan(checked, [peer], new Map(), phase);
      if (trackingNumber === 'CHANGED') {
        if (decision.kind !== 'adopt') return assert.fail();
        assert.deepEqual(decision.result.label, { ...peer, purchasedAt: 1800 });
      } else {
        assert.equal(decision.kind, phase === 'recheck' ? 'clear' : 'check-pending');
      }
    }
  }
});

test('ambiguous precision cannot establish that a competing error predates the checked error', () => {
  const checked = {
    ...base, inactive: error('current', 1000), inactiveDate: 1800, errorCreatedAt: 1000,
    errorPeers: [{ labelId: 'peer', trackingNumber: 'OLD' }],
  };
  for (const phase of ['retry', 'recheck'] as const) {
    const peer = { ...error('peer', 1000), trackingNumber: 'CHANGED' };
    assert.equal(decideLabelScan(checked, [peer], new Map(), phase).kind, 'review');
    const row = { ...error('new', 1900), status: 'processing' as const };
    const verified = new Map([[row.labelId, { label: error('new', 1400) }]]);
    assert.equal(decideLabelScan(checked, [row], verified, phase).kind, 'review');
    const undated = new Map([[row.labelId, { label: error('new') }]]);
    const olderListing = { ...row, purchasedAt: 1200 };
    const result = decideLabelScan(checked, [olderListing], undated, phase);
    assert.ok(result.kind === 'review' || result.kind === 'adopt');
    const earlier = decideLabelScan(checked, [error('old', 999)], new Map(), phase);
    assert.equal(earlier.kind, phase === 'retry' ? 'check-pending' : 'clear');
  }
});

test('incompatible creation dates for the same error require review regardless of other labels', () => {
  for (const [direct, listed] of [[1000, 2000], [1400, 1800], [1800, 1400]]) {
    const current = error('current', direct);
    const checked = { ...base, inactive: current, inactiveDate: direct };
    for (const phase of ['retry', 'recheck'] as const) {
      const disputed = error('current', listed);
      for (const rows of [[disputed], [disputed, error('competing', 1600)], [{ ...disputed, status: 'voided' as const }]]) {
        assert.equal(decideLabelScan(checked, rows, new Map(), phase).kind, 'review');
      }
      const saved = { ...checked, errorCreatedAt: listed };
      assert.equal(decideLabelScan(saved, [], new Map(), phase).kind, 'review');
    }
  }
});

test('a competing error cannot hide a date conflict or a whole-second ambiguity across a void', () => {
  const search = { ...base, latestVoidedLabelCreatedAt: 1800 };
  const other = error('other', 1850);
  for (const phase of ['initial', 'recheck'] as const) {
    for (const [listed, direct] of [[1900, 1200], [1200, 1800], [2200, 1200], [2200, 1000], [1000, 1000]]) {
      const row = { ...error('candidate', listed), status: 'processing' as const };
      const verified = new Map([[row.labelId, { label: error(row.labelId, direct) }]]);
      for (const rows of [[row], [row, other], [other, row], [row, error(row.labelId, listed)]]) {
        assert.equal(decideLabelScan(search, rows, verified, phase).kind, 'review');
      }
    }
  }
});

test('duplicate errors resolve before comparing the current label, historical errors or tied peers', () => {
  const current = error('current', 1800);
  const checked = {
    ...base, inactive: current, errorPeers: [{ labelId: 'peer', trackingNumber: 'KNOWN' }], errorCreatedAt: 1800,
  };
  const active = { ...error('active'), status: 'completed' as const };
  for (const phase of ['retry', 'recheck'] as const) {
    for (const id of ['current', 'older', 'peer']) {
      for (const conflicting of [
        [error(id, 1200), error(id, 1800)],
        ['KNOWN', 'CHANGED'].map(trackingNumber => ({ ...error(id, id === 'older' ? 1200 : 1800), trackingNumber })),
      ]) {
        for (const rows of permutations([...conflicting, error('middle', 1500)])) {
          assert.equal(decideLabelScan(checked, rows, new Map(), phase).kind, 'review');
          const verified = new Map([[active.labelId, { label: active }]]);
          assert.deepEqual(decideLabelScan(checked, [...rows, active], verified, phase), {
            kind: 'adopt', result: { label: active, source: 'lookup' },
          });
        }
      }
    }
    for (const rows of permutations([error('current', 1000), current, error('middle', 1500)])) {
      assert.deepEqual(decideLabelScan({ ...base, inactive: current }, rows, new Map(), phase), {
        kind: phase === 'retry' ? 'check-pending' : 'clear', inactiveDate: 1800,
      });
    }
  }
});

test('compatible duplicate errors preserve precise dates and diagnostic numbers on different rows', () => {
  const dated = error('new', 1800);
  const tracked = { ...error('new', 1000), trackingNumber: 'NUMBER' };
  for (const listed of permutations([dated, tracked, error('new')])) {
    assert.deepEqual(decideLabelScan(base, listed, new Map(), 'initial'), {
      kind: 'adopt', result: { source: 'list', label: { ...dated, trackingNumber: 'NUMBER' } },
    });
  }
});

test('conflicting numbers for the checked error stop switching between tied labels', () => {
  const inactive = { ...error('current', 1000), trackingNumber: 'DIRECT' };
  const listed = { ...inactive, trackingNumber: 'STALE' };
  const other = { ...error('peer', 1000), trackingNumber: 'OTHER' };
  const checked = { ...base, inactive, inactiveDate: 1000 };
  for (const phase of ['retry', 'recheck'] as const) {
    for (const rows of permutations([listed, other])) {
      assert.equal(decideLabelScan(checked, rows, new Map(), phase).kind, 'review');
    }
  }
});

test('an unverified local timestamp never refines a whole-second provider date', () => {
  const checked = { ...base, inactive: error('current', 1800), inactiveDate: 1000 };
  const newer = error('new', 1400);
  const result = decideLabelScan(checked, [newer], new Map(), 'retry');
  if (result.kind !== 'adopt') return assert.fail();
  assert.equal(result.result.label, newer);
});

test('only a confirmed void can establish that a listed error is historical', () => {
  const undated = { ...error('undated'), status: 'voided' as const };
  const dated = { ...error('dated', 1900), status: 'voided' as const };
  const confirmed = { ...base, latestVoidedLabelCreatedAt: 1800 };
  for (const phase of ['initial', 'recheck'] as const) {
    for (const time of [999, 1000, 1799, 1800, 1801]) {
      const failed = error('failed', time);
      for (const rows of permutations([undated, dated, failed])) {
        const decision = decideLabelScan(base, rows, new Map(), phase);
        assert.deepEqual(decision, { kind: 'adopt', result: { label: failed, source: 'list' } });
        const checked = decideLabelScan(confirmed, rows, new Map(), phase);
        if (time === 1000) assert.equal(checked.kind, 'review');
        else if (time < 1800) assert.equal(checked.kind, 'clear');
        else assert.deepEqual(checked, decision);
      }
    }
  }
});

test('active adoption is independent of both listing and verification order', () => {
  const active = (labelId: string, purchasedAt?: number): Label => ({
    labelId, shipmentId: 'shipment', status: 'completed', purchasedAt, trackingNumber: labelId,
  });
  for (const [a, b, expected] of [
    [active('a', 1000), active('b', 2000), 'b'],
    [active('a'), active('b', 1000), 'b'],
    [active('a', 1000), active('b', 1000), 'a'],
    [active('a'), active('b'), 'a'],
  ] as const) {
    const orders = permutations([a, b, active('retired', 3000)]);
    for (const rows of orders) for (const checks of orders) {
      const verified = new Map(checks.map(label => [label.labelId, { label, downloadUrl: label.labelId + '.pdf' }]));
      const result = decideLabelScan(base, rows, verified, 'initial');
      assert.partialDeepStrictEqual(result, {
        kind: 'adopt', result: { source: 'lookup', label: { labelId: expected, trackingNumber: expected }, downloadUrl: expected + '.pdf' },
      });
    }
  }
});

test('voided IDs stay terminal across all listing and lookup statuses', () => {
  const stored = { ...error('retired'), status: 'voided' as const };
  for (const status of ['completed', 'processing', 'error', 'voided'] as const) {
    const label = { ...stored, status };
    const decision = decideStoredLabel(stored, stored.shipmentId, false, { label });
    assert.equal(decision.kind, status === 'voided' ? 'verified' : 'unchanged');
    for (const phase of ['initial', 'recheck', 'missing', 'replacement-only'] as const) {
      const result = decideLabelScan(base, [label], new Map([[label.labelId, { label }]]), phase);
      assert.notEqual(result.kind, 'adopt');
    }
  }
});

const submission = {
  shipmentId: 'shipment', labelIdentity: '', claimId: null, claimedBy: null,
  purchase: { phase: 'submitting', attemptId: 'attempt', requestId: 'request' },
} as const;

test('a charge can only be released after a definite rejection or confirmation', () => {
  for (const status of [undefined, 200, 302, 400, 401, 403, 404, 408, 409, 422, 429, 500, 503]) {
    const attempt = new PostageAttempt('attempt', 'request');
    assert.equal(attempt.failure(status).kind, 'unclaimed');
    attempt.claim();
    attempt.claim();
    assert.equal(attempt.failure(status).kind, 'failed');
    attempt.dispatch(submission);
    assert.equal(attempt.failure(status).kind, [400, 401, 403, 404, 422, 429].includes(status ?? 0) ? 'failed' : 'reconcile');
    const label = { ...error('paid'), status: 'completed' } as const;
    attempt.accept(label);
    assert.deepEqual(attempt.failure(status), { kind: 'reconcile', accepted: { label, expected: submission } });
  }
  assert.equal(shouldClearShipStationPurchaseState({ status: 'voided' }, true), false);
  assert.equal(shouldClearShipStationPurchaseState({ status: 'error' }), false);
});

test('only the matching claim can dispatch once and a mismatched response cannot supply an identity', () => {
  const attempt = new PostageAttempt('attempt', 'request');
  assert.throws(() => attempt.dispatch(submission));
  assert.throws(() => attempt.accept(error('early')));
  attempt.claim();
  for (const change of [{ attemptId: 'other' }, { requestId: 'other' }]) {
    assert.throws(() => attempt.dispatch({ ...submission, purchase: { ...submission.purchase, ...change } }));
  }
  assert.deepEqual(attempt.diagnostics, { purchaseAttempted: false, purchaseAccepted: false });
  attempt.dispatch(submission);
  assert.throws(() => attempt.dispatch(submission));
  assert.throws(() => attempt.claim());
  assert.deepEqual(attempt.diagnostics, { purchaseAttempted: true, purchaseAccepted: false });
  assert.throws(() => attempt.accept({ ...error('wrong'), status: 'completed', shipmentId: 'other' }));
  assert.deepEqual(attempt.diagnostics, { purchaseAttempted: true, purchaseAccepted: true });
  assert.deepEqual(attempt.failure(400), { kind: 'reconcile', accepted: undefined });
  assert.throws(() => attempt.accept(error('again')));
  assert.throws(() => attempt.dispatch(submission));
});

test('expiry releases only an identifiable preparation and preserves paid or ambiguous claims', () => {
  const base = { status: 'purchasing', claimedAt: 1, rateId: 'rate', attemptId: crypto.randomUUID(), requestId: crypto.randomUUID() };
  const state = (changes: object, now = 120_001) => purchaseState(parseDeliveryOrderShipStation({
    shipstation: { shipmentId: 'shipment', labelPurchase: { ...base, ...changes } },
  }), now);
  for (const phase of ['preparing', 'submitting', undefined]) {
    assert.equal(state({ phase }, 120_000), 'live');
    assert.equal(state({ phase }), phase === 'preparing' ? 'release-preparation' : 'expired');
    assert.equal(state({ phase, attemptId: undefined }), 'expired');
    assert.equal(state({ phase, status: 'unknown' }), 'unidentified');
    for (const acceptedLabel of [null, { ...error('paid'), status: 'completed' }]) {
      assert.equal(state({ phase, acceptedLabel }), 'reconcile');
    }
  }
  assert.equal(state({ status: 'failed' }), 'available');
});
