import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { requireHistoricalMainnetCompletion } from '../../../../scripts/ethereum-metadata/mixedReleaseCompletion.ts';
import { getInstalledMixedAllocation } from '../../../../shared/ethereum/installedMixedAllocation.ts';
import { mixedAllocationCounts } from '../../../../shared/ethereum/revealMixedAllocation.ts';

function historicalRelease(version: number) {
  const path = `releases/111k-catalog-v${version}/verification.json`;
  const proof = JSON.parse(readFileSync(path, 'utf8'));
  const counts = mixedAllocationCounts(getInstalledMixedAllocation(proof.batchId).definition);
  function reject(change: object) {
    assert.throws(() => requireHistoricalMainnetCompletion(counts, { ...proof, ...change }, path),
      /Incomplete or inconsistent catalog release results/);
  }
  return { proof, counts, path, reject };
}

test('all pre-package mainnet releases retain their original completion evidence', () => {
  for (let version = 11; version <= 22; version++) {
    const { proof, counts, path } = historicalRelease(version);
    requireHistoricalMainnetCompletion(counts, proof, path);
  }
});

test('historical mainnet completion requires a settled registry, publication and cleanup', () => {
  const { proof: { registry, publication, cleanup }, reject } = historicalRelease(22);
  for (const change of [{ state: 'paused' }, { operationPointerCleared: false }, { originalRevision: undefined },
    { revision: registry.originalRevision + 2 }]) reject({ registry: { ...registry, ...change } });
  for (const change of [{ slots: 111_110 }, { verificationPasses: 1 }, { publiclyReadyAtVerification: publication.readyAtActivation },
    { hatchedAtVerification: -1 }, { conflicts: 1 }, { retrying: 1 }, { failedEnrichment: 1 }, { pendingEnrichment: 1 }]) {
    reject({ publication: { ...publication, ...change } });
  }
  reject({ cleanup: undefined });
  reject({ cleanup: { ...cleanup, temporaryCandidates: undefined } });
  reject({ cleanup: { ...cleanup, openHatchJobs: 1 } });
});

test('historical scheduler evidence requires a successful run after the deadline and a verified invocation from v14', () => {
  for (const version of [11, 14]) {
    const { proof: { scheduler, activatedUtc }, reject } = historicalRelease(version);
    const { successfulRuns, verifiedInvocation } = scheduler;
    reject({ scheduler: undefined });
    reject({ scheduler: { ...scheduler, successfulRuns: successfulRuns.slice(0, -1) } });
    reject({ scheduler: { ...scheduler, successfulRuns: [{ ...successfulRuns.at(-1), errors: 1 }] } });
    if (version < 14) continue;
    reject({ scheduler: { ...scheduler, verifiedInvocation: undefined } });
    for (const change of [{ ethereumReveal: 'failed' }, { scheduledUtc: activatedUtc },
      { workerVersionId: 'b06157a6-3de7-4096-800a-b7a45a095611' }]) {
      reject({ scheduler: { ...scheduler, verifiedInvocation: { ...verifiedInvocation, ...change } } });
    }
  }
});
