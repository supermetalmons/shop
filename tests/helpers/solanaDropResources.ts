import { createHash } from 'node:crypto';
import { AddressLookupTableProgram, PublicKey, type AccountInfo } from '@solana/web3.js';
import { resolveDropConfigRole } from '../../shared/dropConfigRoles.ts';
import type { DeploymentRegistryDrop } from '../../shared/deploymentRegistry.ts';
import { BUBBLEGUM_PROGRAM_ADDRESS, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS } from '../../shared/solanaProgramAddresses.ts';
import { bubblegumTreeConfigPda } from '../../scripts/shared/receiptTree.ts';

export const int = (value: number | bigint, size: 2 | 4 | 8) => {
  const bytes = Buffer.alloc(size);
  if (size === 8) bytes.writeBigUInt64LE(BigInt(value));
  else if (size === 4) bytes.writeUInt32LE(Number(value));
  else bytes.writeUInt16LE(Number(value));
  return bytes;
};
export const str = (value: string) => Buffer.concat([int(Buffer.byteLength(value), 4), Buffer.from(value)]);
export const account = (data: Buffer, owner: string, lamports = 1_000_000): AccountInfo<Buffer> => ({
  data, owner: new PublicKey(owner), lamports, executable: false, rentEpoch: 0,
});

export function collectionBytes(authority: PublicKey, delegates: PublicKey[], config: {
  collectionMetadataUri: string;
  collectionMetadata: { name: string; creators: readonly { address: string }[] };
  royaltiesAuthority?: PublicKey | null;
}, bubblegum = true) {
  const metadata = config.collectionMetadata;
  const base = Buffer.concat([Buffer.from([5]), authority.toBuffer(), str(metadata.name),
    str(config.collectionMetadataUri), int(22, 4), int(22, 4)]);
  const plugins = [
    { type: 0, authority: config.royaltiesAuthority ? Buffer.concat([Buffer.from([3]), config.royaltiesAuthority.toBuffer()])
      : Buffer.from([config.royaltiesAuthority === null ? 0 : 2]), data: Buffer.concat([Buffer.from([0]), int(500, 2), int(1, 4),
      new PublicKey(metadata.creators[0].address).toBuffer(), Buffer.from([100, 0])]) },
    { type: 4, authority: Buffer.from([2]), data: Buffer.concat([Buffer.from([4]), int(delegates.length, 4), ...delegates.map(key => key.toBuffer())]) },
  ];
  if (bubblegum) plugins.push({ type: 15,
    authority: Buffer.concat([Buffer.from([3]), new PublicKey(BUBBLEGUM_PROGRAM_ADDRESS).toBuffer()]), data: Buffer.from([15]) });
  let offset = base.length + 9;
  const records = plugins.map(plugin => {
    const record = Buffer.concat([Buffer.from([plugin.type]), plugin.authority, int(offset, 8)]);
    offset += plugin.data.length;
    return record;
  });
  return Buffer.concat([base, Buffer.from([3]), int(offset, 8), ...plugins.map(plugin => plugin.data),
    Buffer.from([4]), int(plugins.length, 4), ...records, int(0, 4)]);
}

export function treeAccounts(plan: { authority: string; receiptTree: { address: string; space: number } }) {
  const tree = Buffer.alloc(plan.receiptTree.space);
  tree[0] = 1; tree.writeUInt32LE(64, 2); tree.writeUInt32LE(14, 6);
  const configKey = bubblegumTreeConfigPda(new PublicKey(plan.receiptTree.address));
  configKey.toBuffer().copy(tree, 10);
  const config = Buffer.alloc(96);
  Buffer.from([122, 245, 175, 248, 171, 34, 0, 207]).copy(config);
  new PublicKey(plan.authority).toBuffer().copy(config, 8);
  new PublicKey(plan.authority).toBuffer().copy(config, 40);
  config.writeBigUInt64LE(16384n, 72); config[90] = 1;
  return [account(tree, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS), account(config, BUBBLEGUM_PROGRAM_ADDRESS)] as const;
}

export function lookupAccount(authority: PublicKey, addresses: PublicKey[], slot: number) {
  const data = Buffer.alloc(56 + addresses.length * 32);
  data.writeUInt32LE(1); data.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, 4); data.writeBigUInt64LE(BigInt(slot), 12);
  data[21] = 1; authority.toBuffer().copy(data, 22);
  addresses.forEach((address, index) => address.toBuffer().copy(data, 56 + index * 32));
  return account(data, AddressLookupTableProgram.programId.toBase58());
}

export function configuration(drop: DeploymentRegistryDrop, authority: PublicKey, role: 'mint' | 'operations', started: boolean, minted: number) {
  const expected = resolveDropConfigRole(drop, role);
  const base = Buffer.concat([
    Buffer.from([0x3e, 0x1d, 0x74, 0xbc, 0xdb, 0xf7, 0x30, 0xe3]), authority.toBuffer(),
    new PublicKey(drop.paymentRouting?.deliveryPaymentReceiver || drop.treasury!).toBuffer(), new PublicKey(drop.collectionMint).toBuffer(),
    int(Math.round(drop.priceSol * 1e9), 8), int(Math.round(drop.discountPriceSol * 1e9), 8), Buffer.from(drop.discountMerkleRoot, 'hex'),
    int(expected.maxSupply, 4), Buffer.from([drop.maxPerTx, expected.itemsPerBox]), int(minted, 4),
    str(drop.namePrefix), str(drop.symbol), str(drop.metadataBase), Buffer.from([Number(started), 1, drop.discountMintsPerWallet]),
    str(drop.figureNamePrefix), Buffer.alloc(37), createHash('sha256').update(expected.configId).digest(),
  ]);
  const padded = Buffer.concat([base, Buffer.alloc(376 - base.length)]);
  if (!drop.paymentRouting) return padded;
  const extension = Buffer.alloc(112);
  Buffer.from('MONSPAY\0').copy(extension); extension[8] = 1; extension[9] = drop.paymentRouting.mintProceeds.length;
  drop.paymentRouting.mintProceeds.forEach((recipient, index) => {
    new PublicKey(recipient.address).toBuffer().copy(extension, 10 + index * 32); extension[106 + index] = recipient.percentage;
  });
  return Buffer.concat([padded, extension]);
}
