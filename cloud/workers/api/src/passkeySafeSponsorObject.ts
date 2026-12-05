import { DurableObject } from 'cloudflare:workers';
import { decodeFunctionData, encodeFunctionData, getAddress, keccak256, parseTransaction, recoverTransactionAddress, TransactionReceiptNotFoundError, type Hex, type TransactionReceipt } from 'viem';
import { passkeyContracts, passkeyProfile, passkeySafeAbi, passkeySafeDeployment, passkeySafeTransfer, passkeyApprovalDigest, passkeySequenceReviewDigest, type PasskeyChainId, type PasskeySafeAssertion, type PasskeySafeClaim,
  type PasskeySafeKey, type PasskeySafeTransfer, type PasskeyOutstandingApproval, type PasskeySafeTransferStatus, type PasskeySafeWallet } from '../../../../shared/passkeySafe.js';
import { raceWithSignal } from './boundedRequest.js';
import { EthereumApiError } from './ethereumError.js';
import { createPasskeySafeChain, encodePasskeySafeSignature, passkeySponsorPolicy, safeTransferReceiptMatches, type SafeCall, type SafeDeployment } from './passkeySafeChain.js';
import { retryPasskeyApproval } from './passkeyWallet.js';
import { PasskeySafeJournal, transferOp, type CoordinatedSafeSubmission, type HistoricalApproval, type ObservedApproval, type SafeAttempt, type SafeIntent } from './passkeySafeJournal.js';
import { PASSKEY_RECIPIENT_REJECTED } from './passkeySponsorRpc.js';
import { tarotClaimRelayerName } from './tarotClaimRelayer.js';
import type { PasskeySponsorTransactionInput, PasskeySponsorTransaction } from './tarotPasskeySponsor.js';

type Input = {wallet: PasskeySafeKey};
type TransferInput = Input & {tokenId: number; recipient: string; collection?: string; intentId?: string};
type ApprovalInput = TransferInput & {nonce: string; assertion: PasskeySafeAssertion; deadlineMs?: number; legacyOperationId?: string; acknowledgedApprovals?: string[]; reviewDigest?: string; sequenceReviewDigest?: string};
const STALE_NONCE = 'The wallet transaction changed. Approve the transfer again.';
const WATCH_INTERVAL = 8_000;
const APPROVAL_EXPIRED = 'This transfer approval expired.';
type Chain = ReturnType<typeof createPasskeySafeChain>;
const deployOp = (safe: string) => `deploy:${safe.toLowerCase()}`;

const UNDERPRICED = 'The sponsor transaction fee is below the current base fee. Mons needs to review the transaction.';
const STALLED = 'The sponsor transaction is still missing from the chain. Mons needs to review the transaction.';
const LOCATING = 'Checking which finalized transaction used the sponsor nonce.';
const DISPLACED = 'Another finalized transaction used the sponsor nonce.';
const APPROVAL_OUTSTANDING = 'The sponsor transaction ended without completing your transfer. Your approval can still send this NFT to the original recipient until another Safe transaction uses its nonce.';
const APPROVAL_CONSUMED = 'A different finalized Safe transaction used this approval’s nonce. This approval can no longer send the NFT.';
const SETTLE_SPONSOR = 'The Safe nonce has finalized. Mons needs to settle the pending sponsor nonce.';
const REVIEW_OUTSTANDING = 'Another approval is still valid for this Safe nonce. Review the outstanding approval before preparing this transfer again.';
const HISTORICAL_OUTSTANDING = 'This earlier approval may still send the NFT to its original recipient. Mons is checking the finalized Safe nonce.';

function historicalResult(row:HistoricalApproval): PasskeySafeTransferStatus {
  if (row.approval_tx_hash) return {hash:row.hash,status:'confirmed',transactionHash:row.approval_tx_hash};
  return row.approval_consumed
    ? {hash:row.hash,status:'failed',transactionHash:null,safeNonceConsumed:true,error:APPROVAL_CONSUMED}
    : {hash:row.hash,status:'recovery-required',transactionHash:null,approvalOutstanding:true,error:HISTORICAL_OUTSTANDING};
}

function transferResult(hash: Hex, attempt: SafeAttempt): PasskeySafeTransferStatus {
  if (attempt.approval_tx_hash) return {hash, transactionHash:attempt.approval_tx_hash, status:'confirmed'};
  if (attempt.approval_consumed && attempt.state !== 'confirmed') {
    return {hash, transactionHash:attempt.state === 'failed' ? attempt.winning_hash ?? attempt.tx_hash : null,
      status:'failed', safeNonceConsumed:true, error:APPROVAL_CONSUMED};
  }
  if (attempt.state === 'failed') {
    const transactionHash = attempt.winning_hash ?? attempt.tx_hash;
    return {hash, transactionHash, status:'recovery-required', approvalOutstanding:true, error:APPROVAL_OUTSTANDING};
  }
  const status = attempt.state === 'confirmed' ? attempt.state : attempt.recovery ? 'recovery-required' : 'pending';
  return {hash, transactionHash: attempt.winning_hash ?? attempt.tx_hash, status, ...(attempt.recovery ? {error: attempt.recovery} : {})};
}

async function verifyStoredAttempt(row: Pick<SafeAttempt,'intent_json'|'key_json'|'signer'|'raw'|'sender_nonce'|'fee'|'tx_hash'|'wallet'|'sender'>, chainId:PasskeyChainId) {
  const intent: SafeIntent = JSON.parse(row.intent_json);
  const plan = passkeySafeDeployment(JSON.parse(row.key_json) as PasskeySafeKey, row.signer, chainId);
  const raw = row.raw as `0x02${string}`;
  const tx = parseTransaction(raw);
  if (tx.type !== 'eip1559' || tx.chainId !== chainId || tx.nonce !== row.sender_nonce ||
      (tx.value ?? 0n) !== 0n || !tx.to || !tx.data || !tx.gas || !tx.maxFeePerGas || tx.gas * tx.maxFeePerGas !== BigInt(row.fee) ||
      keccak256(raw) !== row.tx_hash || plan.address !== row.wallet || (await recoverTransactionAddress({serializedTransaction:raw})) !== row.sender) {
    throw new Error('Invalid stored wallet sponsor transaction.');
  }
  if (intent.kind === 'deploy') {
    if (intent.profile !== passkeyProfile(chainId) || intent.initializer !== plan.initializer || intent.saltNonce !== plan.saltNonce ||
      getAddress(tx.to) !== plan.to || tx.data !== plan.data) throw new Error('Invalid stored wallet deployment.');
  } else {
    const transfer = intent.transfer;
    const {transfer: calculated, args} = passkeySafeTransfer(plan.address, transfer.collection, transfer.tokenId, transfer.recipient, transfer.nonce, transfer.intentId,chainId);
    const call = decodeFunctionData({abi: passkeySafeAbi, data:tx.data});
    if (transfer.hash !== calculated.hash || getAddress(tx.to) !== plan.address || call.functionName !== 'execTransaction' ||
      tx.data !== encodeFunctionData({abi:passkeySafeAbi,functionName:'execTransaction',args:[...args, call.args[9]]})) {
      throw new Error('Invalid stored wallet transfer.');
    }
  }
  return {intent, plan};
}

export class PasskeySafeSponsorObject extends DurableObject<Env> {
  private readonly journal: PasskeySafeJournal;
  private readonly chainId:PasskeyChainId;
  private tail: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.id.equals(env.PASSKEY_SAFE_SPONSOR.idFromName('sepolia'))) this.chainId=11155111;
    else if (ctx.id.equals(env.PASSKEY_SAFE_SPONSOR.idFromName('mainnet'))) this.chainId=1;
    else throw new Error('Invalid wallet sponsor chain.');
    this.journal = new PasskeySafeJournal(ctx.storage.sql,this.chainId,()=>passkeySponsorPolicy(env,this.chainId).dayBudget);
    const pending = this.journal.haveLive() || this.journal.pendingSubmissions().length || this.journal.coordinatorSettlements().length;
    const next = Math.min(this.journal.nextWatch() ?? Infinity, this.journal.nextApprovalCheck() ?? Infinity, pending ? Date.now() + WATCH_INTERVAL : Infinity);
    if (Number.isFinite(next)) ctx.blockConcurrencyWhile(() => this.schedule(Math.max(Date.now()+1_000, next)));
  }

  private requireScope() {
    const name = this.chainId === 1 ? 'mainnet' : 'sepolia';
    if (!this.ctx.id.equals(this.env.PASSKEY_SAFE_SPONSOR.idFromName(name))) throw new Error('Invalid wallet sponsor chain.');
  }

  private chain(signal?: AbortSignal) {
    this.requireScope();
    return createPasskeySafeChain(this.env, signal,this.chainId);
  }

  private async deployment(chain: Chain, key: PasskeySafeKey) {
    const signer = this.journal.knownSigner(key);
    return signer ? passkeySafeDeployment(key, signer,this.chainId) : chain.deployment(key);
  }

  private serialize<T>(work: () => Promise<T>) {
    const result = this.tail.then(work);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private coordinator() {
    if (this.chainId !== 1) throw new Error('Only mainnet uses the shared sponsor coordinator.');
    return this.env.TAROT_CLAIM_RELAYER.getByName(tarotClaimRelayerName(1));
  }

  private async acceptCoordinated(pending:CoordinatedSafeSubmission, result:PasskeySponsorTransaction) {
    const input = JSON.parse(pending.input_json) as PasskeySponsorTransactionInput;
    const tx = parseTransaction(result.rawTransaction as `0x02${string}`);
    const fee = BigInt(result.maximumFeeWei);
    if (result.operationId !== pending.operation_id || tx.chainId !== 1 || tx.nonce !== result.nonce ||
      !Number.isSafeInteger(result.nonce) || result.nonce < 0 || !Number.isSafeInteger(result.searchFrom) || result.searchFrom < 0 ||
      !tx.to || getAddress(tx.to) !== getAddress(input.call.to) || tx.data !== input.call.data ||
      tx.gas !== BigInt(input.gas) || tx.maxFeePerGas !== BigInt(input.maxFeePerGas) || tx.maxPriorityFeePerGas !== BigInt(input.maxPriorityFeePerGas) ||
      fee !== BigInt(input.gas) * BigInt(input.maxFeePerGas) || fee > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Invalid shared sponsor transaction.');
    }
    await verifyStoredAttempt({intent_json:JSON.stringify(input.intent),key_json:JSON.stringify(input.wallet),signer:input.signer,
      raw:result.rawTransaction,sender_nonce:result.nonce,fee:Number(fee),tx_hash:result.transactionHash,wallet:pending.wallet,sender:result.sender},1);
    const previous = this.journal.latest(pending.op);
    if (previous?.tx_hash === result.transactionHash) {
      this.journal.removePendingSubmission(pending.operation_id);
      return previous;
    }
    const row = this.journal.add({op:pending.op,wallet:pending.wallet,signer:input.signer,key:input.wallet,intent:input.intent,
      sender:result.sender,nonce:result.nonce,fee,raw:result.rawTransaction,hash:result.transactionHash,now:Date.now(),
      searchFrom:result.searchFrom,coordinatorOperationId:pending.operation_id});
    this.journal.removePendingSubmission(pending.operation_id);
    await this.schedule(Date.now()+WATCH_INTERVAL);
    return row;
  }

  private async recoverCoordinated(prepare = false, signal?:AbortSignal) {
    if (this.chainId !== 1) return;
    const coordinator = this.coordinator();
    for (const pending of this.journal.pendingSubmissions().slice(0,4)) {
      signal?.throwIfAborted();
      this.journal.checkedPendingSubmission(pending.operation_id);
      const recovered=await this.recoverCoordinatedOperation(pending.op,signal);
      if (recovered || !this.journal.pendingSubmission(pending.op)) continue;
      if (prepare && this.env.ETHEREUM_MAINNET_PASSKEYS_ENABLED === 'true') {
        signal?.throwIfAborted();
        const input = JSON.parse(pending.input_json) as PasskeySponsorTransactionInput;
        try { await this.revalidateUnsignedCoordinated(pending,input,signal); }
        catch (error) {
          signal?.throwIfAborted();
          if (error instanceof EthereumApiError) continue;
          throw error;
        }
        const result = await coordinator.preparePasskeySponsorTransaction(input);
        await this.acceptCoordinated(pending,result);
      }
    }
  }

  private async recoverCoordinatedOperation(op:string, signal?:AbortSignal) {
    if (this.chainId !== 1) return null;
    const pending=this.journal.pendingSubmission(op);
    if (!pending) return null;
    signal?.throwIfAborted();
    const expiredBeforeLookup=Date.now()>=pending.deadline_ms;
    const result=await this.coordinator().getPasskeySponsorTransaction({operationId:pending.operation_id,
      ...(expiredBeforeLookup ? {deadlineMs:pending.deadline_ms} : {})});
    if (result) return this.acceptCoordinated(pending,result);
    if (expiredBeforeLookup) this.journal.removePendingSubmission(pending.operation_id);
    return null;
  }

  private pendingCoordinatedTransfer(op:string, hash:Hex): PasskeySafeTransferStatus|null {
    return this.chainId===1 && this.journal.pendingSubmission(op) ? {hash,status:'pending',transactionHash:null} : null;
  }

  private async revalidateUnsignedCoordinated(pending:CoordinatedSafeSubmission, input:PasskeySponsorTransactionInput, signal?:AbortSignal) {
    const chain=this.chain(signal);
    const plan=await this.deployment(chain,input.wallet);
    if (plan.address!==pending.wallet || plan.signer!==input.signer) {
      throw new EthereumApiError('unavailable','The saved wallet configuration changed.');
    }
    const intent=input.intent;
    let claim:PasskeySafeClaim|undefined;
    if (intent.kind==='deploy') {
      const [contractAddress,token]=intent.claimScope.split(':');
      claim={contractAddress,tokenId:Number(token),codeHash:intent.codeHash,requestId:intent.requestId};
      await chain.eligibility(claim);
      await chain.requireReservation(claim,plan.address);
    } else {
      const transfer=intent.transfer;
      await this.checkFailedTransfers(chain,transfer);
      await chain.requireClaim(plan.address,transfer.collection,transfer.tokenId);
      const prepared=await chain.prepareTransfer(plan,transfer.tokenId,transfer.recipient,transfer.collection,transfer.intentId);
      if (prepared.transfer.hash!==transfer.hash) throw new EthereumApiError('unavailable',STALE_NONCE);
      await this.importHistorical(plan,input.wallet);
      if (this.journal.historical(input.wallet,transfer.hash)?.approval_consumed) throw new EthereumApiError('unavailable',STALE_NONCE);
    }
    this.checkTransferApprovals(plan,intent,input.approvalReview);
    const quote=await chain.quote(intent.kind==='transfer' ? intent : {kind:'deploy',call:plan});
    if (quote.gas>BigInt(input.gas) || quote.maxFeePerGas>BigInt(input.maxFeePerGas) ||
      quote.maxPriorityFeePerGas>BigInt(input.maxPriorityFeePerGas)) {
      throw new EthereumApiError('unavailable','The saved sponsor fees are not currently sufficient.');
    }
    if (claim) await chain.requireReservation(claim,plan.address);
    this.checkTransferApprovals(plan,intent,input.approvalReview);
    this.journal.requireAdmission(pending.op,pending.wallet,intent,BigInt(input.gas)*BigInt(input.maxFeePerGas),Date.now());
    signal?.throwIfAborted();
    if (Date.now()>=input.deadlineMs) throw new EthereumApiError('unavailable',APPROVAL_EXPIRED);
  }

  private async settleCoordinated(signal:AbortSignal) {
    if (this.chainId !== 1) return;
    for (const row of this.journal.coordinatorSettlements()) {
      signal.throwIfAborted();
      this.journal.checked(row.id,Date.now());
      await this.coordinator().settlePasskeySponsorTransaction({operationId:row.coordinator_operation_id!,transactionHash:row.winning_hash ?? row.tx_hash});
      this.journal.acknowledgeCoordinator(row.coordinator_operation_id!,row.tx_hash);
    }
  }

  private async walletState(chain: Chain, plan: SafeDeployment): Promise<PasskeySafeWallet> {
    const row = this.journal.latest(deployOp(plan.address));
    const base = {profile: passkeyProfile(this.chainId), address: plan.address, signer: plan.signer, transactionHash: row?.winning_hash ?? row?.tx_hash ?? null} as const;
    if (await chain.deployed(plan)) return {...base, status: 'ready', transactionHash: row?.state === 'confirmed' ? base.transactionHash : null};
    if (row?.state === 'signed' || row?.state === 'reverting' || row?.state === 'included') {
      return row.recovery ? {...base, status: 'recovery-required', error: row.recovery} : {...base, status: 'pending'};
    }
    const latestCode = await chain.client.getCode({address: plan.address, blockTag: 'latest'});
    if (latestCode && latestCode !== '0x') return {...base, status: 'pending'};
    if (this.journal.pendingSubmission(deployOp(plan.address))) return {...base,status:'pending',transactionHash:null};
    if (row?.state === 'confirmed') return {...base, status: 'recovery-required', error: 'The finalized wallet deployment could not be verified.'};
    return row?.state === 'failed' ? {...base, status: 'failed', ...(row.recovery ? {error:row.recovery} : {})} : {...base, status: 'undeployed'};
  }

  async walletInfo({wallet}: Input) {
    const chain = this.chain();
    return this.walletState(chain, await this.deployment(chain, wallet));
  }

  async ensureWallet({wallet, claim}: Input & {claim: PasskeySafeClaim}): Promise<PasskeySafeWallet> {
    return this.serialize(async () => {
      await this.recoverCoordinated();
      const chain = this.chain();
      const plan = await this.deployment(chain, wallet);
      const state = await this.walletState(chain, plan);
      if (state.status === 'ready' || state.status === 'pending' || state.status === 'recovery-required') return state;
      this.journal.requireBudget(deployOp(plan.address), plan.address, Date.now());
      await chain.eligibility(claim);
      const intent: SafeIntent = {kind: 'deploy', codeHash:claim.codeHash, profile: passkeyProfile(this.chainId), contracts: passkeyContracts(this.chainId),
        initializer: plan.initializer, saltNonce: plan.saltNonce, claimScope: `${chain.collection().toLowerCase()}:${claim.tokenId}`,
        ...(this.chainId === 1 ? {requestId:claim.requestId} : {})};
      const row = await this.submit(chain, plan, wallet, deployOp(plan.address), intent, plan, {claim});
      return {...state, status: 'pending', transactionHash: row.tx_hash};
    });
  }

  async ownership({wallet, tokenIds, collection}: Input & {tokenIds: number[]; collection?: string}) {
    const chain = this.chain();
    return chain.ownership((await this.deployment(chain, wallet)).address, tokenIds, chain.collection(collection));
  }

  private recordHistorical(plan:SafeDeployment, key:PasskeySafeKey, supplied:PasskeySafeTransfer) {
    const {transfer} = passkeySafeTransfer(plan.address,getAddress(supplied.collection),supplied.tokenId,supplied.recipient,supplied.nonce,supplied.intentId,this.chainId);
    if (getAddress(supplied.safeAddress) !== plan.address || supplied.hash !== transfer.hash) {
      throw new EthereumApiError('failed-precondition','Could not verify the historical approval.');
    }
    const created = this.journal.recordHistorical(key,transfer);
    const prior = this.journal.latest(transferOp(plan.address,transfer.hash));
    if (prior) return {created:false,status:transferResult(transfer.hash,prior)};
    const historical = this.journal.historical(key,transfer.hash);
    if (!historical) throw new EthereumApiError('unavailable','Could not verify the historical approval.');
    return {created,status:historicalResult(historical)};
  }

  async observeHistoricalApproval({wallet,transfer}:Input & {transfer:PasskeySafeTransfer}) {
    return this.serialize(async () => {
      const plan = await this.deployment(this.chain(),wallet);
      const {created,status} = this.recordHistorical(plan,wallet,transfer);
      if (created || status.approvalOutstanding) await this.schedule(Math.max(Date.now()+1_000,this.journal.nextApprovalCheck() ?? Date.now()));
      return status;
    });
  }

  private async importHistorical(plan:SafeDeployment, key:PasskeySafeKey) {
    const {results} = await this.env.OPS_DB.prepare(`SELECT i.intent_id,i.safe_nonce,i.collection,i.token_id,i.recipient,i.digest_version,i.safe_hash
      FROM passkey_wallets w JOIN passkey_transfer_intents i ON i.network=w.network AND i.user_id=w.user_id
      WHERE w.network=? AND w.address=? AND i.approval_tracking=1`)
      .bind(`eip155:${this.chainId}`,plan.address.toLowerCase()).all<{intent_id:string;safe_nonce:string;collection:string;token_id:number;recipient:string;digest_version:number;safe_hash:Hex}>();
    let created = false;
    for (const i of results) {
      if (i.digest_version!==1 && i.digest_version!==2) throw new Error('Unknown historical transfer digest.');
      const result = this.recordHistorical(plan,key,{safeAddress:plan.address,collection:getAddress(i.collection),tokenId:i.token_id,
        recipient:getAddress(i.recipient),nonce:i.safe_nonce,hash:i.safe_hash,...(i.digest_version===2 ? {intentId:i.intent_id} : {})});
      if (result.created) created=true;
    }
    if (created) await this.schedule(Date.now()+1_000);
  }

  private async checkFailedTransfers(chain: Chain, transfer: PasskeySafeTransfer) {
    for (let row = this.journal.blockingFailure(transfer); row; row = this.journal.blockingFailure(transfer)) {
      if (row.approval_consumed || !transfer.intentId || !row.winning_hash || row.winning_hash === row.tx_hash || !row.block_hash || row.block_number === null) break;
      const blockNumber = BigInt(row.block_number);
      const [finalized, canonical, tx, receipt] = await Promise.all([
        chain.client.getBlock({blockTag:'finalized',includeTransactions:false}),
        chain.client.getBlock({blockNumber,includeTransactions:false}),
        chain.client.getTransaction({hash:row.winning_hash}), chain.client.getTransactionReceipt({hash:row.winning_hash}),
      ]);
      if (finalized.number < blockNumber || canonical.number !== blockNumber || canonical.hash !== row.block_hash ||
        tx.hash !== row.winning_hash || tx.blockHash !== canonical.hash || tx.blockNumber !== blockNumber || tx.nonce !== row.sender_nonce ||
        tx.from.toLowerCase() !== row.sender.toLowerCase() || receipt.transactionHash !== tx.hash || receipt.blockHash !== canonical.hash ||
        receipt.blockNumber !== blockNumber || receipt.from.toLowerCase() !== row.sender.toLowerCase() ||
        tx.to?.toLowerCase() !== receipt.to?.toLowerCase() || tx.transactionIndex !== receipt.transactionIndex ||
        canonical.transactions[receipt.transactionIndex] !== receipt.transactionHash) {
        throw new EthereumApiError('unavailable', 'Passkey wallet service is temporarily unavailable.');
      }
      const touchesTransfer = (address: string | null) => address !== null &&
        (address.toLowerCase() === transfer.safeAddress.toLowerCase() || address.toLowerCase() === transfer.collection.toLowerCase());
      if (receipt.status !== 'success' || touchesTransfer(receipt.to) || receipt.logs.some(log => touchesTransfer(log.address))) break;
      this.journal.verifiedDisplacement(row);
    }
    this.journal.requireUnfailed(transfer);
  }

  async prepareSequencedTransfer({wallet, tokenId, recipient, collection, intentId, expectedNonce}: TransferInput & {expectedNonce?:string}): Promise<PasskeySafeTransfer & {outstandingApprovals?: PasskeyOutstandingApproval[]}> {
    if (!intentId) throw new EthereumApiError('failed-precondition', 'Refresh the wallet to prepare a new transfer.');
    const chain = this.chain();
    const plan = await this.deployment(chain, wallet);
    if (this.journal.pendingWallet(plan.address)) throw new EthereumApiError('unavailable','The wallet sponsor is waiting for its pending transactions.');
    const nft = chain.collection(collection);
    await chain.requireClaim(plan.address, nft, tokenId);
    const {transfer} = await chain.prepareTransfer(plan, tokenId, recipient, nft, intentId);
    await this.importHistorical(plan,wallet);
    await this.checkFailedTransfers(chain,transfer);
    const {waiting, approvals} = this.journal.transferReview(transfer);
    if ((expectedNonce !== undefined && expectedNonce !== transfer.nonce) || waiting) {
      throw new EthereumApiError('failed-precondition', 'Wait for the earlier transfer to settle, then review your NFTs.');
    }
    return approvals.length ? {...transfer, outstandingApprovals: approvals} : transfer;
  }

  private async schedule(at: number) {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > at) await this.ctx.storage.setAlarm(at);
  }

  async watchApproval({id,hash,deadlineMs}: {id:string;hash:string;deadlineMs:number}) {
    this.requireScope();
    if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id) ||
      !/^0x[\da-f]{64}$/i.test(hash) || !Number.isSafeInteger(deadlineMs)) throw new Error('Invalid transfer approval watch.');
    if (deadlineMs <= Date.now()) return false;
    const at = Math.min(deadlineMs, Date.now() + 1_000);
    const watch = this.journal.watchApproval(id, hash.toLowerCase() as Hex, deadlineMs, at);
    await this.schedule(watch.next_ms);
    return true;
  }

  watchSequencedApproval(input: {id:string; hash:string; deadlineMs:number}) {
    return this.watchApproval(input);
  }

  submitSequencedTransfer(input: ApprovalInput) {
    return this.admitTransfer(input);
  }

  submitTransfer(input: ApprovalInput) {
    return this.admitTransfer(input);
  }
  submitPrivateTransfer(input: ApprovalInput) {
    return this.admitTransfer(input);
  }

  private admitTransfer({wallet, tokenId, recipient, nonce, assertion, collection, intentId, deadlineMs, legacyOperationId, acknowledgedApprovals, reviewDigest, sequenceReviewDigest}: ApprovalInput, signal?: AbortSignal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return this.serialize(async () => {
      signal?.throwIfAborted();
      await this.recoverCoordinated(false,signal);
      const chain = this.chain(signal);
      const id = intentId ?? legacyOperationId;
      const hold = id && this.journal.budgetHold(id);
      if (hold && deadlineMs !== undefined && Date.now() < deadlineMs && hold.budget_retry_ms > Date.now()) {
        const prior = this.journal.historical(wallet,hold.hash);
        if (prior) return historicalResult(prior);
        throw new EthereumApiError('resource-exhausted', 'Wallet sponsorship is temporarily unavailable.');
      }
      const plan = await this.deployment(chain, wallet);
      const nft = chain.collection(collection);
      const {transfer, args} = passkeySafeTransfer(plan.address, nft, tokenId, recipient, nonce, intentId,this.chainId);
      const op = transferOp(plan.address, transfer.hash);
      await this.recoverCoordinatedOperation(op,signal);
      const prior = this.journal.latest(op);
      if (prior) return transferResult(transfer.hash, prior);
      await this.importHistorical(plan,wallet);
      const historical = () => this.journal.historical(wallet,transfer.hash);
      const saved = historical();
      if (saved?.approval_consumed) return historicalResult(saved);
      const rejection = this.journal.rejection(transfer.hash);
      if (rejection) return this.pendingCoordinatedTransfer(op,transfer.hash) ?? (saved ? historicalResult(saved) :
        {hash:transfer.hash, status:'failed' as const, transactionHash:null, error:rejection.rejection ?? STALE_NONCE});
      if (typeof deadlineMs !== 'number' || !Number.isSafeInteger(deadlineMs) || Date.now() >= deadlineMs) {
        return this.pendingCoordinatedTransfer(op,transfer.hash) ?? (saved ? historicalResult(saved) :
          {hash:transfer.hash, status:'failed' as const, transactionHash:null, error:APPROVAL_EXPIRED});
      }
      if (!intentId) {
        if (!legacyOperationId) throw new EthereumApiError('failed-precondition', 'Refresh the wallet to prepare a new transfer.');
        const {clientDataJSON, authenticatorData, signature} = assertion.response;
        const saved = await this.env.OPS_DB.prepare(`SELECT 1 AS approved FROM passkey_transfer_intents i
          JOIN passkey_wallets w ON w.network = i.network AND w.user_id = i.user_id
          WHERE i.intent_id = ? AND i.digest_version = 1 AND i.network = ? AND w.address = ?
          AND i.collection = ? AND i.token_id = ? AND i.recipient = ? AND i.safe_nonce = ? AND i.safe_hash = ? AND i.deadline_ms = ?
          AND json_extract(i.authorization,'$.response.clientDataJSON') = ?
          AND json_extract(i.authorization,'$.response.authenticatorData') = ? AND json_extract(i.authorization,'$.response.signature') = ?`)
          .bind(legacyOperationId, `eip155:${this.chainId}`,plan.address.toLowerCase(), nft.toLowerCase(), tokenId, transfer.recipient.toLowerCase(), nonce,
            transfer.hash, deadlineMs, clientDataJSON, authenticatorData, signature).first();
        if (!saved) {
          const known = historical();
          if (known) return historicalResult(known);
          throw new EthereumApiError('failed-precondition', 'Refresh the wallet to prepare a new transfer.');
        }
      }
      const reject = async (reason: string): Promise<PasskeySafeTransferStatus> => {
        const known = historical();
        if (known) return historicalResult(known);
        const pending=this.pendingCoordinatedTransfer(op,transfer.hash);
        if (pending) return pending;
        this.journal.rejectWatch(id!, transfer.hash, deadlineMs, reason);
        await this.schedule(Date.now() + 1_000);
        return {hash:transfer.hash, status:'failed', transactionHash:null, error:reason};
      };
      try {
        await this.checkFailedTransfers(chain,transfer);
        this.journal.requireBudget(op, plan.address, Date.now());
        await chain.requireClaim(plan.address, nft, tokenId);
        const prepared = await chain.prepareTransfer(plan, tokenId, recipient, nft, intentId).catch(async error => {
          if (error instanceof EthereumApiError && error.message === 'The passkey wallet does not own this NFT.' &&
            await chain.currentNonce(plan) > BigInt(nonce)) return null;
          throw error;
        });
        if (!prepared || BigInt(prepared.transfer.nonce) > BigInt(nonce)) return reject(STALE_NONCE);
        if (prepared.transfer.hash !== transfer.hash) throw new EthereumApiError('unavailable', 'Passkey wallet service is temporarily unavailable.');
        const signature = encodePasskeySafeSignature(plan.signer, wallet, transfer.hash, assertion);
        const data = encodeFunctionData({abi: passkeySafeAbi, functionName: 'execTransaction', args: [...args, signature]});
        const row = await this.submit(chain, plan, wallet, op, {kind:'transfer', transfer}, {to:plan.address, data}, {deadlineMs,signal,acknowledgedApprovals,reviewDigest,sequenceReviewDigest});
        return transferResult(transfer.hash, row);
      } catch (error) {
        if (error instanceof EthereumApiError && [PASSKEY_RECIPIENT_REJECTED, REVIEW_OUTSTANDING,STALE_NONCE].includes(error.message)) return reject(error.message);
        if (error instanceof EthereumApiError && error.message === APPROVAL_EXPIRED) {
          const known = historical();
          if (known) return historicalResult(known);
          return this.pendingCoordinatedTransfer(op,transfer.hash) ??
            {hash:transfer.hash, status:'failed' as const, transactionHash:null, error:error.message};
        }
        if (id && error instanceof EthereumApiError && error.code === 'resource-exhausted') {
          const details = error.details;
          const delay = details && typeof details === 'object' && 'retryAfterMs' in details && typeof details.retryAfterMs === 'number' &&
            Number.isFinite(details.retryAfterMs) && details.retryAfterMs > 0 ? details.retryAfterMs : 60_000;
          const until = Math.min(deadlineMs, Date.now() + delay);
          this.journal.deferBudget(id, transfer.hash, deadlineMs, until);
          await this.schedule(until);
        }
        const known = historical();
        if (known) return historicalResult(known);
        throw error;
      }
    });
  }

  async transferStatus({wallet, hash, deadlineMs}: Input & {hash: string; deadlineMs?: number}) {
    if (!/^0x[0-9a-f]{64}$/i.test(hash) || (deadlineMs !== undefined && !Number.isSafeInteger(deadlineMs))) {
      throw new EthereumApiError('invalid-argument', 'Invalid wallet operation.');
    }
    this.requireScope();
    return this.serialize(async () => {
      await this.recoverCoordinated();
      const digest = hash.toLowerCase() as Hex;
      const signer = this.journal.knownSigner(wallet);
      const op=signer ? transferOp(passkeySafeDeployment(wallet,signer,this.chainId).address,digest) : null;
      if (op) await this.recoverCoordinatedOperation(op);
      const row = op && this.journal.latest(op);
      if (row) return transferResult(digest, row);
      const historical = this.journal.historical(wallet,digest);
      if (historical) return historicalResult(historical);
      const pending=op ? this.pendingCoordinatedTransfer(op,digest) : null;
      if (pending) return pending;
      const rejection = this.journal.rejection(digest);
      if (rejection) return {hash:digest, status:'failed' as const, transactionHash:null, error:rejection.rejection ?? STALE_NONCE};
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        return {hash: digest, status:'failed' as const, transactionHash:null, error:APPROVAL_EXPIRED};
      }
      return null;
    });
  }

  private checkTransferApprovals(plan:SafeDeployment, intent:SafeIntent,
    {acknowledgedApprovals,reviewDigest,sequenceReviewDigest}: NonNullable<PasskeySponsorTransactionInput['approvalReview']> = {}) {
    if (intent.kind !== 'transfer') return;
    const {transfer} = intent;
    this.journal.requireUnfailed(transfer);
    const {waiting, approvals} = this.journal.transferReview(transfer);
    if (waiting || approvals.length && sequenceReviewDigest === undefined && this.journal.blockingFailure(transfer,false)) {
      throw new EthereumApiError('failed-precondition', REVIEW_OUTSTANDING);
    }
    if (sequenceReviewDigest !== undefined) {
      if (sequenceReviewDigest !== passkeySequenceReviewDigest(plan.address, transfer.nonce, approvals,this.chainId)) {
        throw new EthereumApiError('failed-precondition', REVIEW_OUTSTANDING);
      }
    } else {
      const expected = reviewDigest ?? passkeyApprovalDigest(plan.address, transfer.nonce, acknowledgedApprovals ?? [],this.chainId);
      if (approvals.some(approval => approval.nonce !== transfer.nonce) ||
        expected !== passkeyApprovalDigest(plan.address, transfer.nonce, approvals.map(approval => approval.hash),this.chainId)) {
        throw new EthereumApiError('failed-precondition', REVIEW_OUTSTANDING);
      }
    }
  }

  private async submit(chain: Chain, plan: SafeDeployment, wallet: PasskeySafeKey, op: string, intent: SafeIntent, call: SafeCall,
    {deadlineMs,signal,acknowledgedApprovals,reviewDigest,sequenceReviewDigest,claim}: {deadlineMs?:number;signal?:AbortSignal;acknowledgedApprovals?:string[];reviewDigest?:string;sequenceReviewDigest?:string;claim?:PasskeySafeClaim}) {
    signal?.throwIfAborted();
    const approvalReview={acknowledgedApprovals,reviewDigest,sequenceReviewDigest};
    const checkApprovals=()=>this.checkTransferApprovals(plan,intent,approvalReview);
    const quote = await chain.quote(intent.kind === 'transfer' ? intent : {kind:'deploy',call:plan});
    const now = Date.now();
    const nonce = this.chainId === 1 ? undefined : this.journal.admit(op, plan.address, intent, quote, now);
    if (this.chainId === 1) this.journal.requireAdmission(op,plan.address,intent,quote.fee,now);
    checkApprovals();
    const signed = nonce === undefined ? null : await quote.sign(nonce, call);
    const alarm = await this.ctx.storage.getAlarm();
    if (claim) await chain.requireReservation(claim, plan.address);
    if (intent.kind === 'transfer') {
      await this.importHistorical(plan,wallet);
      if (this.journal.historical(wallet,intent.transfer.hash)?.approval_consumed) throw new EthereumApiError('failed-precondition',STALE_NONCE);
    }
    signal?.throwIfAborted();
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) throw new EthereumApiError('failed-precondition', APPROVAL_EXPIRED);
    checkApprovals();
    let row:SafeAttempt;
    if (this.chainId === 1) {
      const existing=this.journal.pendingSubmission(op);
      const pending = existing ?? this.journal.putPendingSubmission(op,plan.address,{
        operationId:`passkey:${op}:${this.journal.latest(op)?.id ?? 0}`,wallet,signer:plan.signer,intent,call:{to:call.to,data:call.data.toLowerCase() as Hex},
        gas:String(quote.gas),maxFeePerGas:String(quote.maxFeePerGas),maxPriorityFeePerGas:String(quote.maxPriorityFeePerGas),
        deadlineMs:deadlineMs ?? Date.now()+5*60_000,
        ...(intent.kind==='transfer' ? {approvalReview} : {}),
      },now);
      await this.schedule(now+WATCH_INTERVAL);
      const input = JSON.parse(pending.input_json) as PasskeySponsorTransactionInput;
      let result=existing ? await this.coordinator().getPasskeySponsorTransaction({operationId:pending.operation_id}) : null;
      if (!result) {
        if (existing) await this.revalidateUnsignedCoordinated(pending,input,signal);
        result=await this.coordinator().preparePasskeySponsorTransaction(input);
      }
      row = await this.acceptCoordinated(pending,result);
      if (result.finalized) return row;
    } else {
      row = this.journal.add({op, wallet: plan.address, signer: plan.signer, key: wallet, intent, sender: quote.sender,
        nonce:nonce!, fee: quote.fee, hash: keccak256(signed!), raw:signed!, now, searchFrom: quote.searchFrom});
    }
    await this.ctx.storage.setAlarm(Math.min(alarm ?? Infinity, now + 8_000));
    try {
      await chain.broadcast(row.raw);
      this.journal.markBroadcast(row.id, Date.now());
    } catch { /* The alarm retries the persisted transaction after an uncertain submission. */ }
    return row;
  }

  private flag(row: SafeAttempt, reason: string) {
    if (row.recovery === reason && row.state === 'signed') return;
    this.journal.setState(row.id, 'signed', null, null, reason);
    const tx = parseTransaction(row.raw as `0x02${string}`);
    console.warn({event:'passkey_safe_sponsor_recovery', chainId:this.chainId,attemptId:row.id, sender:row.sender, nonce:row.sender_nonce,
      transactionHash:row.tx_hash, reason, maxFeeWei:String(row.fee), maxFeePerGas:String(tx.maxFeePerGas),
      maxPriorityFeePerGas:String(tx.maxPriorityFeePerGas)});
  }

  private async finalizedOccupant(chain: Chain, row: SafeAttempt, finalized: bigint) {
    const countAt = (number: number) => chain.client.getTransactionCount({address: row.sender, blockNumber: BigInt(number)});
    let low = row.search_low;
    let high = row.search_high ?? Number(finalized);
    if (low > Number(finalized) || high > Number(finalized)) return 'searching' as const;
    if (row.search_high === null) {
      if (await countAt(high) <= row.sender_nonce) {
        this.journal.search(row.id, high, null);
        return null;
      }
      this.flag(row, LOCATING);
    }
    for (let step = 0; step < 6 && low < high; step++) {
      const mid = Math.floor((low + high) / 2);
      if (await countAt(mid) > row.sender_nonce) high = mid;
      else low = mid + 1;
      this.journal.search(row.id, low, high);
    }
    if (low < high) return 'searching' as const;
    const block = await chain.client.getBlock({blockNumber: BigInt(low), includeTransactions: false});
    if (block.number !== BigInt(low)) throw new Error('Cannot verify finalized sponsor block.');
    const start = row.search_block_hash === block.hash ? row.search_index : 0;
    const end = Math.min(start + 12, block.transactions.length);
    for (let offset = start; offset < end; offset += 3) {
      const hashes = block.transactions.slice(offset, Math.min(offset + 3, end));
      const transactions = await Promise.all(hashes.map(hash => chain.client.getTransaction({hash})));
      let index = offset;
      for (const tx of transactions) {
        if (tx.hash !== block.transactions[index++] || tx.blockHash !== block.hash || tx.blockNumber !== block.number || tx.transactionIndex !== index - 1) {
          throw new Error('Cannot verify finalized sponsor transaction.');
        }
        if (tx.from.toLowerCase() === row.sender.toLowerCase() && tx.nonce === row.sender_nonce) {
          return {hash:tx.hash, blockHash:block.hash, blockNumber:block.number};
        }
      }
      this.journal.scanned(row.id, block.hash, index);
    }
    if (end < block.transactions.length) return 'searching' as const;
    this.journal.search(row.id, 0, null);
    throw new Error('Cannot verify finalized sponsor nonce.');
  }

  private async inspectApproval(chain: Chain, row: ObservedApproval, finalized: bigint) {
    const intent:SafeIntent = 'transfer_json' in row ? {kind:'transfer', transfer:JSON.parse(row.transfer_json)} : (await verifyStoredAttempt(row,this.chainId)).intent;
    if (intent.kind !== 'transfer') throw new Error('Expected a signed Safe transfer.');
    const nonce = BigInt(intent.transfer.nonce);
    const nonceAt = (block: number) => chain.approvalNonceAt(row.wallet, BigInt(block));
    let low = row.approval_low, high = row.approval_high ?? Number(finalized);
    if (low > high || BigInt(high) > finalized) return;
    if (row.approval_high === null && await nonceAt(high) <= nonce) {
      this.journal.approvalSearch(row, high + 1, null);
      return;
    }
    for (let step = 0; step < 6 && low < high; step++) {
      const mid = Math.floor((low + high) / 2);
      if (await nonceAt(mid) > nonce) high = mid;
      else low = mid + 1;
      this.journal.approvalSearch(row, low, high);
    }
    if (low < high) return;
    if (low > 0 && await nonceAt(low - 1) > nonce) {
      this.journal.approvalSearch(row, 0, low - 1);
      return;
    }
    if (await nonceAt(low) <= nonce) throw new Error('Cannot verify finalized Safe nonce.');
    const execution = await chain.approvalExecution(intent.transfer, BigInt(low));
    this.journal.resolveApproval(row, execution.hash, execution.blockHash, low);
  }

  private async inspect(chain: Chain, row: SafeAttempt, finalized: bigint) {
    const findReceipt = async (hash: Hex) => {
      try {
        const receipt = await chain.client.getTransactionReceipt({hash});
        if (receipt.transactionHash !== hash) throw new Error('Invalid wallet sponsor receipt.');
        return receipt;
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
    };
    let receipt: TransactionReceipt | null = await findReceipt(row.tx_hash);
    let displaced = false;
    if (!receipt) {
      const occupant = await this.finalizedOccupant(chain, row, finalized);
      if (occupant === 'searching') return;
      if (occupant) {
        receipt = await findReceipt(occupant.hash);
        if (!receipt || receipt.blockHash !== occupant.blockHash || receipt.blockNumber !== occupant.blockNumber) {
          this.flag(row, LOCATING);
          return;
        }
        displaced = occupant.hash !== row.tx_hash;
      }
    }
    if (!receipt) {
      if (this.journal.latest(row.op)?.approval_consumed) { this.flag(row, SETTLE_SPONSOR); return; }
      const signed = parseTransaction(row.raw as `0x02${string}`);
      const head = await chain.client.getBlock({blockTag:'latest', includeTransactions:false});
      if (head.baseFeePerGas !== null && head.baseFeePerGas > signed.maxFeePerGas!) { this.flag(row, UNDERPRICED); return; }
      if (Date.now() - row.created_ms >= 10 * 60_000) this.flag(row, STALLED);
      else this.journal.setState(row.id, 'signed');
      if (row.state === 'included' || row.state === 'reverting' || row.broadcast_ms === null || Date.now() - row.broadcast_ms >= 60_000) {
        await verifyStoredAttempt(row,this.chainId);
        if (this.journal.latest(row.op)?.approval_consumed) { this.flag(row, SETTLE_SPONSOR); return; }
        await chain.broadcast(row.raw);
        this.journal.markBroadcast(row.id, Date.now());
      }
      return;
    }
    const canonical = await chain.client.getBlock({blockNumber: receipt.blockNumber, includeTransactions: false});
    if (canonical.hash !== receipt.blockHash) { this.journal.setState(row.id, 'signed'); return; }
    if (!displaced && row.block_hash === receipt.blockHash && (row.state === 'included' || row.state === 'reverting')) {
      if (receipt.blockNumber <= finalized) this.journal.setState(row.id, row.state === 'included' ? 'confirmed' : 'failed', receipt.blockHash, Number(receipt.blockNumber));
      return;
    }
    const {intent, plan} = await verifyStoredAttempt(row,this.chainId);
    if (plan.address !== row.wallet || plan.signer !== row.signer || getAddress(receipt.from) !== row.sender ||
        !displaced && (receipt.transactionHash !== row.tx_hash || receipt.to === null ||
          getAddress(receipt.to) !== (intent.kind === 'deploy' ? plan.to : row.wallet))) {
      throw new Error('Wallet sponsor receipt identity mismatch.');
    }
    const success = receipt.status === 'success' && (intent.kind === 'deploy'
      ? receipt.to !== null && getAddress(receipt.to) === plan.to && await chain.deployedAt(plan, receipt.blockNumber, chain.collection(intent.claimScope.split(':')[0]))
      : safeTransferReceiptMatches(receipt, intent.transfer));
    const after = await chain.client.getBlock({blockNumber: receipt.blockNumber, includeTransactions: false});
    if (after.hash !== receipt.blockHash) { this.journal.setState(row.id, 'signed'); return; }
    const final = receipt.blockNumber <= finalized;
    this.journal.setState(row.id, success ? (final ? 'confirmed' : 'included') : (final ? 'failed' : 'reverting'), receipt.blockHash,
      Number(receipt.blockNumber), displaced && !success ? DISPLACED : null, displaced ? receipt.transactionHash : null);
  }

  private async retryApprovals(now: number, watchSignal: AbortSignal) {
    for (const watch of this.journal.dueWatches(now)) {
      if (watchSignal.aborted) break;
      if (Date.now() >= watch.deadline_ms) { this.journal.removeWatch(watch.intent_id); continue; }
      this.journal.deferWatch(watch.intent_id, Math.min(watch.deadline_ms, Date.now() + WATCH_INTERVAL));
      try {
        const done = await raceWithSignal(retryPasskeyApproval(this.env.OPS_DB, watch.intent_id, watch.hash, watch.deadline_ms,
          input => this.admitTransfer(input, watchSignal),this.chainId), watchSignal);
        if (done) {
          if (this.journal.obsolete(watch.hash)) this.journal.deferWatch(watch.intent_id, watch.deadline_ms);
          else this.journal.removeWatch(watch.intent_id);
        }
      } catch (error) {
        if (!watchSignal.aborted && !(error instanceof EthereumApiError && error.code === 'resource-exhausted')) {
          console.error({event:'passkey_safe_approval_retry_deferred', chainId:this.chainId,intentId:watch.intent_id});
        }
      }
    }
  }

  private async inspectAttempts(open: ObservedApproval[], signal: AbortSignal, kind:'sponsor'|'approval') {
    const chain = this.chain(signal);
    const finalized = await chain.client.getBlock({blockTag: 'finalized', includeTransactions: false});
    for (const row of open.slice(0, 4)) {
      if (signal.aborted) break;
      try {
        if (kind === 'approval') {
          this.journal.checkedApproval(row,Date.now());
          await this.inspectApproval(chain,row,finalized.number);
        } else if ('raw' in row) {
          this.journal.checked(row.id,Date.now());
          await this.inspect(chain,row,finalized.number);
        }
      } catch { console.error({event:'passkey_safe_sponsor_observe_failed',chainId:this.chainId, attemptId:row.id, kind}); }
    }
  }

  async alarm() {
    const now = Date.now();
    const open = this.journal.live();
    const wake = this.journal.nextWatch();
    const approvalCheck = this.journal.nextApprovalCheck();
    const coordinated = this.journal.pendingSubmissions().length || this.journal.coordinatorSettlements().length;
    if (!open.length && wake === null && approvalCheck === null && !coordinated) return;
    const nextAt = Math.min(wake ?? Infinity, approvalCheck ?? Infinity, open.length || coordinated ? now + 15_000 : Infinity);
    await this.schedule(nextAt > now ? nextAt : now + 15_000);
    const approvals = this.journal.dueApprovals(now);
    const results = await Promise.allSettled([
      open.length ? this.inspectAttempts(open, AbortSignal.timeout(8_000),'sponsor') : undefined,
      approvals.length ? this.inspectAttempts(approvals, AbortSignal.timeout(8_000),'approval') : undefined,
      wake !== null && wake <= now ? this.retryApprovals(now, AbortSignal.timeout(15_000)) : undefined,
      coordinated ? this.serialize(()=>this.recoverCoordinated(true,AbortSignal.timeout(8_000))) : undefined,
      this.chainId === 1 ? this.settleCoordinated(AbortSignal.timeout(8_000)) : undefined,
    ]);
    const next = this.journal.nextWatch();
    if (next !== null) await this.schedule(Math.max(Date.now() + 1_000, next));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}
