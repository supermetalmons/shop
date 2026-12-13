import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {getContractAddress, keccak256, zeroHash} from 'viem';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {replacementJournal} from './adminNonce.mjs';
import {etherscanKey, frozenControllerSource, MainnetSourceVerification, mainnetSourceStore,
  verifyControllerCreation} from './mainnet-source.mjs';
import {admin, collection, digest, mainnetProvider, root} from './mainnet-state.mjs';
import {mainnetCreationGasCap, readAttempts, validateMainnetRaw, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {allocator, deploymentData, poolHash, price, v2} from './v3-inventory.mjs';

export const acceptedV3SourceSha256 = '2123072ed3138993858d1ee79bf9b73e125116c08ddb6b000df7818d4d9f2f60';
const contractName = 'DMXSaleControllerV3';
const providers = ['sourcify', 'etherscan'];

export function frozenV3Source(journal) {
  const source = journal.record('source');
  assert.equal(source.chainId, 1);
  assert.equal(source.admin, admin);
  assert.equal(source.collection, collection);
  assert.equal(source.unitPriceWei, price.toString());
  assert.match(source.address, /^0x[0-9a-f]{40}$/);
  assert.equal(source.predecessor, v2);
  assert.equal(source.allocator, allocator);
  assert.equal(source.poolHash, poolHash);
  assert.match(source.runtimeKeccak256, /^0x[0-9a-f]{64}$/);
  assert.equal(getContractAddress({from: admin, nonce: BigInt(source.nonce)}).toLowerCase(), source.address);
  const artifact = journal.record('controller-artifact');
  const input = journal.record('compiler-input');
  assert.equal(digest(artifact), source.artifactHash, 'V3 artifact differs from the frozen release');
  assert.equal(digest(input), source.compilerInputHash, 'V3 compiler input differs from the frozen release');
  const creationCode = deploymentData(artifact);
  assert.equal(keccak256(creationCode), source.creationHash);
  return frozenControllerSource({source, artifact, input, contractName, acceptedSourceSha256: acceptedV3SourceSha256, creationCode});
}

export async function verifyV3SourceDeployment(client, journal, bundle) {
  assert.equal(await client.getChainId(), 1);
  const attempts = readAttempts('deploy', journal);
  assert.ok(attempts.length, 'Deploy the frozen V3 controller before source verification');
  for (const {admin: sender, step, raw} of attempts) {
    assert.equal(sender, admin);
    assert.equal(step.to, null);
    assert.equal(step.value ?? '0', '0');
    assert.equal(step.nonce, bundle.source.nonce);
    await validateMainnetRaw(raw, admin, step, bundle.creationCode, bundle.source.maximumFeeWei, mainnetCreationGasCap);
  }
  const proof = await verifyMainnetAttempt(client, attempts);
  assert.ok(proof, 'Wait for three canonical V3 deployment confirmations');
  const deployment = await verifyControllerCreation(client, bundle, proof, {
    collection, owner: admin, PRICE: price, predecessor: v2, originalPoolHash: poolHash, allocationOperator: allocator,
    remaining: 0n, saleOpen: false, initialCount: 0n, initialPoolHash: zeroHash, allocatedCount: 0n,
    pricingRevision: 1n, discountAllowance: 1n, discountsPaused: true, maxDiscountedMints: 0n, totalDiscountedMints: 0n,
  });
  assert.equal(deployment.runtimeKeccak256, bundle.source.runtimeKeccak256, 'Controller runtime differs from the rehearsal');
  return deployment;
}

export function requireV3SourceVerification(journal, proof, runtimeKeccak256) {
  const {source, sourceSha256, compilerVersion} = frozenV3Source(journal);
  assert.equal(runtimeKeccak256, source.runtimeKeccak256);
  const identity = {chainId: 1, contractName, contractAddress: source.address, transactionHash: proof.hash,
    deploymentBlock: proof.block, deploymentBlockHash: proof.blockHash, artifactSha256: source.artifactHash,
    standardInputSha256: source.compilerInputHash, runtimeKeccak256, compilerVersion, verified: true,
    frozenSourcesMatch: true, compilerSettingsMatch: true, constructorArgsMatch: true, sourceSha256};
  return Object.fromEntries(providers.map(provider => {
    const name = provider + '-verification';
    assert.ok(journal.has(name), 'Missing V3 verification from ' + provider);
    const report = journal.record(name);
    for (const [key, expected] of Object.entries(identity)) {
      assert.deepEqual(report[key], expected, 'V3 verification mismatch for ' + provider + ' ' + key);
    }
    if (provider === 'sourcify') {
      assert.ok([report.match, report.creationMatch, report.runtimeMatch].every(value => ['match', 'exact_match'].includes(value)));
      assert.equal(report.creationBytecodeMatch, true);
      assert.equal(report.runtimeBytecodeMatch, true);
    } else {
      assert.equal(report.match, 'exact_match');
      assert.equal(report.abiMatches, true);
    }
    return [provider, report];
  }));
}

export async function runV3SourceVerification({client, journal, provider, mode, store, fetch, etherscanApiKey}) {
  assert.ok(providers.includes(provider) && ['submit', 'status', 'verify'].includes(mode));
  const bundle = frozenV3Source(journal);
  const deployment = await verifyV3SourceDeployment(client, journal, bundle);
  const verifier = new MainnetSourceVerification({bundle, deployment, store, fetch, etherscanApiKey});
  const result = await verifier[provider](mode);
  if (result.verified) journal.save(provider + '-verification', result);
  return result;
}

if (import.meta.main) {
  try {
    const [provider, mode, ...extra] = process.argv.slice(2);
    assert.ok(providers.includes(provider) && ['submit', 'status', 'verify'].includes(mode) && !extra.length,
      'Use v3-source.mjs sourcify|etherscan submit|status|verify');
    const directory = resolve(root, '.operations/dmx-sale-mainnet-v3');
    privateDirectory(directory, root, 'existing');
    const journal = replacementJournal(directory);
    const records = resolve(directory, 'source-verification');
    const store = mainnetSourceStore(records);
    const result = await withMetadataLock(resolve(records, '.source.lock'), () => runV3SourceVerification({
      client: mainnetProvider(), journal, provider, mode, store,
      ...(provider === 'etherscan' ? {etherscanApiKey: etherscanKey()} : {}),
    }));
    console.log(JSON.stringify(result, null, 2));
    if (result.pending) process.exitCode = 2;
  } catch {
    console.error('DMX V3 source verification failed. Check the private verification records before retrying.');
    process.exitCode = 1;
  }
}
