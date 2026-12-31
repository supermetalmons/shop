import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AddressLookupTableAccount, ComputeBudgetProgram, Keypair, PublicKey, VersionedTransaction,
} from '@solana/web3.js';
import { API_DROPS } from '../../../cloud/workers/api/src/dropConfig.ts';
import { irlClaimTestHooks as claim } from '../../../cloud/workers/api/src/irlClaim.ts';
import { receiptTransferTestHooks as transfer } from '../../../cloud/workers/api/src/receiptTransfer.ts';
import { SOLANA_MAX_RAW_TX_BYTES } from '../../../cloud/workers/api/src/solanaTransaction.ts';
import { deliveryLookupAddresses } from '../../../scripts/shared/dropResources.ts';
import { checkedReceiptTreeSpace } from '../../../scripts/shared/receiptTree.ts';
import { BOX_MINTER_MAX_ITEMS_PER_BOX } from '../../../shared/boxMinterProtocol.ts';

const tree = { maxDepth: 24, maxBufferSize: 64, canopyDepth: 7 };

function packets(canopyDepth: number, itemsPerBox: number, includeOptions: boolean) {
  const config = {
    ...API_DROPS.card_nft_2, itemsPerBox,
    receiptsTreeMaxDepth: tree.maxDepth, receiptsTreeCanopyDepth: canopyDepth,
  };
  const runtime = claim.buildRuntime(config);
  const transferRuntime = transfer.buildRuntime(config);
  const { collectionMint: collection, receiptsMerkleTree: merkle } = runtime;
  const addresses = deliveryLookupAddresses({
    programId: runtime.boxMinterProgramId, configPda: runtime.boxMinterConfigPda,
    treasury: new PublicKey(config.treasury), collection, merkle,
  });
  const lookup = new AddressLookupTableAccount({
    key: new PublicKey(config.deliveryLookupTable),
    state: { addresses, deactivationSlot: 0xffff_ffff_ffff_ffffn, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0 },
  });
  const owner = Keypair.generate().publicKey;
  const cosigner = Keypair.generate();
  const destination = Keypair.generate().publicKey;
  const hash = new PublicKey(Buffer.alloc(32, 99)).toBase58();
  const asset = {
    ownership: { owner: owner.toBase58(), ...(includeOptions && { delegate: Keypair.generate().publicKey.toBase58() }) },
    compression: { leaf_id: 1, data_hash: hash, creator_hash: hash, ...(includeOptions && { asset_data_hash: hash, flags: 0 }) },
  };
  const proof = {
    tree_id: merkle.toBase58(), root: hash,
    proof: Array.from({ length: tree.maxDepth }, (_, i) => new PublicKey(Buffer.alloc(32, i + 1)).toBase58()),
  };
  const common = {
    context: { apiKey: 'test', signal: new AbortController().signal, providerFetch: async () => assert.fail('unexpected RPC') },
    owner, blockhash: hash, loadLookupTable: async () => [lookup],
  };
  const dudeIds = Array.from({ length: itemsPerBox }, (_, i) => i + 1);
  return {
    claim: () => claim.buildPreparedTransaction({
      ...common, runtime, cosigner,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        claim.burnInstruction(owner, collection, claim.parseProof(asset, proof, runtime, owner.toBase58())),
        claim.mintReceiptsInstruction(runtime, cosigner.publicKey, owner, collection, dudeIds),
      ],
    }),
    transfer: () => transfer.buildPreparedTransaction({
      ...common, runtime: transferRuntime,
      instruction: transfer.buildTransferInstruction(
        transfer.parseProof(asset, proof, transferRuntime, owner.toBase58()), owner, destination, collection,
      ),
    }),
  };
}

test('receipt trees require a canopy only for the levels beyond the 17-account Bubblegum limit', () => {
  for (const maxDepth of [17, 18, 19, 20, 24, 26, 30]) {
    const maxBufferSize = maxDepth >= 26 ? 512 : 64;
    assert.ok(checkedReceiptTreeSpace({ maxDepth, maxBufferSize, canopyDepth: maxDepth - 17 }) > 0);
  }
  assert.throws(() => checkedReceiptTreeSpace({ ...tree, canopyDepth: 6 }), /18 proof accounts.*at most 17.*canopyDepth to at least 7/);
});

test('17 uncovered nodes fit a delegated receipt burn, maximum mint and transfer with both Bubblegum options', async () => {
  const built = packets(tree.canopyDepth, BOX_MINTER_MAX_ITEMS_PER_BOX, true);
  const claimBytes = await built.claim();
  assert.ok(claimBytes.length <= SOLANA_MAX_RAW_TX_BYTES);
  assert.equal(VersionedTransaction.deserialize(claimBytes).message.addressTableLookups.length, 1);
  assert.ok((await built.transfer()).length <= SOLANA_MAX_RAW_TX_BYTES);
});

test('a depth-24 tree without a canopy overflows even with the deployed lookup addresses', async () => {
  assert.throws(() => checkedReceiptTreeSpace({ ...tree, canopyDepth: 0 }), /24 proof accounts.*canopyDepth to at least 7/);
  await assert.rejects(packets(0, 3, false).claim(), /Claim transaction too large \(1341 bytes > 1232\)/);
  await assert.rejects(packets(0, BOX_MINTER_MAX_ITEMS_PER_BOX, true).transfer(), /Receipt transfer transaction too large/);
});
