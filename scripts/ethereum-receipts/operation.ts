import assert from 'node:assert/strict';
import { readRenderManifestBytes, validateRenderManifest } from '../111k-receipts/render.mjs';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { createReceiptOrderId, readReceiptChainSnapshot, requireReceiptBefore, signReceiptRedemption,
  broadcastReceiptRedemption, verifyReceiptChain, type ReceiptChainDependencies } from './chain.ts';
import { ensureReceiptDirectory, assertReceiptDirectory, operationPaths, readReceiptJson, saveReceiptJson } from './files.ts';
import { prepareReceiptMetadata, applyReceiptMetadata, verifyReceiptMetadata, observeReceiptMetadata, preflightPreparedReceiptMetadata,
  type ReceiptMetadataDependencies } from './metadata.ts';
import { finalizeReceiptOperation, verifyFinalReceiptOperation } from './finalize.ts';
import { parseReceiptTokenIds, receiptTokenIds, requireReceiptAddress, receiptSha256, validateReceiptPlan,
  type ReceiptPlan, type ReceiptPrepareInput } from './model.ts';
import { cleanupReceiptSignerTemporaryFiles, createReceiptSigner } from './signers.ts';
import { recoverReceiptJournalTemporaryFiles } from './recovery.ts';

export type ReceiptOperationDependencies = {
  chain?: ReceiptChainDependencies; metadata?: ReceiptMetadataDependencies; now?: () => number;
  orderId?: () => number; prepareMetadata?: typeof prepareReceiptMetadata;
};
export async function prepareReceiptOperation(input: ReceiptPrepareInput, dependencies: ReceiptOperationDependencies = {}): Promise<ReceiptPlan> {
  assert.equal(input.network, 'mainnet');
  assert.equal(input.deploymentId, 'mainnet-v1');
  const holder = requireReceiptAddress(input.holder), tokenIds = parseReceiptTokenIds(input.tokenIds), receiptIds = receiptTokenIds(tokenIds);
  assert.ok(/^[1-9]\d{0,17}$/.test(input.maximumFeeWei), 'Specify a positive maximum gas fee in wei');
  await ensureReceiptDirectory(input.directory);
  const paths = operationPaths(input.directory);
  const manifestBody = readRenderManifestBytes(input.renderManifestPath, 4 * 1024 * 1024);
  const manifest = validateRenderManifest(JSON.parse(manifestBody.toString('utf8')));
  const imageManifestSha256 = receiptSha256(manifestBody);
  const images = tokenIds.map(id => {
    const image = manifest.images.find(image => image.tokenId === id);
    assert.ok(image, `Render manifest does not contain artwork ${id}`);
    return image;
  });
  const existing = await readReceiptJson<ReceiptPlan>(paths.plan);
  if (existing) {
    validateReceiptPlan(existing);
    for (const [key, value] of Object.entries({ holder, tokenIds, images, imageManifestSha256, maximumFeeWei: input.maximumFeeWei })) {
      assert.deepEqual(existing[key as keyof ReceiptPlan], value, 'Existing operation inputs differ; resume the original selection');
    }
    return existing;
  }
  const orderId = (dependencies.orderId ?? createReceiptOrderId)();
  const before = await (dependencies.chain?.readSnapshot ?? readReceiptChainSnapshot)(holder, tokenIds, receiptIds, orderId, dependencies.chain?.rpc);
  requireReceiptBefore(before, { holder, tokenIds, receiptIds });
  const metadata = await (dependencies.prepareMetadata ?? prepareReceiptMetadata)({ directory: input.directory,
    renderManifestPath: input.renderManifestPath, renderManifestBytes: manifestBody,
    deploymentId: input.deploymentId, holder, tokenIds }, dependencies.metadata);
  const body = { version: 1 as const, preparedAt: new Date((dependencies.now ?? Date.now)()).toISOString(), scope: metadata.scope,
    holder, tokenIds, receiptIds, orderId, configId: 1 as const, feeWei: '0' as const, maximumFeeWei: input.maximumFeeWei,
    imageManifestSha256, images, metadataJournalSha256: metadata.journalSha256, before };
  const plan: ReceiptPlan = { ...body, planSha256: receiptSha256(JSON.stringify(body)) };
  validateReceiptPlan(plan);
  await saveReceiptJson(paths.plan, plan, true);
  return plan;
}
export async function runReceiptOperation(command: 'prepare' | 'sign' | 'broadcast' | 'verify' | 'apply' | 'observe' | 'finalize',
  input: { directory: string; prepare?: ReceiptPrepareInput; signers?: string; renewAuthorization?: boolean }, dependencies: ReceiptOperationDependencies = {}): Promise<unknown> {
  assert.ok(!input.renewAuthorization || command === 'sign', 'Authorization renewal applies only to sign');
  if (command === 'prepare') await ensureReceiptDirectory(input.directory);
  else await assertReceiptDirectory(input.directory);
  const paths = operationPaths(input.directory);
  return withMetadataLock(paths.lock, async () => {
    await cleanupReceiptSignerTemporaryFiles(input.directory);
    await recoverReceiptJournalTemporaryFiles(input.directory);
    if (command === 'prepare') {
      assert.ok(input.prepare);
      const plan = await prepareReceiptOperation(input.prepare, dependencies);
      return { status: 'prepared', directory: paths.root, planSha256: plan.planSha256, scope: plan.scope,
        holder: plan.holder, tokenIds: plan.tokenIds, receiptIds: plan.receiptIds, orderId: plan.orderId, maximumFeeWei: plan.maximumFeeWei };
    }
    const chain = { ...dependencies.chain, ...(dependencies.now ? { now: dependencies.now } : {}),
      preflightMetadata: dependencies.chain?.preflightMetadata ?? ((directory: string) => preflightPreparedReceiptMetadata(directory, dependencies.metadata)) };
    if (command === 'sign') {
      assert.ok(input.signers || chain.signer, 'Signing requires --signers');
      chain.signer ??= await createReceiptSigner(input.signers!, paths.chain);
      return signReceiptRedemption(input.directory, chain, { renewAuthorization: input.renewAuthorization });
    }
    if (command === 'broadcast') return broadcastReceiptRedemption(input.directory, chain);
    const metadata = { ...dependencies.metadata,
      verifyChain: dependencies.metadata?.verifyChain ?? ((directory: string, options?: { requireFinalized?: boolean; writeObservation?: boolean }) => verifyReceiptChain(directory, { ...chain, ...options })) };
    if (command === 'apply') return applyReceiptMetadata(input.directory, metadata);
    if (command === 'observe') return observeReceiptMetadata(input.directory, metadata);
    if (command === 'finalize') return finalizeReceiptOperation(input.directory, metadata);
    if (await readReceiptJson(paths.final)) return verifyFinalReceiptOperation(input.directory, metadata);
    const checked = await verifyReceiptChain(input.directory, chain);
    if (await readReceiptJson(`${paths.metadata}/application.json`)) return verifyReceiptMetadata(input.directory, metadata);
    return { status: 'confirmed', ...checked };
  });
}
