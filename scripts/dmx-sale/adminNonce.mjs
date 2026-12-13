import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { keccak256, parseTransaction, recoverTransactionAddress } from 'viem';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { writeJsonOnce } from '../shared/durableJsonJournal.ts';
import { admin, root } from './sepolia.mjs';

export const allocatorDirectory = resolve(root, '.operations/dmx-stripe-allocator');
export const safeSponsorDirectory = resolve(root, '.operations/passkey-safe-sepolia/sponsor');

export function replacementJournal(directory) {
  const file = name => resolve(directory, name + '.json');
  return {
    directory: resolve(directory),
    files: () => readdirSync(directory),
    has: name => existsSync(file(name)),
    record: name => {
      const stat = lstatSync(file(name));
      assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe replacement journal file');
      return JSON.parse(readFileSync(file(name), 'utf8'));
    },
    save: (name, value) => writeJsonOnce(file(name), value),
  };
}

export function latestFundingRound(journal) {
  let number = 1;
  while (journal.has('funding-' + (number + 1))) ++number;
  const name = number === 1 ? 'funding' : 'funding-' + number;
  const plan = journal.has(name) ? journal.record(name) : null;
  const complete = journal.has(name + '-complete');
  assert.ok(plan || (!complete && !journal.has(name + '-signed')), 'Funding journal is missing its frozen plan');
  const abandoned = journal.has(name + '-superseded');
  assert.ok(!abandoned || (plan && !journal.has(name + '-signed')), 'A signed funding round cannot be superseded');
  return {name, next: 'funding-' + (number + 1), pending: !!plan && !plan.alreadyFunded && !complete && !abandoned};
}

export async function nativePurchaseDraft(journal, client, sender = admin) {
  let number = 1;
  let name = 'purchase';
  while (journal.has(name + '-superseded')) {
    assert.ok(journal.has(name), 'Missing superseded native purchase plan');
    const previous = journal.record(name);
    const superseded = journal.record(name + '-superseded');
    const orphaned = /^0x[0-9a-f]{64}$/i.test(superseded.canonicalBlockHash) && superseded.canonicalBlockHash !== previous.blockHash;
    assert.ok(superseded.nonce === previous.nonce && superseded.originalBlockHash === previous.blockHash &&
      (orphaned || superseded.reason === 'abandoned'),
      'Invalid superseded native purchase snapshot');
    name = 'purchase-' + ++number;
  }
  const plan = journal.has(name) ? journal.record(name) : null;
  const signed = journal.has('purchase-signed');
  assert.ok(!signed || plan, 'Missing signed native purchase plan');
  assert.ok(!journal.has('purchase-complete') || signed, 'Missing signed native purchase transaction');
  if (client && plan) {
    assert.ok(plan.chainId === 11155111 && plan.admin === sender && Number.isSafeInteger(plan.nonce) && plan.nonce >= 0,
      'Invalid native purchase reservation');
    assert.ok(Number.isSafeInteger(plan.block) && plan.block >= 0 && /^0x[0-9a-f]{64}$/i.test(plan.blockHash), 'Invalid native purchase snapshot');
  }
  if (client && plan && !signed) {
    const block = await client.getBlock({blockNumber:BigInt(plan.block)});
    assert.ok(block.number === BigInt(plan.block) && /^0x[0-9a-f]{64}$/i.test(block.hash), 'Cannot verify native purchase snapshot');
    if (block.hash !== plan.blockHash) {
      journal.save(name + '-superseded', {nonce:plan.nonce, originalBlockHash:plan.blockHash, canonicalBlockHash:block.hash});
      return {name:'purchase-' + (number + 1), plan:null};
    }
  }
  return {name, plan};
}

export async function abandonNativePurchase(journal) {
  assert.ok(!journal.has('purchase-signed') && !journal.has('purchase-complete'), 'A signed native purchase cannot be abandoned');
  const {name, plan} = await nativePurchaseDraft(journal);
  if (plan) journal.save(name + '-superseded', {nonce:plan.nonce, originalBlockHash:plan.blockHash, reason:'abandoned'});
  return {reserved:false, ...(plan ? {releasedNonce:plan.nonce} : {})};
}

export async function requireSettledFunding(client, journals, sender = admin, throughNonce = Infinity) {
  let lastReserved = -1;
  for (const journal of journals) {
    const round = latestFundingRound(journal);
    if (!round.pending || !journal.has(round.name + '-signed')) continue;
    const plan = journal.record(round.name);
    assert.ok(plan.chainId === 11155111 && plan.admin === sender && Number.isSafeInteger(plan.nonce) && plan.nonce >= 0,
      'Unexpected funding reservation');
    if (plan.nonce <= throughNonce) lastReserved = Math.max(lastReserved, plan.nonce);
  }
  if (lastReserved >= 0) {
    const nonce = await client.getTransactionCount({address:sender, blockTag:'finalized'});
    assert.ok(nonce > lastReserved, 'Resume the signed operator funding payment before using the administrator nonce');
  }
}

function* operatorSignatures(directory, matches) {
  const directories = [directory];
  while (directories.length) {
    const current = directories.pop();
    let entries;
    try { entries = readdirSync(current, {withFileTypes:true}); }
    catch (error) { if (current !== directory && error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      if (entry.isDirectory()) directories.push(resolve(current, entry.name));
      else if (matches(entry)) yield entry;
    }
  }
}

export function withMainnetNonce({journal, name, admin: sender, step, supersedes}, work, operations = resolve(root, '.operations')) {
  if (!journal.directory) return work();
  assert.match(sender, /^0x[0-9a-f]{40}$/);
  assert.ok(Number.isSafeInteger(step.nonce) && step.nonce >= 0);
  const matches = entry => entry.name === 'activate-signed.json' ||
    /^dmx-(sale-mainnet-|mainnet-allocator|proceeds-)/.test(relative(operations, entry.parentPath)) &&
    /-signed(-\d+)?\.json$/.test(entry.name);
  return withMetadataLock(resolve(operations, 'dmx-mainnet-' + sender + '.lock'), async () => {
    const reservations = new Map();
    for (const entry of operatorSignatures(operations, matches)) {
      const attempt = replacementJournal(entry.parentPath).record(entry.name.slice(0, -5));
      const tx = parseTransaction(attempt.raw);
      if (tx.chainId !== 1 || tx.nonce !== step.nonce) continue;
      assert.equal(keccak256(attempt.raw), attempt.hash, 'Invalid administrator transaction journal');
      if ((await recoverTransactionAddress({serializedTransaction: attempt.raw})).toLowerCase() !== sender) continue;
      if (entry.parentPath === journal.directory && entry.name === name + '-signed.json') continue;
      assert.ok(!reservations.has(attempt.hash), 'Duplicate administrator transaction journals');
      reservations.set(attempt.hash, {entry, supersedes: attempt.supersedes});
    }
    let round = Number(/^configure-retry-(\d+)$/.exec(name)?.[1]);
    while (supersedes) {
      const previous = reservations.get(supersedes);
      const expected = round === 1 ? 'configure' : 'configure-retry-' + (round - 1);
      assert.ok(round > 0 && previous?.entry.parentPath === journal.directory && previous.entry.name === expected + '-signed.json',
        'Missing matching signed tier edit for this nonce');
      reservations.delete(supersedes);
      supersedes = previous.supersedes;
      --round;
    }
    if (reservations.size) {
      const {entry} = reservations.values().next().value;
      assert.fail('Administrator nonce ' + step.nonce + ' is reserved by ' + relative(operations, resolve(entry.parentPath, entry.name)));
    }
    return work();
  });
}

export async function requireSettledRedemptions(client, throughNonce = Infinity,
  {directory = resolve(root, '.operations'), sender = admin, ownHash} = {}) {
  let finalizedCount;
  for (const entry of operatorSignatures(directory, item => item.name === 'signed.json' || item.name === 'activate-signed.json')) {
    const journal = replacementJournal(entry.parentPath);
    if (entry.name === 'signed.json' && !journal.has('fees') && !journal.has('prepared')) continue;
    const {raw} = journal.record(entry.name.slice(0, -5));
    const tx = parseTransaction(raw);
    if (tx.chainId !== 11155111 || tx.nonce > throughNonce || (ownHash && keccak256(raw) === ownHash)) continue;
    finalizedCount ??= await client.getTransactionCount({address: sender, blockTag: 'finalized'});
    if (tx.nonce >= finalizedCount && (await recoverTransactionAddress({serializedTransaction: raw})).toLowerCase() === sender) {
      assert.fail('Resume the signed Sepolia redemption in ' + entry.parentPath + ' before using the administrator nonce');
    }
  }
}

export function withAdminNonceLock(work, releaseClient, throughNonce = Infinity, ownRedemptionHash) {
  return withMetadataLock(resolve(root, '.operations', 'sepolia-funding-' + admin + '.lock'), async () => {
    if (releaseClient) {
      assert.equal(await releaseClient.getChainId(), 11155111);
      const nonce = typeof throughNonce === 'function' ? await throughNonce() : throughNonce;
      assert.ok(nonce === Infinity || Number.isSafeInteger(nonce) && nonce >= 0, 'Invalid administrator nonce');
      await requireSettledFunding(releaseClient, [allocatorDirectory, safeSponsorDirectory].map(replacementJournal), admin, nonce);
      await requireSettledRedemptions(releaseClient, nonce, {ownHash: ownRedemptionHash});
    }
    return work();
  });
}
