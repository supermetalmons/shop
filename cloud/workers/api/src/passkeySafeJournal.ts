import type { Address, Hex } from 'viem';
import { passkeyProfile, type passkeyContracts, type PasskeyChainId, type PasskeySafeKey, type PasskeySafeTransfer, type PasskeyOutstandingApproval } from '../../../../shared/passkeySafe.js';
import { EthereumApiError } from './ethereumError.js';
import { PASSKEY_SPONSOR_WAITING } from './passkeySponsorRpc.js';
import { SAFE_DAY_BUDGET } from './passkeySafeChain.js';
import type { PasskeySponsorTransactionInput } from './tarotPasskeySponsor.js';

export type SafeIntent = {kind: 'deploy'; claimScope: string; codeHash: string; requestId?:string; profile: ReturnType<typeof passkeyProfile>;
  contracts: ReturnType<typeof passkeyContracts>; initializer: Hex; saltNonce: string} | {kind: 'transfer'; transfer: PasskeySafeTransfer};
export type SafeAttempt = {id: number; op: string; wallet: Address; signer: Address; key_json: string; intent_json: string;
  sender: Address; sender_nonce: number; fee: number; raw: Hex; tx_hash: Hex; created_ms: number; broadcast_ms: number | null;
  checked_ms: number; recovery: string | null; winning_hash: Hex | null; search_low: number; search_high: number | null; search_block_hash: Hex | null; search_index: number;
  approval_low: number; approval_high: number | null; approval_consumed: number; approval_checked_ms:number;
  approval_tx_hash:Hex|null; approval_block_hash:Hex|null; approval_block_number:number|null;
  coordinator_operation_id:string|null; coordinator_settled:number;
  block_hash: Hex | null; block_number: number | null; state: 'signed' | 'included' | 'reverting' | 'confirmed' | 'failed'};
export type ApprovalWatch = { intent_id: string; hash: Hex; deadline_ms: number; next_ms: number; obsolete: number; budget_retry_ms: number };
export type HistoricalApproval = Pick<SafeAttempt,'id'|'wallet'|'key_json'|'approval_low'|'approval_high'|'approval_consumed'|'approval_checked_ms'|'approval_tx_hash'> &
  {hash:Hex; transfer_json:string};
export type ObservedApproval = HistoricalApproval | SafeAttempt;
export type FailedTransfer = Pick<SafeAttempt,'id'|'sender'|'sender_nonce'|'tx_hash'|'winning_hash'|'block_hash'|'block_number'|'approval_consumed'>;
const VERIFIED_DISPLACEMENT = 'The finalized sponsor replacement succeeded without transferring the NFT.';
export type NewSafeAttempt = {op: string; wallet: Address; signer: Address; key: PasskeySafeKey; intent: SafeIntent;
  sender: Address; nonce: number; fee: bigint; raw: Hex; hash: Hex; now: number; searchFrom?: number; coordinatorOperationId?:string};
export type CoordinatedSafeSubmission = {operation_id:string; op:string; wallet:Address; input_json:string; created_ms:number; deadline_ms:number; retry_order:number};

export const transferOp = (safe: string, digest: string) => `transfer:${safe.toLowerCase()}:${digest.toLowerCase()}`;

export class PasskeySafeJournal {
  constructor(private readonly sql: SqlStorage, chainId: PasskeyChainId = 11155111, private readonly dayBudget: () => bigint = () => SAFE_DAY_BUDGET) {
    sql.exec('CREATE TABLE IF NOT EXISTS safe_chain_profile (singleton INTEGER PRIMARY KEY CHECK(singleton=1), chain_id INTEGER NOT NULL, profile TEXT NOT NULL)');
    const profile = sql.exec<{chain_id:number;profile:string}>('SELECT chain_id,profile FROM safe_chain_profile WHERE singleton=1').toArray()[0];
    if (profile && (profile.chain_id !== chainId || profile.profile !== passkeyProfile(chainId))) throw new Error('Wallet sponsor journal belongs to another chain profile.');
    if (!profile) {
      if (chainId !== 11155111 && sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='safe_attempts'").toArray().length) {
        throw new Error('An existing wallet sponsor journal cannot be assigned to mainnet.');
      }
      sql.exec('INSERT INTO safe_chain_profile(singleton,chain_id,profile) VALUES(1,?,?)',chainId,passkeyProfile(chainId));
    }
    sql.exec(`CREATE TABLE IF NOT EXISTS safe_pending_submissions (
      operation_id TEXT PRIMARY KEY, op TEXT NOT NULL UNIQUE, wallet TEXT NOT NULL, input_json TEXT NOT NULL,
      created_ms INTEGER NOT NULL, deadline_ms INTEGER NOT NULL, retry_order INTEGER NOT NULL DEFAULT 0)`);
    if (!sql.exec("SELECT 1 FROM pragma_table_info('safe_pending_submissions') WHERE name='retry_order'").toArray().length) {
      sql.exec('ALTER TABLE safe_pending_submissions ADD COLUMN retry_order INTEGER NOT NULL DEFAULT 0');
    }
    sql.exec('CREATE INDEX IF NOT EXISTS safe_pending_submission_order ON safe_pending_submissions(retry_order,created_ms,operation_id)');
    sql.exec(`CREATE TABLE IF NOT EXISTS safe_approval_watches (
      intent_id TEXT PRIMARY KEY, hash TEXT NOT NULL, deadline_ms INTEGER NOT NULL, next_ms INTEGER NOT NULL,
      obsolete INTEGER NOT NULL DEFAULT 0, budget_retry_ms INTEGER NOT NULL DEFAULT 0)`);
    if (!sql.exec("SELECT 1 FROM pragma_table_info('safe_approval_watches') WHERE name='budget_retry_ms'").toArray().length) {
      sql.exec('ALTER TABLE safe_approval_watches ADD COLUMN budget_retry_ms INTEGER NOT NULL DEFAULT 0');
    }
    if (!sql.exec("SELECT 1 FROM pragma_table_info('safe_approval_watches') WHERE name='rejection'").toArray().length) {
      sql.exec('ALTER TABLE safe_approval_watches ADD COLUMN rejection TEXT');
    }
    sql.exec('CREATE INDEX IF NOT EXISTS safe_approval_wake ON safe_approval_watches(next_ms)');
    sql.exec('CREATE INDEX IF NOT EXISTS safe_obsolete_approval ON safe_approval_watches(hash) WHERE obsolete = 1');
    sql.exec(`CREATE TABLE IF NOT EXISTS safe_attempts (
      id INTEGER PRIMARY KEY, op TEXT NOT NULL, wallet TEXT NOT NULL, signer TEXT NOT NULL, key_json TEXT NOT NULL,
      intent_json TEXT NOT NULL, claim_scope TEXT, sender TEXT NOT NULL, sender_nonce INTEGER NOT NULL, fee INTEGER NOT NULL,
      raw TEXT NOT NULL, tx_hash TEXT NOT NULL UNIQUE, created_ms INTEGER NOT NULL, broadcast_ms INTEGER,
      block_hash TEXT, block_number INTEGER, state TEXT NOT NULL CHECK(state IN ('signed','included','reverting','confirmed','failed')), UNIQUE(sender,sender_nonce))`);
    const columns = new Set(sql.exec('PRAGMA table_info(safe_attempts)').toArray().map(column => column.name));
    for (const [name, type] of Object.entries({checked_ms: 'INTEGER NOT NULL DEFAULT 0', recovery: 'TEXT',
      winning_hash: 'TEXT', search_low: 'INTEGER NOT NULL DEFAULT 0', search_high: 'INTEGER', search_block_hash: 'TEXT', search_index: 'INTEGER NOT NULL DEFAULT 0',
      approval_low:'INTEGER NOT NULL DEFAULT 0', approval_high:'INTEGER', approval_consumed:'INTEGER NOT NULL DEFAULT 0',
      approval_checked_ms:'INTEGER NOT NULL DEFAULT 0', approval_tx_hash:'TEXT', approval_block_hash:'TEXT', approval_block_number:'INTEGER',
      coordinator_operation_id:'TEXT',coordinator_settled:'INTEGER NOT NULL DEFAULT 0'})) {
      if (!columns.has(name)) sql.exec(`ALTER TABLE safe_attempts ADD COLUMN ${name} ${type}`);
    }
    sql.exec("CREATE INDEX IF NOT EXISTS safe_observation ON safe_attempts(checked_ms,id) WHERE state IN ('signed','included','reverting')");
    if (!columns.has('approval_checked_ms')) sql.exec('DROP INDEX IF EXISTS safe_outstanding_approval');
    sql.exec("CREATE INDEX IF NOT EXISTS safe_approval_observation ON safe_attempts(approval_checked_ms,id) WHERE state!='confirmed' AND op GLOB 'transfer:*' AND approval_consumed=0");
    sql.exec(`CREATE TABLE IF NOT EXISTS safe_historical_approvals (
      id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, wallet TEXT NOT NULL, key_json TEXT NOT NULL, transfer_json TEXT NOT NULL,
      approval_low INTEGER NOT NULL DEFAULT 0, approval_high INTEGER, approval_consumed INTEGER NOT NULL DEFAULT 0,
      approval_checked_ms INTEGER NOT NULL DEFAULT 0, approval_tx_hash TEXT, approval_block_hash TEXT, approval_block_number INTEGER)`);
    sql.exec('CREATE INDEX IF NOT EXISTS safe_historical_wake ON safe_historical_approvals(approval_checked_ms,id) WHERE approval_consumed=0');
    sql.exec("CREATE INDEX IF NOT EXISTS safe_historical_nonce ON safe_historical_approvals(wallet,json_extract(transfer_json,'$.nonce')) WHERE approval_consumed=0");
    sql.exec('CREATE INDEX IF NOT EXISTS safe_op_history ON safe_attempts(op,id DESC)');
    sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS safe_live_claim ON safe_attempts(claim_scope) WHERE claim_scope IS NOT NULL AND state != 'failed'");
    sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS safe_live_op ON safe_attempts(op) WHERE state != 'failed'");
    sql.exec('CREATE INDEX IF NOT EXISTS safe_key ON safe_attempts(key_json,id DESC)');
    sql.exec('CREATE INDEX IF NOT EXISTS safe_window ON safe_attempts(created_ms)');
    sql.exec('CREATE INDEX IF NOT EXISTS safe_coordinator_pending ON safe_attempts(checked_ms,id) WHERE coordinator_operation_id IS NOT NULL AND coordinator_settled=0');
    sql.exec(`CREATE INDEX IF NOT EXISTS safe_failed_transfers ON safe_attempts(wallet,
      json_extract(intent_json,'$.transfer.collection'),json_extract(intent_json,'$.transfer.tokenId'),
      json_extract(intent_json,'$.transfer.recipient'),json_extract(intent_json,'$.transfer.nonce')) WHERE state = 'failed'`);
  }

  pendingSubmissions() {
    return this.sql.exec<CoordinatedSafeSubmission>('SELECT * FROM safe_pending_submissions ORDER BY retry_order,created_ms,operation_id LIMIT 32').toArray();
  }
  pendingSubmission(op: string) {
    return this.sql.exec<CoordinatedSafeSubmission>('SELECT * FROM safe_pending_submissions WHERE op=?',op).toArray()[0];
  }
  pendingWallet(wallet: Address) {
    return this.sql.exec<CoordinatedSafeSubmission>('SELECT * FROM safe_pending_submissions WHERE wallet=? ORDER BY created_ms LIMIT 1',wallet).toArray()[0];
  }
  putPendingSubmission(op:string, wallet:Address, input:PasskeySponsorTransactionInput, now:number) {
    this.sql.exec(`INSERT INTO safe_pending_submissions(operation_id,op,wallet,input_json,created_ms,deadline_ms,retry_order)
      VALUES(?,?,?,?,?,?,(SELECT coalesce(max(retry_order),0)+1 FROM safe_pending_submissions)) ON CONFLICT(op) DO NOTHING`,
      input.operationId,op,wallet,JSON.stringify(input),now,input.deadlineMs);
    return this.pendingSubmission(op)!;
  }
  checkedPendingSubmission(operationId:string) {
    this.sql.exec(`UPDATE safe_pending_submissions SET retry_order=(SELECT coalesce(max(retry_order),0)+1 FROM safe_pending_submissions)
      WHERE operation_id=?`,operationId);
  }
  removePendingSubmission(operationId:string) { this.sql.exec('DELETE FROM safe_pending_submissions WHERE operation_id=?',operationId); }
  coordinatorSettlements() {
    return this.sql.exec<SafeAttempt>(`SELECT * FROM safe_attempts WHERE coordinator_operation_id IS NOT NULL AND coordinator_settled=0
      AND state IN ('confirmed','failed') ORDER BY checked_ms,id LIMIT 4`).toArray();
  }
  acknowledgeCoordinator(operationId:string, hash:Hex) {
    this.sql.exec('UPDATE safe_attempts SET coordinator_settled=1 WHERE coordinator_operation_id=? AND tx_hash=?',operationId,hash);
  }

  watchApproval(id: string, hash: Hex, deadlineMs: number, at: number) {
    this.sql.exec('INSERT INTO safe_approval_watches(intent_id,hash,deadline_ms,next_ms) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
      id, hash, deadlineMs, at);
    const watch = this.sql.exec<ApprovalWatch>('SELECT * FROM safe_approval_watches WHERE intent_id = ?', id).one();
    if (watch.hash !== hash || watch.deadline_ms !== deadlineMs) throw new Error('Conflicting wallet approval.');
    return watch;
  }
  budgetHold(id: string) {
    return this.sql.exec<{hash:Hex; budget_retry_ms: number}>('SELECT hash,budget_retry_ms FROM safe_approval_watches WHERE intent_id=?', id).toArray()[0];
  }
  deferBudget(id: string, hash: Hex, deadlineMs: number, until: number) {
    this.watchApproval(id, hash, deadlineMs, until);
    this.sql.exec('UPDATE safe_approval_watches SET budget_retry_ms=?, next_ms=? WHERE intent_id=?', until, until, id);
  }

  nextWatch() {
    return this.sql.exec<{next: number | null}>('SELECT min(next_ms) AS next FROM safe_approval_watches').one().next;
  }
  dueWatches(now: number) {
    return this.sql.exec<ApprovalWatch>('SELECT * FROM safe_approval_watches WHERE next_ms <= ? ORDER BY next_ms,intent_id LIMIT 4', now).toArray();
  }
  deferWatch(id: string, at: number) { this.sql.exec('UPDATE safe_approval_watches SET next_ms = max(?,budget_retry_ms) WHERE intent_id = ?', at, id); }
  removeWatch(id: string) { this.sql.exec('DELETE FROM safe_approval_watches WHERE intent_id = ?', id); }
  rejectWatch(id: string, hash: Hex, deadlineMs: number, reason: string) {
    this.watchApproval(id, hash, deadlineMs, Date.now());
    this.sql.exec('UPDATE safe_approval_watches SET obsolete=1, rejection=? WHERE intent_id=?', reason, id);
  }
  rejection(hash: Hex) {
    return this.sql.exec<{rejection:string|null}>('SELECT rejection FROM safe_approval_watches WHERE hash=? AND obsolete=1 LIMIT 1', hash).toArray()[0];
  }
  obsolete(hash: Hex) {
    return this.sql.exec('SELECT 1 FROM safe_approval_watches WHERE hash = ? AND obsolete = 1 LIMIT 1', hash).toArray().length > 0;
  }

  knownSigner(key: PasskeySafeKey) {
    const signed = this.sql.exec<{signer: Address}>('SELECT signer FROM safe_attempts WHERE key_json = ? ORDER BY id DESC LIMIT 1',
      JSON.stringify({x:key.x.toLowerCase(), y:key.y.toLowerCase()})).toArray()[0]?.signer;
    if (signed) return signed;
    return this.sql.exec<{signer:Address}>(`SELECT json_extract(input_json,'$.signer') AS signer FROM safe_pending_submissions
      WHERE lower(json_extract(input_json,'$.wallet.x'))=? AND lower(json_extract(input_json,'$.wallet.y'))=? ORDER BY created_ms DESC LIMIT 1`,
      key.x.toLowerCase(),key.y.toLowerCase()).toArray()[0]?.signer;
  }

  historical(key:PasskeySafeKey, hash:Hex) {
    return this.sql.exec<HistoricalApproval>('SELECT * FROM safe_historical_approvals WHERE hash=? AND key_json=?', hash,
      JSON.stringify({x:key.x.toLowerCase(),y:key.y.toLowerCase()})).toArray()[0];
  }
  recordHistorical(key:PasskeySafeKey, transfer:PasskeySafeTransfer) {
    return this.sql.exec(`INSERT INTO safe_historical_approvals (hash,wallet,key_json,transfer_json)
      SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM safe_attempts WHERE op=?)
      ON CONFLICT(hash) DO NOTHING RETURNING id`, transfer.hash,transfer.safeAddress,
      JSON.stringify({x:key.x.toLowerCase(),y:key.y.toLowerCase()}),JSON.stringify(transfer),transferOp(transfer.safeAddress,transfer.hash)).toArray().length > 0;
  }

  transferReview(transfer: PasskeySafeTransfer) {
    const rows = this.sql.exec<PasskeyOutstandingApproval & {pending: number}>(`SELECT json_extract(intent_json,'$.transfer.hash') AS hash,
      json_extract(intent_json,'$.transfer.collection') AS collection, json_extract(intent_json,'$.transfer.tokenId') AS tokenId,
      json_extract(intent_json,'$.transfer.recipient') AS recipient, json_extract(intent_json,'$.transfer.nonce') AS nonce,
      state!='failed' AS pending FROM safe_attempts WHERE wallet=? AND state!='confirmed' AND op GLOB 'transfer:*' AND approval_consumed=0
      UNION SELECT hash,json_extract(transfer_json,'$.collection'),json_extract(transfer_json,'$.tokenId'),json_extract(transfer_json,'$.recipient'),
      json_extract(transfer_json,'$.nonce'),0 FROM safe_historical_approvals WHERE wallet=? AND approval_consumed=0 AND hash!=? ORDER BY hash`,
      transfer.safeAddress, transfer.safeAddress, transfer.hash).toArray();
    const waiting = rows.some(row => BigInt(row.nonce) < BigInt(transfer.nonce) || row.nonce === transfer.nonce && row.pending === 1);
    return {waiting, approvals: rows.map(({hash, collection, tokenId, recipient, nonce}) => ({hash, collection, tokenId, recipient, nonce}))};
  }

  blockingFailure(transfer: PasskeySafeTransfer, allowDisplacement = true) {
    return this.sql.exec<FailedTransfer>(`SELECT id,sender,sender_nonce,tx_hash,winning_hash,block_hash,block_number,approval_consumed
      FROM safe_attempts WHERE state = 'failed' AND wallet = ?
      AND json_extract(intent_json,'$.transfer.collection') = ? AND json_extract(intent_json,'$.transfer.tokenId') = ?
      AND json_extract(intent_json,'$.transfer.recipient') = ? AND json_extract(intent_json,'$.transfer.nonce') = ?
      AND (?=0 OR winning_hash IS NULL OR winning_hash=tx_hash OR block_hash IS NULL OR block_number IS NULL
        OR approval_consumed!=0 OR recovery IS NOT ?) ORDER BY id LIMIT 1`,
      transfer.safeAddress, transfer.collection, transfer.tokenId, transfer.recipient, transfer.nonce, Number(allowDisplacement && !!transfer.intentId), VERIFIED_DISPLACEMENT).toArray()[0];
  }
  verifiedDisplacement(row: FailedTransfer) {
    this.sql.exec(`UPDATE safe_attempts SET recovery=? WHERE id=? AND tx_hash=? AND winning_hash=? AND block_hash=?
      AND block_number=? AND state='failed' AND winning_hash!=tx_hash AND approval_consumed=0`,VERIFIED_DISPLACEMENT,row.id,row.tx_hash,row.winning_hash,row.block_hash,row.block_number);
  }
  requireUnfailed(transfer: PasskeySafeTransfer) {
    if (this.blockingFailure(transfer)) throw new EthereumApiError('failed-precondition', 'This transfer failed onchain. Choose another recipient, or retry after a different transaction from this wallet succeeds.');
  }
  latest(op: string) { return this.sql.exec<SafeAttempt>('SELECT * FROM safe_attempts WHERE op = ? ORDER BY id DESC LIMIT 1', op).toArray()[0]; }
  live() { return this.sql.exec<SafeAttempt>("SELECT * FROM safe_attempts WHERE state IN ('signed','included','reverting') ORDER BY checked_ms, id").toArray(); }
  haveLive() { return this.sql.exec("SELECT 1 FROM safe_attempts WHERE state IN ('signed','included','reverting') LIMIT 1").toArray().length > 0; }
  nextApprovalCheck() {
    const oldest = this.sql.exec<{oldest:number|null}>(`SELECT min(oldest) AS oldest FROM (
      SELECT min(approval_checked_ms) AS oldest FROM safe_attempts WHERE state!='confirmed' AND op GLOB 'transfer:*' AND approval_consumed=0
      UNION ALL SELECT min(approval_checked_ms) FROM safe_historical_approvals WHERE approval_consumed=0)`).one().oldest;
    return oldest === null ? null : oldest + 60_000;
  }
  dueApprovals(now: number) {
    const signed = this.sql.exec<SafeAttempt>(`SELECT * FROM safe_attempts WHERE state!='confirmed' AND op GLOB 'transfer:*' AND approval_consumed=0
      AND approval_checked_ms<=? ORDER BY approval_checked_ms,id LIMIT 4`, now-60_000).toArray();
    const historical = this.sql.exec<HistoricalApproval>(`SELECT * FROM safe_historical_approvals WHERE approval_consumed=0
      AND approval_checked_ms<=? ORDER BY approval_checked_ms,id LIMIT 4`,now-60_000).toArray();
    return [...signed,...historical].sort((a,b)=>a.approval_checked_ms-b.approval_checked_ms||a.id-b.id).slice(0,4);
  }
  private updateObservedApproval(row: ObservedApproval, assignment: string, ...values: (string | number | null)[]) {
    if ('transfer_json' in row) {
      this.sql.exec(`UPDATE safe_historical_approvals SET ${assignment} WHERE id=? AND hash=? AND approval_consumed=0`, ...values, row.id, row.hash);
    } else {
      this.sql.exec(`UPDATE safe_attempts SET ${assignment} WHERE id=? AND tx_hash=? AND approval_consumed=0`, ...values, row.id, row.tx_hash);
    }
  }
  checkedApproval(row:ObservedApproval, now:number) {
    this.updateObservedApproval(row, 'approval_checked_ms=?', now);
  }
  approvalSearch(row:ObservedApproval, low: number, high: number | null) {
    this.updateObservedApproval(row, 'approval_low=?, approval_high=?', low, high);
  }
  resolveApproval(row: ObservedApproval, executionHash: Hex | null, blockHash: Hex, blockNumber: number) {
    this.updateObservedApproval(row, 'approval_consumed=1, approval_tx_hash=?, approval_block_hash=?, approval_block_number=?',
      executionHash, blockHash, blockNumber);
  }
  setState(id: number, state: SafeAttempt['state'], blockHash: Hex | null = null, blockNumber: number | null = null,
    recovery: string | null = null, winningHash: Hex | null = null) {
    this.sql.exec('UPDATE safe_attempts SET state=?, block_hash=?, block_number=?, recovery=?, winning_hash=? WHERE id=?',
      state, blockHash, blockNumber, recovery, winningHash, id);
  }
  checked(id: number, now: number) { this.sql.exec('UPDATE safe_attempts SET checked_ms=? WHERE id=?', now, id); }
  search(id: number, low: number, high: number | null) {
    this.sql.exec('UPDATE safe_attempts SET search_low=?, search_high=?, search_block_hash=NULL, search_index=0 WHERE id=?', low, high, id);
  }
  scanned(id: number, blockHash: Hex, nextIndex: number) {
    this.sql.exec('UPDATE safe_attempts SET search_block_hash=?, search_index=? WHERE id=?', blockHash, nextIndex, id);
  }
  markBroadcast(id: number, now: number) { this.sql.exec('UPDATE safe_attempts SET broadcast_ms = ? WHERE id = ?', now, id); }

  requireBudget(op: string, wallet: Address, now: number, fee = 1n) {
    const day = 86_400_000;
    type Totals = {fees: string; oldest: number|null; walletCount: number; oldestWallet: number|null; attempts: number; oldestAttempt: number|null};
    const totals = this.sql.exec<Totals>(`SELECT CAST(coalesce(sum(fee),0) AS TEXT) fees, min(created_ms) oldest,
      count(CASE WHEN wallet=? THEN 1 END) walletCount, min(CASE WHEN wallet=? THEN created_ms END) oldestWallet,
      count(CASE WHEN op=? THEN 1 END) attempts, min(CASE WHEN op=? THEN created_ms END) oldestAttempt
      FROM safe_attempts WHERE created_ms >= ?`, wallet, wallet, op, op, now - day).one();
    let retryAt = 0;
    const spent = BigInt(totals.fees);
    const dayBudget = this.dayBudget();
    if (spent + fee > dayBudget) {
      const firstRelease = (totals.oldest ?? now) + day + 1;
      retryAt = spent >= dayBudget ? firstRelease : Math.min(firstRelease, now + 60_000);
    }
    if (totals.walletCount >= 12) retryAt = Math.max(retryAt, (totals.oldestWallet ?? now) + day + 1);
    if (totals.attempts >= 3) retryAt = Math.max(retryAt, (totals.oldestAttempt ?? now) + day + 1);
    if (retryAt) throw new EthereumApiError('resource-exhausted', 'The wallet sponsorship budget is temporarily unavailable.',
      {retryAfterMs: Math.max(1, retryAt - now)});
  }

  requireAdmission(op: string, wallet: Address, intent: SafeIntent, fee:bigint, now:number) {
    if (intent.kind === 'deploy' && this.sql.exec("SELECT 1 FROM safe_attempts WHERE claim_scope = ? AND state != 'failed' LIMIT 1", intent.claimScope).toArray().length) {
      throw new EthereumApiError('failed-precondition', 'This NFC claim already sponsored a wallet.');
    }
    if (intent.kind === 'transfer' && this.sql.exec(`SELECT 1 FROM safe_attempts WHERE wallet = ? AND
      ((state = 'signed' AND json_extract(intent_json,'$.kind') = 'deploy') OR
       (state IN ('signed','included','reverting') AND json_extract(intent_json,'$.transfer.nonce') = ?)) LIMIT 1`,
      wallet, intent.transfer.nonce).toArray().length) {
      throw new EthereumApiError('failed-precondition', 'A transaction from this wallet is already pending.');
    }
    const pending = this.pendingWallet(wallet);
    if (pending && pending.op !== op) throw new EthereumApiError('unavailable', PASSKEY_SPONSOR_WAITING);
    this.requireBudget(op, wallet, now, fee);
    if (this.live().length >= 32) throw new EthereumApiError('unavailable', PASSKEY_SPONSOR_WAITING);
  }

  admit(op: string, wallet: Address, intent: SafeIntent, quote: {sender: Address; latest: number; pending: number; fee: bigint; balance: bigint}, now: number) {
    this.requireAdmission(op,wallet,intent,quote.fee,now);
    const prior = this.sql.exec<{last: number | null}>('SELECT max(sender_nonce) AS last FROM safe_attempts WHERE sender = ?', quote.sender).one();
    const nonce = (prior.last ?? -1) + 1;
    const open = this.live();
    if (quote.latest > nonce || quote.pending > nonce || quote.pending < quote.latest ||
      open.some(row => row.sender !== quote.sender || row.state === 'signed' && row.recovery) || nonce - quote.latest >= 8 || open.length >= 32) {
      throw new EthereumApiError('unavailable', PASSKEY_SPONSOR_WAITING);
    }
    const outstanding = open.filter(row => row.sender_nonce >= quote.latest).reduce((sum, row) => sum + BigInt(row.fee), 0n);
    if (outstanding + quote.fee > quote.balance) {
      throw new EthereumApiError('resource-exhausted', 'The wallet sponsorship budget is temporarily unavailable.');
    }
    return nonce;
  }

  add(row: NewSafeAttempt) {
    this.sql.exec(`INSERT INTO safe_attempts(op,wallet,signer,key_json,intent_json,claim_scope,sender,sender_nonce,fee,raw,tx_hash,created_ms,search_low,approval_low,approval_checked_ms,coordinator_operation_id,state)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'signed')`, row.op, row.wallet, row.signer, JSON.stringify({x:row.key.x.toLowerCase(), y:row.key.y.toLowerCase()}), JSON.stringify(row.intent),
      row.intent.kind === 'deploy' ? row.intent.claimScope : null, row.sender, row.nonce, Number(row.fee), row.raw, row.hash, row.now, row.searchFrom ?? 0, row.searchFrom ?? 0, row.now,row.coordinatorOperationId ?? null);
    if (row.intent.kind === 'transfer') {
      const prior = this.historical(row.key,row.intent.transfer.hash);
      if (prior) {
        this.sql.exec(`UPDATE safe_attempts SET approval_low=h.approval_low,approval_high=h.approval_high,
          approval_checked_ms=h.approval_checked_ms,approval_consumed=h.approval_consumed,approval_tx_hash=h.approval_tx_hash,
          approval_block_hash=h.approval_block_hash,approval_block_number=h.approval_block_number
          FROM safe_historical_approvals h WHERE safe_attempts.tx_hash=? AND h.id=? AND h.hash=?`,row.hash,prior.id,prior.hash);
        this.sql.exec('DELETE FROM safe_historical_approvals WHERE id=? AND hash=?',prior.id,prior.hash);
      }
      this.sql.exec('UPDATE safe_approval_watches SET budget_retry_ms=0 WHERE hash=? AND budget_retry_ms>0', row.intent.transfer.hash);
    }
    return this.latest(row.op)!;
  }
}
