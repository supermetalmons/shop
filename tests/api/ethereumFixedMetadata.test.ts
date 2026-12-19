import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import verification from '../../releases/111k-relic-names-2026-11-11/verification.json' with { type: 'json' };
import { fixedEthereumMetadata } from '../../shared/ethereum/fixedMetadata.ts';
import { ethereumItemDisplayIdMaximum, ethereumMetadataTokenId } from '../../shared/ethereum/protocol.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

for (const { scope } of verification.deployments) {
  test(`fixed containers reproduce the complete ${scope.deploymentId} publication`, () => {
    const hashes = [];
    for (const kind of ['crate', 'warehouse', 'relic'] as const) {
      for (let displayId = 1; displayId <= ethereumItemDisplayIdMaximum(kind); displayId++) {
        const metadata = fixedEthereumMetadata(scope, kind, displayId);
        assert.ok(metadata);
        hashes.push([ethereumMetadataTokenId(kind, displayId), sha256(JSON.stringify(metadata, null, 2) + '\n')]);
      }
    }
    assert.equal(hashes.length, 6078);
    assert.equal(sha256(JSON.stringify(hashes)), scope.chainId === 1
      ? 'ca5d1f1b3ecf23f5182bd8449744cacd68e0df6501f3d20dc8bf45bdcb2a153a'
      : '560f959f1ce59d991d377d8de356077adbb7a94c03c03b9d1a840bf729c68477');
  });

  test(`only published containers qualify for ${scope.deploymentId}`, () => {
    for (const kind of ['artwork', 'artwork_receipt', 'crate_receipt', 'relic_receipt'] as const) {
      assert.equal(fixedEthereumMetadata(scope, kind, 1), undefined);
    }
    for (const displayId of [0, 1.5, 19, NaN]) assert.equal(fixedEthereumMetadata(scope, 'relic', displayId), undefined);
    for (const change of [{ chainId: 31337 }, { deploymentId: null }, { deploymentId: 'another' },
      { contractAddress: `0x${'11'.repeat(20)}` }, { metadataBaseUri: scope.metadataBaseUri + 'other/' }]) {
      assert.equal(fixedEthereumMetadata({ ...scope, ...change }, 'crate', 1), undefined);
    }
  });
}
