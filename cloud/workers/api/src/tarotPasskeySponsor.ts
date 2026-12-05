import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, getAddress, keccak256, parseTransaction, recoverTransactionAddress, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { passkeyContracts, passkeyProfile, passkeySafeAbi, passkeySafeDeployment, passkeySafeTransfer, type PasskeySafeKey } from '../../../../shared/passkeySafe.js';
import { EthereumApiError } from './ethereumError.js';
import { ethereumRpc, rpcInteger, verifyEthereumBlockSnapshot } from './ethereumRuntime.js';
import { passkeySponsorPolicy } from './passkeySafeChain.js';
import { requireTarotCodeHash, requireUnclaimedTarotMint, tarotConfig, tarotSigner, tarotState, type TarotContext } from './tarotClaimSupport.js';
import type { SafeIntent } from './passkeySafeJournal.js';
import type { TarotClaimRelayerStore, TarotClaimSql } from './tarotClaimRelayerStore.js';
import { raceWithSignal } from './boundedRequest.js';

export type PasskeySponsorTransactionInput = {
  operationId: string; wallet: PasskeySafeKey; signer: Address; intent: SafeIntent;
  call: {to: Address; data: Hex}; gas: string; maxFeePerGas: string; maxPriorityFeePerGas: string; deadlineMs: number;
  approvalReview?: {acknowledgedApprovals?:string[];reviewDigest?:string;sequenceReviewDigest?:string};
};
export type PasskeySponsorTransaction = {
  operationId: string; rawTransaction: Hex; transactionHash: Hex; nonce: number; sender: Address;
  maximumFeeWei: string; searchFrom: number; finalized: boolean; winningHash: Hex | null;
};
type Stored = Record<string, string | number | null> & {
  operation_id: string; request_hash: string; sender: string; nonce: number; raw_transaction: string;
  transaction_hash: string; maximum_fee_wei: string; search_from: number; finalized: number; winning_hash: string | null;
};

export interface PasskeySponsorAuthorityChain {
  address(): Address;
  authorize(input: PasskeySponsorTransactionInput): Promise<void>;
  state(sender: Address): Promise<{latest: bigint; pending: bigint; balance: bigint; finalizedBlock: number}>;
  sign(input: PasskeySponsorTransactionInput, nonce: number): Promise<Hex>;
  observed(transaction: PasskeySponsorTransaction, signal?: AbortSignal): Promise<boolean>;
  finalized(transaction: PasskeySponsorTransaction, winner: Hex): Promise<boolean>;
}

function unavailable(message = 'The shared claim sponsor is temporarily unavailable.'): never {
  throw new EthereumApiError('unavailable', message);
}
function invalid(): never { throw new EthereumApiError('invalid-argument', 'Invalid passkey sponsor transaction.'); }
function decimal(value: string): bigint {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,76})$/.test(value)) return invalid();
  return BigInt(value);
}
function operation(value: string) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 256 || !/^[a-zA-Z0-9:_-]+$/.test(value)) invalid();
}
function presentation(row: Stored): PasskeySponsorTransaction {
  return {operationId:row.operation_id, rawTransaction:row.raw_transaction as Hex, transactionHash:row.transaction_hash as Hex,
    nonce:row.nonce, sender:getAddress(row.sender), maximumFeeWei:row.maximum_fee_wei, searchFrom:row.search_from,
    finalized:row.finalized === 1, winningHash:row.winning_hash as Hex | null};
}

function validateInput(input: PasskeySponsorTransactionInput) {
  operation(input.operationId);
  if (!Number.isSafeInteger(input.deadlineMs) || !/^0x(?:[0-9a-f]{2})+$/i.test(input.call?.data ?? '')) return invalid();
  const plan = passkeySafeDeployment(input.wallet, getAddress(input.signer), 1);
  const {intent} = input;
  if (intent.kind === 'deploy') {
    const contracts = passkeyContracts(1);
    if (intent.profile !== passkeyProfile(1) || intent.initializer !== plan.initializer || intent.saltNonce !== plan.saltNonce ||
      !/^0x[0-9a-f]{40}:[1-9][0-9]{0,2}$/.test(intent.claimScope) || !/^[0-9a-f]{64}$/.test(intent.codeHash) ||
      !intent.requestId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(intent.requestId) ||
      Object.entries(contracts).some(([key,value]) => intent.contracts[key as keyof typeof contracts] !== value) ||
      getAddress(input.call.to) !== plan.to || input.call.data !== plan.data) return invalid();
  } else if (intent.kind === 'transfer') {
    const transfer = intent.transfer;
    if (!transfer.intentId || getAddress(transfer.safeAddress) !== plan.address || getAddress(input.call.to) !== plan.address) return invalid();
    const calculated = passkeySafeTransfer(plan.address, transfer.collection, transfer.tokenId, transfer.recipient, transfer.nonce, transfer.intentId, 1);
    const call = decodeFunctionData({abi:passkeySafeAbi, data:input.call.data});
    if (calculated.transfer.hash !== transfer.hash || call.functionName !== 'execTransaction' ||
      input.call.data !== encodeFunctionData({abi:passkeySafeAbi,functionName:'execTransaction',args:[...calculated.args,call.args[9]]})) return invalid();
  } else return invalid();
  const gas = decimal(input.gas), fee = decimal(input.maxFeePerGas), tip = decimal(input.maxPriorityFeePerGas);
  if (gas <= 0n || gas > (intent.kind === 'deploy' ? 3_000_000n : 1_200_000n) || fee <= 0n || tip > fee) return invalid();
  const requestHash = keccak256(toHex(JSON.stringify([input.wallet.x.toLowerCase(),input.wallet.y.toLowerCase(),
    input.signer.toLowerCase(),input.call.to.toLowerCase(),input.call.data.toLowerCase(),input.gas,input.maxFeePerGas,
    input.maxPriorityFeePerGas,input.deadlineMs,intent.kind,intent.kind === 'deploy' ? [intent.profile,intent.claimScope,intent.codeHash,intent.requestId] : intent.transfer.hash])));
  return {requestHash, fee:gas * fee};
}

export class TarotPasskeySponsorAuthority {
  constructor(private readonly sql: TarotClaimSql, private readonly atomic: <T>(run:()=>T)=>T,
    private readonly claims: TarotClaimRelayerStore, private readonly chain: PasskeySponsorAuthorityChain,
    private readonly enabled: ()=>boolean, private readonly maximumFee: ()=>bigint, private readonly now: ()=>number = Date.now) {}

  get(operationId: string, deadlineMs?:number) {
    operation(operationId);
    if (deadlineMs!==undefined && (!Number.isSafeInteger(deadlineMs) || deadlineMs<0)) return invalid();
    const row = this.sql.exec<Stored>('SELECT * FROM passkey_sponsor_transactions WHERE operation_id=?',operationId).toArray()[0];
    if (!row && deadlineMs!==undefined && this.now()<deadlineMs) return unavailable('This passkey sponsorship request has not expired.');
    return row ? presentation(row) : null;
  }

  async refresh() {
    const active=this.sql.exec<Stored>('SELECT * FROM passkey_sponsor_transactions WHERE finalized=0 ORDER BY nonce LIMIT 32').toArray();
    if (!active.length) return;
    this.sql.exec('UPDATE passkey_sponsor_transactions SET broadcast_observed=0 WHERE finalized=0');
    const signal=AbortSignal.timeout(15_000);
    await Promise.all(active.map(async row=> {
      let observed=false;
      try { observed=await raceWithSignal(this.chain.observed(presentation(row),signal),signal); } catch {}
      this.sql.exec('UPDATE passkey_sponsor_transactions SET broadcast_observed=? WHERE operation_id=? AND finalized=0',
        Number(observed && !signal.aborted),row.operation_id);
    }));
  }

  async prepare(input: PasskeySponsorTransactionInput): Promise<PasskeySponsorTransaction> {
    const {requestHash,fee} = validateInput(input);
    const existing = this.sql.exec<Stored>('SELECT * FROM passkey_sponsor_transactions WHERE operation_id=?',input.operationId).toArray()[0];
    if (existing) {
      if (existing.request_hash !== requestHash) return invalid();
      return presentation(existing);
    }
    await this.refresh();
    const fresh = () => {
      if (!this.enabled()) return unavailable('Mainnet passkey sponsorship is disabled.');
      if (input.deadlineMs <= this.now() || input.deadlineMs > this.now()+300_000) return unavailable('This passkey sponsorship request expired.');
      if (fee > this.maximumFee() || fee > BigInt(Number.MAX_SAFE_INTEGER)) return unavailable('Wallet sponsorship fees exceed the configured limit.');
      if (this.claims.hasBlockingPasskeySponsor() || this.claims.unresolved().some(row => row.state === 'recovery-required' ||
        row.signed && row.receiptBlockHash === null && (!row.broadcastAccepted || row.signed.authorizationDeadline * 1000 <= this.now()))) return unavailable();
      if (input.intent.kind === 'deploy') {
        const [contractAddress,token] = input.intent.claimScope.split(':');
        const scope = {chainId:1 as const,contractAddress,tokenId:Number(token)};
        const held = this.claims.reservedPasskey(scope);
        const plan = passkeySafeDeployment(input.wallet,input.signer,1);
        if (!held || held.requestId !== input.intent.requestId || held.codeHash !== input.intent.codeHash ||
          held.recipient !== plan.address.toLowerCase() || this.claims.directAuthorizationDeadline(scope) !== null) {
          throw new EthereumApiError('failed-precondition','This NFC claim reservation has changed.');
        }
      }
    };
    fresh();
    const sender = this.chain.address();
    this.claims.pinAccount(1,sender.toLowerCase());
    const state = await this.chain.state(sender);
    const account = this.claims.account()!;
    const nonce = BigInt(account.nextNonce ?? state.latest);
    const validState = (snapshot: typeof state) => snapshot.latest >= 0n && snapshot.pending >= snapshot.latest && nonce-snapshot.latest<8n &&
      snapshot.latest <= nonce && snapshot.pending === nonce && snapshot.balance >= BigInt(this.claims.outstandingFeeWei()) + fee &&
      Number.isSafeInteger(snapshot.finalizedBlock) && snapshot.finalizedBlock >= 0;
    if (!validState(state) || nonce > BigInt(Number.MAX_SAFE_INTEGER)) return unavailable();
    await this.chain.authorize(input);
    fresh();
    const raw = await this.chain.sign(input,Number(nonce));
    if (!/^0x02[0-9a-f]+$/i.test(raw)) return invalid();
    const tx = parseTransaction(raw);
    if (tx.type !== 'eip1559' || tx.chainId !== 1 || tx.nonce !== Number(nonce) || (tx.value ?? 0n) !== 0n ||
      tx.to?.toLowerCase() !== input.call.to.toLowerCase() || tx.data?.toLowerCase() !== input.call.data.toLowerCase() || tx.gas !== decimal(input.gas) ||
      tx.maxFeePerGas !== decimal(input.maxFeePerGas) || tx.maxPriorityFeePerGas !== decimal(input.maxPriorityFeePerGas) ||
      getAddress(await recoverTransactionAddress({serializedTransaction:raw as `0x02${string}`})) !== getAddress(sender)) return invalid();
    if (!validState(await this.chain.state(sender))) return unavailable();
    await this.refresh();
    await this.chain.authorize(input);
    if (!validState(await this.chain.state(sender))) return unavailable();
    fresh();
    this.atomic(() => {
      const current = this.claims.account();
      if (!current || current.chainId !== 1 || current.address !== sender.toLowerCase() || current.nextNonce !== account.nextNonce) return unavailable();
      fresh();
      this.sql.exec(`INSERT INTO passkey_sponsor_transactions(operation_id,request_hash,sender,nonce,raw_transaction,
        transaction_hash,maximum_fee_wei,search_from,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?)`,
        input.operationId,requestHash,sender.toLowerCase(),Number(nonce),raw,keccak256(raw),fee.toString(),state.finalizedBlock,this.now());
      this.sql.exec('UPDATE relayer_account SET next_nonce=? WHERE singleton=1',(nonce+1n).toString());
    });
    return this.get(input.operationId)!;
  }

  async settle(operationId: string, transactionHash: Hex) {
    const row = this.get(operationId);
    if (!row || !/^0x[0-9a-f]{64}$/i.test(transactionHash)) return invalid();
    if (row.finalized) {
      if (row.winningHash?.toLowerCase() !== transactionHash.toLowerCase()) return invalid();
      return row;
    }
    if (!await this.chain.finalized(row,transactionHash)) return unavailable('The sponsor transaction is not finalized.');
    this.sql.exec('UPDATE passkey_sponsor_transactions SET finalized=1, winning_hash=? WHERE operation_id=? AND finalized=0',
      transactionHash.toLowerCase(),operationId);
    return this.get(operationId)!;
  }
}

export function createPasskeySponsorAuthorityChain(env: Env, providerFetch: typeof fetch = fetch): PasskeySponsorAuthorityChain {
  const context = (signal?:AbortSignal): TarotContext => ({env,config:{...tarotConfig(env,false),enabled:true},nowMs:Date.now(),
    signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000),fetch:providerFetch,providerLane:'background'});
  const account = () => {
    const secret = env.ETHEREUM_TAROT_MAINNET_RELAYER_SECRET?.trim().replace(/^0x/,'').toLowerCase();
    if (!secret || !/^[0-9a-f]{64}$/.test(secret) || [env.ETHEREUM_TAROT_MAINNET_SIGNER_SECRET,env.ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET]
      .some(value=>value?.trim().replace(/^0x/,'').toLowerCase() === secret)) return unavailable();
    return privateKeyToAccount(`0x${secret}`);
  };
  const object = (value:unknown):Record<string,unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return unavailable();
    return value as Record<string,unknown>;
  };
  const hash = (value:unknown):Hex => {
    if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/i.test(value)) return unavailable();
    return value.toLowerCase() as Hex;
  };
  const quantity = (value:unknown):bigint => {
    if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) return unavailable();
    return BigInt(value);
  };
  return {
    address:()=>account().address,
    async authorize(input) {
      const plan=passkeySafeDeployment(input.wallet,input.signer,1);
      const owner=await env.OPS_DB.prepare(`SELECT w.user_id FROM passkey_wallets w JOIN passkey_credentials c
        ON c.user_id=w.user_id AND c.credential_id=w.signing_credential_id WHERE w.network='eip155:1'
        AND w.address=? AND c.x=? AND c.y=? AND w.deployment_profile=?`).bind(
        plan.address.toLowerCase(),input.wallet.x.toLowerCase(),input.wallet.y.toLowerCase(),passkeyProfile(1)).first<{user_id:string}>();
      if (!owner) return invalid();
      const intent=input.intent;
      if (intent.kind==='deploy') {
        const [collection,token]=intent.claimScope.split(':');
        const read=context();
        if (read.config.contractAddress !== collection) return invalid();
        await requireTarotCodeHash(read,Number(token),intent.codeHash);
        const queued=await env.OPS_DB.prepare(`SELECT 1 FROM passkey_nfc_claims i WHERE i.network='eip155:1'
          AND i.wallet=? AND i.collection=? AND i.token_id=? AND i.request_id=? AND i.pending_code_hash=?`).bind(plan.address.toLowerCase(),collection,
          Number(token),intent.requestId,intent.codeHash).first();
        if (!queued) throw new EthereumApiError('failed-precondition','This NFC claim reservation has changed.');
        const state=await tarotState(read,Number(token));
        await requireUnclaimedTarotMint(read,Number(token),state.claimed,true);
        if (state.mintingPaused || tarotSigner(read)?.address!==state.signer) return unavailable();
      } else {
        const t=intent.transfer;
        const approved=await env.OPS_DB.prepare(`SELECT 1 FROM passkey_transfer_intents WHERE network='eip155:1'
          AND user_id=? AND intent_id=? AND safe_hash=? AND collection=? AND token_id=? AND recipient=? AND safe_nonce=?
          AND deadline_ms=? AND terminal_result IS NULL AND authorization IS NOT NULL`).bind(owner.user_id,t.intentId,t.hash,
          t.collection.toLowerCase(),t.tokenId,t.recipient.toLowerCase(),t.nonce,input.deadlineMs).first();
        if (!approved) throw new EthereumApiError('failed-precondition','This passkey transfer approval is no longer active.');
      }
      const read=context();
      const head=object(await ethereumRpc(read,'eth_getBlockByNumber',['latest',false]));
      const snapshot={blockNumber:rpcInteger(head.number),blockHash:hash(head.hash)};
      if (quantity(head.baseFeePerGas)+decimal(input.maxPriorityFeePerGas)>decimal(input.maxFeePerGas)) {
        return unavailable('The saved sponsor fees are not currently sufficient.');
      }
      if (intent.kind==='transfer') {
        const transfer=intent.transfer;
        const ref={blockHash:snapshot.blockHash,requireCanonical:true};
        const [nonceValue,ownerValue]=await Promise.all([
          ethereumRpc(read,'eth_call',[{to:plan.address,data:encodeFunctionData({abi:passkeySafeAbi,functionName:'nonce'})},ref]),
          ethereumRpc(read,'eth_call',[{to:transfer.collection,data:encodeFunctionData({abi:passkeySafeAbi,functionName:'ownerOf',args:[BigInt(transfer.tokenId)]})},ref]),
        ]);
        const nonce=decodeFunctionResult({abi:passkeySafeAbi,functionName:'nonce',data:nonceValue as Hex});
        const owner=decodeFunctionResult({abi:passkeySafeAbi,functionName:'ownerOf',data:ownerValue as Hex});
        if (nonce!==BigInt(transfer.nonce) || owner.toLowerCase()!==plan.address.toLowerCase()) {
          return unavailable('The saved wallet transfer is not currently executable.');
        }
      }
      await verifyEthereumBlockSnapshot(read,snapshot);
    },
    async state(sender) {
      const read = context();
      const [head,finalized] = await Promise.all(['latest','finalized'].map(tag=>ethereumRpc(read,'eth_getBlockByNumber',[tag,false]).then(object)));
      const snapshot={blockNumber:rpcInteger(head.number),blockHash:hash(head.hash)};
      const ref={blockHash:snapshot.blockHash,requireCanonical:true};
      const [latest,pending,balance] = await Promise.all([
        ethereumRpc(read,'eth_getTransactionCount',[sender,ref]),ethereumRpc(read,'eth_getTransactionCount',[sender,'pending']),
        ethereumRpc(read,'eth_getBalance',[sender,ref]),
      ]);
      const finalizedBlock=rpcInteger(finalized.number);
      if (finalizedBlock>snapshot.blockNumber) return unavailable();
      await verifyEthereumBlockSnapshot(read,snapshot);
      return {latest:quantity(latest),pending:quantity(pending),balance:quantity(balance),finalizedBlock};
    },
    async sign(input,nonce) {
      if (env.ETHEREUM_MAINNET_PASSKEYS_ENABLED !== 'true') return unavailable();
      const fee=decimal(input.gas)*decimal(input.maxFeePerGas);
      if (fee>passkeySponsorPolicy(env,1).maximumFee) return unavailable();
      return account().signTransaction({chainId:1,type:'eip1559',nonce,to:input.call.to,data:input.call.data,value:0n,
        gas:decimal(input.gas),maxFeePerGas:decimal(input.maxFeePerGas),maxPriorityFeePerGas:decimal(input.maxPriorityFeePerGas)});
    },
    async observed(transaction,signal) {
      const read=context(signal);
      const [value,headValue]=await Promise.all([
        ethereumRpc(read,'eth_getTransactionByHash',[transaction.transactionHash]),ethereumRpc(read,'eth_getBlockByNumber',['latest',false]),
      ]);
      if (!value) return false;
      const tx=object(value),signed=parseTransaction(transaction.rawTransaction);
      const head=object(headValue);
      if (hash(tx.hash)!==transaction.transactionHash || String(tx.from).toLowerCase()!==transaction.sender.toLowerCase() ||
        rpcInteger(tx.nonce)!==transaction.nonce || tx.chainId!==undefined && quantity(tx.chainId)!==1n ||
        String(tx.to).toLowerCase()!==signed.to?.toLowerCase() || String(tx.input).toLowerCase()!==signed.data?.toLowerCase() ||
        quantity(tx.value)!==0n || quantity(tx.gas)!==signed.gas || quantity(tx.maxFeePerGas)!==signed.maxFeePerGas ||
        quantity(tx.maxPriorityFeePerGas)!==signed.maxPriorityFeePerGas) return false;
      if (tx.blockHash === null && tx.blockNumber === null) return quantity(head.baseFeePerGas)<=signed.maxFeePerGas!;
      if (rpcInteger(tx.blockNumber)>rpcInteger(head.number)) return false;
      await verifyEthereumBlockSnapshot(read,{blockNumber:rpcInteger(tx.blockNumber),blockHash:hash(tx.blockHash)});
      return true;
    },
    async finalized(transaction,winner) {
      const read=context();
      const [receiptValue,txValue,headValue]=await Promise.all([
        ethereumRpc(read,'eth_getTransactionReceipt',[winner]),ethereumRpc(read,'eth_getTransactionByHash',[winner]),
        ethereumRpc(read,'eth_getBlockByNumber',['finalized',false]),
      ]);
      if (!receiptValue || !txValue || !headValue) return false;
      const receipt=object(receiptValue),tx=object(txValue),head=object(headValue);
      const included={blockNumber:rpcInteger(receipt.blockNumber),blockHash:hash(receipt.blockHash)};
      const finalized={blockNumber:rpcInteger(head.number),blockHash:hash(head.hash)};
      if (included.blockNumber>finalized.blockNumber) return false;
      if (!['0x0','0x1'].includes(String(receipt.status)) || hash(receipt.transactionHash)!==winner.toLowerCase() ||
        hash(tx.hash)!==winner.toLowerCase() || hash(tx.blockHash)!==included.blockHash || rpcInteger(tx.blockNumber)!==included.blockNumber ||
        rpcInteger(tx.nonce)!==transaction.nonce || String(tx.from).toLowerCase()!==transaction.sender.toLowerCase() ||
        String(receipt.from).toLowerCase()!==transaction.sender.toLowerCase() || tx.chainId!==undefined && quantity(tx.chainId)!==1n) return invalid();
      const nonce=await ethereumRpc(read,'eth_getTransactionCount',[transaction.sender,{blockHash:finalized.blockHash,requireCanonical:true}]);
      if (quantity(nonce)<=BigInt(transaction.nonce)) return false;
      await verifyEthereumBlockSnapshot(read,included);
      await verifyEthereumBlockSnapshot(read,finalized);
      return true;
    },
  };
}
