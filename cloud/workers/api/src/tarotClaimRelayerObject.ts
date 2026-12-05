import { DurableObject } from 'cloudflare:workers';
import { DMX_CLAIM_FENCE } from '../../../../shared/ethereum/dmxSepoliaClaimFence.js';
import { TAROT_AUTHORIZATION_TTL_SECONDS, type TarotBackendClaim } from '../../../../shared/ethereum/tarot.js';
import { createTarotClaimChain } from './tarotClaimChain.js';
import { EthereumApiError } from './ethereumError.js';
import { TarotClaimRelayer, tarotClaimRelayerName, validateTarotClaimScope,
  type DirectAuthorizationHold, type PasskeyClaimLookup, type IndexedMintStatus, type TarotClaimInput, type TarotClaimScope } from './tarotClaimRelayer.js';
import { TarotClaimRelayerStore } from './tarotClaimRelayerStore.js';
import { TarotClaimRejected, type TarotClaimRejection, type TarotClaimRejectionInput } from './tarotClaimRejection.js';
import { passkeyNetwork } from '../../../../shared/passkeySafe.js';
import { passkeySponsorPolicy } from './passkeySafeChain.js';
import { createPasskeySponsorAuthorityChain, TarotPasskeySponsorAuthority, type PasskeySponsorTransactionInput } from './tarotPasskeySponsor.js';

export class TarotClaimRelayerObject extends DurableObject<Env> {
  private readonly relayer: TarotClaimRelayer;
  private readonly store: TarotClaimRelayerStore;
  private readonly sponsor: TarotPasskeySponsorAuthority | null;
  private authorityTail: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sepolia = ctx.id.equals(env.TAROT_CLAIM_RELAYER.idFromName(tarotClaimRelayerName(DMX_CLAIM_FENCE.chainId)));
    this.store = new TarotClaimRelayerStore(ctx.storage.sql, action => ctx.storage.transactionSync(action), sepolia);
    const mainnet = !sepolia && ctx.id.equals(env.TAROT_CLAIM_RELAYER.idFromName(tarotClaimRelayerName(1)));
    this.sponsor = mainnet ? new TarotPasskeySponsorAuthority(ctx.storage.sql, action=>ctx.storage.transactionSync(action),
      this.store,createPasskeySponsorAuthorityChain(env),()=>env.ETHEREUM_MAINNET_PASSKEYS_ENABLED==='true',
      ()=>passkeySponsorPolicy(env,1).maximumFee) : null;
    const chain=createTarotClaimChain(env);
    if (this.sponsor) chain.refreshSharedSponsor=()=>this.sponsor!.refresh();
    this.relayer = new TarotClaimRelayer(this.store,chain,at => this.schedule(at));
    ctx.blockConcurrencyWhile(async () => {
      const next = this.store.nextMintCheck();
      if (next !== null) await this.schedule(Math.max(Date.now()+1_000,next));
      if (this.store.unresolved().length) await this.schedule(Date.now() + 15_000);
    });
  }

  async claim(input: TarotClaimInput): Promise<TarotBackendClaim | TarotClaimRejection> {
    this.requireScope(input);
    return this.withAuthority(async () => {
      await this.releaseAbandonedPasskey(input);
      try { return await this.relayer.claim(input); }
      catch (error) {
        if (error instanceof TarotClaimRejected) return { rejection: error.rejection };
        throw error;
      }
    });
  }

  preparePasskeySponsorTransaction(input: PasskeySponsorTransactionInput) {
    if (!this.sponsor) throw new EthereumApiError('invalid-argument','Shared sponsorship requires the mainnet relayer.');
    return this.withAuthority(()=>this.sponsor!.prepare(input));
  }

  getPasskeySponsorTransaction({operationId,deadlineMs}: {operationId:string;deadlineMs?:number}) {
    if (!this.sponsor) throw new EthereumApiError('invalid-argument','Shared sponsorship requires the mainnet relayer.');
    return this.withAuthority(async ()=>this.sponsor!.get(operationId,deadlineMs));
  }

  settlePasskeySponsorTransaction({operationId,transactionHash}: {operationId:string;transactionHash:`0x${string}`}) {
    if (!this.sponsor) throw new EthereumApiError('invalid-argument','Shared sponsorship requires the mainnet relayer.');
    return this.withAuthority(async ()=> {
      const result=await this.sponsor!.settle(operationId,transactionHash);
      if (this.store.unresolved().length) await this.schedule(Date.now()+1_000);
      return result;
    });
  }

  private withAuthority<T>(run:()=>Promise<T>): Promise<T> {
    if (!this.sponsor) return run();
    const next=this.authorityTail.then(run);
    this.authorityTail=next.then(()=>undefined,()=>undefined);
    return next;
  }

  async releaseDirectAuthorization(scope: TarotClaimScope, deadline: number): Promise<boolean> {
    this.requireScope(scope);
    await this.releaseAbandonedPasskey(scope);
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(deadline) || deadline <= now || deadline > now + TAROT_AUTHORIZATION_TTL_SECONDS) return false;
    return this.store.releaseDirectAuthorization(scope, deadline);
  }

  async reservePasskey(input: TarotClaimInput, finalizedTimestamp?: number): Promise<TarotBackendClaim | TarotClaimRejection | DirectAuthorizationHold | null> {
    this.requireScope(input);
    await this.releaseAbandonedPasskey(input);
    try { return this.relayer.reservePasskey(input, finalizedTimestamp); }
    catch (error) {
      if (error instanceof TarotClaimRejected) return {rejection:error.rejection};
      if (error instanceof EthereumApiError && error.code === 'invalid-argument') {
        return {rejection:{code:error.code, message:error.message, details:{requestNotDispatched:true}}};
      }
      throw error;
    }
  }

  async readPasskeyClaim(input: PasskeyClaimLookup) {
    this.requireScope(input);
    return this.store.readPasskeyClaim(input, record => this.relayer.present(record));
  }

  async setPasskeyRecoveryMessage(input: TarotClaimInput, message: string | null) {
    this.requireScope(input);
    this.store.setPasskeyRecoveryMessage(input, message);
  }

  async passkeyReservation(input: TarotClaimInput): Promise<boolean> {
    this.requireScope(input);
    const held = this.store.reservedPasskey(input);
    if (this.store.directAuthorizationDeadline(input) !== null || !held || held.requestId !== input.requestId || held.recipient !== input.recipient || held.codeHash !== input.codeHash) return false;
    return !!await this.queuedPasskey(held) && this.store.reservedPasskey(input)?.requestId === held.requestId;
  }

  private queuedPasskey(held: TarotClaimInput) {
    return this.env.OPS_DB.prepare(`SELECT 1 FROM passkey_nfc_claims WHERE network=?
      AND collection=? AND wallet=? AND token_id=? AND request_id=? AND pending_code_hash=?`)
      .bind(passkeyNetwork(held.chainId),held.contractAddress, held.recipient, held.tokenId, held.requestId, held.codeHash).first();
  }

  private async releaseAbandonedPasskey(input: TarotClaimScope) {
    const held = this.store.reservedPasskey(input);
    if (!held) return;
    const queued = await this.queuedPasskey(held);
    if (!queued && this.store.reservedPasskey(input)?.requestId === held.requestId) {
      this.store.reject({...held, passkeyWallet:held.recipient, failure:{
        code:'failed-precondition', message:'This NFC claim reservation is no longer active.',
      }}, Date.now());
    }
  }

  async reject(input: TarotClaimRejectionInput): Promise<TarotBackendClaim | TarotClaimRejection> {
    this.requireScope(input);
    const admitted = input.passkeyWallet && input.chainId === 11155111 ? this.store.status(input) : null;
    if (admitted?.state === 'submitting' && !admitted.signed && admitted.recipient === input.passkeyWallet &&
      admitted.codeHash === input.codeHash && await this.env.OPS_DB.prepare(
        'SELECT 1 FROM dmx_retired_sepolia_deployments WHERE chain_id=? AND contract_address=?').bind(input.chainId,input.contractAddress).first()) {
      const latest = this.store.get(admitted.id);
      if (latest.state === 'submitting' && !latest.signed) {
        this.store.settle(latest.id,'failed','This NFC collection was retired before the claim completed.',Date.now());
      }
    }
    const result = this.store.reject(input, Date.now());
    return 'rejection' in result ? result : this.relayer.status(result)!;
  }

  async status(scope: TarotClaimScope & { requestId?: string; indexedWallet?: string }): Promise<IndexedMintStatus | null> {
    this.requireScope(scope);
    const result = this.relayer.status(scope);
    if (result && (!scope.indexedWallet || scope.indexedWallet === result.recipient) && !(result.state === 'confirmed' && result.finalized)) {
      const attempt = this.store.status({...scope,requestId:result.requestId});
      if (attempt && !this.store.hasMintCheck(attempt.id) && (attempt.passkey || await this.env.OPS_DB.prepare(
        `SELECT 1 FROM passkey_nfc_claims WHERE network=? AND collection=? AND token_id=? AND wallet=? AND request_id=?`)
        .bind(passkeyNetwork(scope.chainId),scope.contractAddress,scope.tokenId,attempt.recipient,attempt.requestId).first())) {
        this.store.watchIndexedMint(attempt.id,Date.now());
        await this.schedule(Date.now()+1_000);
      }
    }
    if (this.store.unresolved().length) await this.schedule(Date.now() + 15_000);
    if (scope.requestId && scope.indexedWallet && result?.requestId === scope.requestId &&
      result.recipient === scope.indexedWallet) {
      const exact = this.store.status(scope);
      const indexed = exact && this.store.indexedMintStatus(exact.id, result);
      if (indexed?.indexedMintObserved) {
        const next = this.store.nextMintCheck();
        if (next !== null) await this.schedule(Math.max(Date.now()+1_000,next));
        return indexed;
      }
    }
    return result;
  }

  async alarm(): Promise<void> {
    try { await Promise.all([this.withAuthority(()=>this.relayer.tick()),this.relayer.observeMints()]); }
    finally {
      const next = this.store.nextMintCheck();
      if (next !== null) await this.schedule(Math.max(Date.now()+1_000,next));
    }
  }

  async outstandingFeeWei(): Promise<string> { return this.store.outstandingFeeWei(); }

  async saleFenceReadiness(scope: TarotClaimScope) {
    this.requireScope(scope);
    if (scope.chainId !== DMX_CLAIM_FENCE.chainId || scope.contractAddress !== DMX_CLAIM_FENCE.collection) {
      throw new EthereumApiError('unavailable', 'The Sepolia signing fence is unavailable.');
    }
    return this.relayer.saleFenceReadiness(scope, this.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED === 'true');
  }

  private async schedule(at: number | null): Promise<void> {
    if (at === null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  private requireScope(scope: TarotClaimScope): void {
    validateTarotClaimScope(scope);
    if (!this.ctx.id.equals(this.env.TAROT_CLAIM_RELAYER.idFromName(tarotClaimRelayerName(scope.chainId)))) {
      throw new EthereumApiError('invalid-argument', 'The claim network does not match its relayer.');
    }
  }
}
