import type { TarotBackendClaim } from '../../../../shared/ethereum/tarot.js';
import { keccak256, parseTransaction, type Hex } from 'viem';
import { EthereumApiError } from './ethereumError.js';
import { validateTarotClaimScope, type DirectAuthorizationHold, type IndexedMintStatus, type PasskeyClaimRecord, type PasskeyClaimLookup, type MintObservation, type TarotClaimAttempt, type TarotClaimInput, type TarotClaimInspection, type TarotClaimScope,
  type TarotSignedAttempt, type TarotSignedClaim } from './tarotClaimRelayer.js';
import { TarotClaimRejected, type TarotClaimFailure, type TarotClaimRejection, type TarotClaimRejectionInput } from './tarotClaimRejection.js';
import { DMX_CLAIM_FENCE, DMX_CLAIM_FENCE_IDS } from '../../../../shared/ethereum/dmxSepoliaClaimFence.js';
import { isTarotClaimToInput, TAROT_AUTHORIZATION_TTL_SECONDS } from '../../../../shared/ethereum/tarot.js';
import type { TarotNonceJournal } from './tarotRelayerNonceReadiness.js';

export interface TarotClaimSql {
  exec<T extends Record<string, string | number | null>>(query: string, ...bindings: Array<string | number | null>): { toArray(): T[] };
}

type Row = Record<string, string | number | null>;
function saleScope(prefix = ''): string {
  return `${prefix}chain_id=${DMX_CLAIM_FENCE.chainId} AND ${prefix}contract_address='${DMX_CLAIM_FENCE.collection}' AND ${prefix}token_id IN (${DMX_CLAIM_FENCE_IDS.join(',')})`;
}
const triggerName = 'dmx_sepolia_v3_sale_signing_fence';
const legacySaleTrigger = `CREATE TRIGGER ${triggerName} BEFORE UPDATE OF raw_transaction ON claim_attempts
  WHEN OLD.raw_transaction IS NULL AND NEW.raw_transaction IS NOT NULL AND ${saleScope('NEW.')}
  BEGIN SELECT RAISE(ABORT, 'This card is reserved for the Sepolia public sale'); END`;
const saleTrigger = `CREATE TRIGGER ${triggerName} BEFORE UPDATE OF raw_transaction ON claim_attempts
  WHEN OLD.raw_transaction IS NULL AND NEW.raw_transaction IS NOT NULL AND ${saleScope('NEW.')}
    AND (NEW.paid_allocation_controller IS NULL OR length(NEW.paid_allocation_controller) <> 42
      OR substr(NEW.paid_allocation_controller, 1, 2) <> '0x' OR substr(NEW.paid_allocation_controller, 3) GLOB '*[^0-9a-f]*'
      OR NEW.paid_allocation_order_id IS NULL OR length(NEW.paid_allocation_order_id) <> 66
      OR substr(NEW.paid_allocation_order_id, 1, 2) <> '0x' OR substr(NEW.paid_allocation_order_id, 3) GLOB '*[^0-9a-f]*')
  BEGIN SELECT RAISE(ABORT, 'This card is reserved for the Sepolia public sale'); END`;
export const TAROT_SPONSORSHIP_LIMIT_MESSAGE = 'This sponsored claim failed. Connect an Ethereum wallet to try again.';
const UNRESOLVED_CLAIM = "(state='submitting' OR raw_transaction IS NOT NULL AND finalized=0)";
const SIGNED_UNRESOLVED = `${UNRESOLVED_CLAIM} AND raw_transaction IS NOT NULL`;
const SIGNING_BLOCKED_AT_MS = `CASE
  WHEN state='recovery-required' THEN 0
  WHEN receipt_block_hash IS NOT NULL THEN NULL
  WHEN broadcast_accepted<>1 THEN 0
  ELSE authorization_deadline * 1000 END`;
const PASSKEY_SPONSOR_SCHEMA = `CREATE TABLE IF NOT EXISTS passkey_sponsor_transactions (
  operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, sender TEXT NOT NULL, nonce INTEGER NOT NULL,
  raw_transaction TEXT NOT NULL, transaction_hash TEXT NOT NULL UNIQUE, maximum_fee_wei TEXT NOT NULL,
  search_from INTEGER NOT NULL, finalized INTEGER NOT NULL DEFAULT 0, broadcast_observed INTEGER NOT NULL DEFAULT 0,
  winning_hash TEXT, created_at_ms INTEGER NOT NULL,
  UNIQUE(sender,nonce))`;

function attempt(row: Row): TarotClaimAttempt {
  return {
    id: Number(row.id), chainId: Number(row.chain_id) as 1 | 11155111, contractAddress: String(row.contract_address),
    tokenId: Number(row.token_id), requestId: String(row.request_id), recipient: String(row.recipient), codeHash: String(row.code_hash),
    ...(row.passkey === 1 ? {passkey:true as const} : {}),
    state: row.state as TarotClaimAttempt['state'], createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms),
    lastBroadcastAtMs: row.last_broadcast_at_ms === null ? null : Number(row.last_broadcast_at_ms),
    lastCheckedAtMs: row.last_checked_at_ms === null ? null : Number(row.last_checked_at_ms),
    broadcastAccepted: row.broadcast_accepted === 1, error: row.error === null ? null : String(row.error),
    receiptBlockNumber: row.receipt_block_number === null ? null : Number(row.receipt_block_number),
    receiptBlockHash: row.receipt_block_hash === null ? null : String(row.receipt_block_hash),
    finalized: row.finalized === 1, revision: Number(row.revision),
    signed: row.raw_transaction === null ? null : {
      rawTransaction: String(row.raw_transaction), transactionHash: String(row.transaction_hash), nonce: String(row.nonce),
      authorizationDeadline: Number(row.authorization_deadline), maximumFeeWei: String(row.maximum_fee_wei),
      relayerAddress: String(row.relayer_address),
      ...(row.paid_allocation_controller && row.paid_allocation_order_id ? { paidAllocation: {
        controllerAddress: String(row.paid_allocation_controller), orderId: String(row.paid_allocation_order_id),
      } } : {}),
    },
  };
}

function historicalMintDigest(indexed:TarotClaimAttempt) {
  if (!indexed.signed) return null;
  const raw = indexed.signed.rawTransaction as Hex;
  try {
    if (keccak256(raw) !== indexed.signed.transactionHash) return null;
    const tx = parseTransaction(raw);
    if (tx.chainId === indexed.chainId && tx.to?.toLowerCase() === indexed.contractAddress && tx.data &&
      isTarotClaimToInput(tx.data,indexed.recipient,indexed.tokenId)) return keccak256(tx.data);
  } catch {}
  return null;
}

export class TarotClaimRelayerStore {
  constructor(private readonly sql: TarotClaimSql, private readonly atomic: <T>(action: () => T) => T,
    installSaleFence = false) {
    this.atomic(() => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS relayer_account (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), chain_id INTEGER NOT NULL,
        address TEXT NOT NULL, next_nonce TEXT)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS claim_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, chain_id INTEGER NOT NULL, contract_address TEXT NOT NULL,
        token_id INTEGER NOT NULL, request_id TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL, code_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('submitting','pending','confirmed','failed','recovery-required')),
        raw_transaction TEXT, transaction_hash TEXT, nonce TEXT, authorization_deadline INTEGER,
        maximum_fee_wei TEXT, relayer_address TEXT, broadcast_accepted INTEGER NOT NULL DEFAULT 0,
        last_broadcast_at_ms INTEGER, last_checked_at_ms INTEGER, error TEXT,
        receipt_block_number INTEGER, receipt_block_hash TEXT, finalized INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
        CHECK((raw_transaction IS NULL AND transaction_hash IS NULL AND nonce IS NULL AND authorization_deadline IS NULL
          AND maximum_fee_wei IS NULL AND relayer_address IS NULL) OR
          (raw_transaction IS NOT NULL AND transaction_hash IS NOT NULL AND nonce IS NOT NULL AND authorization_deadline IS NOT NULL
          AND maximum_fee_wei IS NOT NULL AND relayer_address IS NOT NULL)))`);
      this.sql.exec(PASSKEY_SPONSOR_SCHEMA);
      this.sql.exec(`CREATE TRIGGER IF NOT EXISTS protect_shared_sponsor_claim BEFORE UPDATE OF raw_transaction ON claim_attempts
        WHEN NEW.chain_id=1 AND OLD.raw_transaction IS NULL AND NEW.raw_transaction IS NOT NULL
          AND EXISTS(SELECT 1 FROM passkey_sponsor_transactions WHERE finalized=0 AND broadcast_observed=0)
        BEGIN SELECT RAISE(ABORT,'A passkey transaction is using the shared sponsor'); END`);
      this.sql.exec(`CREATE TRIGGER IF NOT EXISTS protect_shared_sponsor_nonce BEFORE INSERT ON passkey_sponsor_transactions
        WHEN EXISTS(SELECT 1 FROM claim_attempts WHERE chain_id=1 AND relayer_address=NEW.sender AND nonce=CAST(NEW.nonce AS TEXT))
        BEGIN SELECT RAISE(ABORT,'The shared sponsor nonce was already assigned'); END`);
      this.sql.exec(`CREATE TRIGGER IF NOT EXISTS protect_shared_claim_nonce BEFORE UPDATE OF nonce ON claim_attempts
        WHEN NEW.chain_id=1 AND NEW.nonce IS NOT NULL AND EXISTS(SELECT 1 FROM passkey_sponsor_transactions
          WHERE sender=NEW.relayer_address AND CAST(nonce AS TEXT)=NEW.nonce)
        BEGIN SELECT RAISE(ABORT,'The shared sponsor nonce was already assigned'); END`);
      const columns = new Set(this.sql.exec('PRAGMA table_info(claim_attempts)').toArray().map(row => row.name));
      for (const [name, definition] of [
        ['receipt_block_number', 'INTEGER'], ['receipt_block_hash', 'TEXT'], ['passkey', 'INTEGER NOT NULL DEFAULT 0'],
        ['finalized', 'INTEGER NOT NULL DEFAULT 0'], ['revision', 'INTEGER NOT NULL DEFAULT 0'],
        ['paid_allocation_controller', 'TEXT'], ['paid_allocation_order_id', 'TEXT'],
      ]) {
        if (!columns.has(name)) this.sql.exec(`ALTER TABLE claim_attempts ADD COLUMN ${name} ${definition}`);
      }
      this.sql.exec('DROP INDEX IF EXISTS claim_active_token');
      this.sql.exec("UPDATE claim_attempts SET finalized=1 WHERE raw_transaction IS NULL AND state='failed' AND finalized=0");
      this.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS claim_relayer_nonce ON claim_attempts(chain_id,relayer_address,nonce)
        WHERE nonce IS NOT NULL`);
      this.sql.exec('CREATE INDEX IF NOT EXISTS claim_attempt_scope ON claim_attempts(chain_id,contract_address,token_id,id)');
      this.sql.exec(`CREATE INDEX IF NOT EXISTS claim_unresolved ON claim_attempts(state) WHERE ${UNRESOLVED_CLAIM}`);
      this.sql.exec(`CREATE INDEX IF NOT EXISTS claim_signed ON claim_attempts(${SIGNING_BLOCKED_AT_MS},maximum_fee_wei)
        WHERE ${SIGNED_UNRESOLVED}`);
      this.sql.exec('CREATE INDEX IF NOT EXISTS passkey_sponsor_pending ON passkey_sponsor_transactions(broadcast_observed) WHERE finalized=0');
      if (installSaleFence) {
        const [existing] = this.sql.exec('SELECT sql FROM sqlite_schema WHERE type=\'trigger\' AND name=?', triggerName).toArray();
        if (existing?.sql === legacySaleTrigger) this.sql.exec(`DROP TRIGGER ${triggerName}`);
        else if (existing && existing.sql !== saleTrigger) throw new EthereumApiError('unavailable', 'The Sepolia signing fence is unavailable.');
        this.sql.exec(saleTrigger.replace('CREATE TRIGGER ', 'CREATE TRIGGER IF NOT EXISTS '));
        this.requireSaleFence();
      }
      this.sql.exec(`CREATE TABLE IF NOT EXISTS passkey_mint_checks (
        attempt_id INTEGER PRIMARY KEY, next_ms INTEGER, low INTEGER NOT NULL DEFAULT 0, high INTEGER,
        execution_hash TEXT, holder_hash TEXT, block_number INTEGER, block_hash TEXT, calldata_hash TEXT)`);
      this.sql.exec('CREATE INDEX IF NOT EXISTS passkey_mint_check_due ON passkey_mint_checks(next_ms) WHERE next_ms IS NOT NULL');
      this.sql.exec(`CREATE TABLE IF NOT EXISTS passkey_mint_authorizations (
        attempt_id INTEGER NOT NULL, calldata_hash TEXT NOT NULL, deadline INTEGER NOT NULL, PRIMARY KEY(attempt_id,calldata_hash))`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS direct_authorization_deadlines (
        chain_id INTEGER NOT NULL, contract_address TEXT NOT NULL, token_id INTEGER NOT NULL, deadline INTEGER NOT NULL,
        PRIMARY KEY(chain_id,contract_address,token_id))`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS passkey_mint_reservations (
        chain_id INTEGER NOT NULL, contract_address TEXT NOT NULL, token_id INTEGER NOT NULL, request_id TEXT NOT NULL UNIQUE,
        recipient TEXT NOT NULL, code_hash TEXT NOT NULL, PRIMARY KEY(chain_id,contract_address,token_id))`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS claim_rejections (
        request_id TEXT PRIMARY KEY, chain_id INTEGER NOT NULL, contract_address TEXT NOT NULL,
        token_id INTEGER NOT NULL, code_hash TEXT NOT NULL, failure TEXT NOT NULL, created_at_ms INTEGER NOT NULL)`);
      if (!this.sql.exec("SELECT 1 FROM pragma_table_info('claim_rejections') WHERE name='passkey_wallet'").toArray().length) {
        this.sql.exec('ALTER TABLE claim_rejections ADD COLUMN passkey_wallet TEXT');
      }
      if (!this.sql.exec("SELECT 1 FROM pragma_table_info('passkey_mint_reservations') WHERE name='recovery_message'").toArray().length) {
        this.sql.exec('ALTER TABLE passkey_mint_reservations ADD COLUMN recovery_message TEXT');
      }
      this.sql.exec(`CREATE TRIGGER IF NOT EXISTS protect_reserved_passkey_mint BEFORE INSERT ON claim_attempts
        WHEN EXISTS(SELECT 1 FROM passkey_mint_reservations WHERE chain_id=NEW.chain_id AND contract_address=NEW.contract_address
          AND token_id=NEW.token_id AND (NEW.passkey != 1 OR request_id != NEW.request_id OR recipient != NEW.recipient OR code_hash != NEW.code_hash))
        BEGIN SELECT RAISE(ABORT,'This NFC claim is queued for a passkey wallet'); END`);
      this.sql.exec(`CREATE TRIGGER IF NOT EXISTS protect_reserved_passkey_request BEFORE INSERT ON claim_rejections
        WHEN EXISTS(SELECT 1 FROM passkey_mint_reservations WHERE request_id=NEW.request_id)
        BEGIN SELECT RAISE(ABORT,'This NFC claim is queued for a passkey wallet'); END`);
    });
  }

  private requireSaleFence(): void {
    const [trigger] = this.sql.exec('SELECT sql FROM sqlite_schema WHERE type=\'trigger\' AND name=?', triggerName).toArray();
    if (trigger?.sql !== saleTrigger) throw new EthereumApiError('unavailable', 'The Sepolia signing fence is unavailable.');
  }

  saleFenceReadiness(relayerAddress: string) {
    this.requireSaleFence();
    const account = this.account();
    if (account && (account.chainId !== DMX_CLAIM_FENCE.chainId || account.address !== relayerAddress)) {
      throw new EthereumApiError('unavailable', 'The Sepolia relayer account has changed.');
    }
    const [counts] = this.sql.exec<{signedReservedPending: number; chainRecoveryRequired: number; paidAllocatedPending: number}>(`SELECT
      count(*) FILTER (WHERE ${saleScope()} AND raw_transaction IS NOT NULL AND paid_allocation_order_id IS NULL) AS signedReservedPending,
      count(*) FILTER (WHERE ${saleScope()} AND raw_transaction IS NOT NULL AND paid_allocation_order_id IS NOT NULL) AS paidAllocatedPending,
      count(*) FILTER (WHERE chain_id=? AND state='recovery-required') AS chainRecoveryRequired
      FROM claim_attempts WHERE finalized=0`, DMX_CLAIM_FENCE.chainId).toArray();
    return {...DMX_CLAIM_FENCE, relayerAddress, ...counts, paidAllocationVersion: 1 as const};
  }

  saleNonceJournal(address: string): TarotNonceJournal {
    const chainId = DMX_CLAIM_FENCE.chainId;
    const active = this.sql.exec<{nonce: string; hash: string; block: number | null; blockHash: string | null}>(`SELECT
      nonce,transaction_hash AS hash,receipt_block_number AS block,receipt_block_hash AS blockHash FROM claim_attempts
      WHERE chain_id=? AND relayer_address=? AND raw_transaction IS NOT NULL AND finalized=0 ORDER BY id`, chainId, address).toArray();
    const [last] = this.sql.exec<{nonce: string}>(`SELECT nonce FROM claim_attempts WHERE chain_id=? AND relayer_address=?
      AND finalized=1 AND nonce IS NOT NULL ORDER BY length(nonce) DESC,nonce DESC LIMIT 1`, chainId, address).toArray();
    return {next: this.account()?.nextNonce ?? null, finalized: last?.nonce ?? null, active};
  }

  pinAccount(chainId: number, address: string): void {
    this.atomic(() => {
      const current = this.sql.exec('SELECT * FROM relayer_account WHERE singleton=1').toArray()[0];
      if (!current) {
        this.sql.exec('INSERT INTO relayer_account(singleton,chain_id,address,next_nonce) VALUES(1,?,?,NULL)', chainId, address);
      } else if (current.chain_id !== chainId) {
        throw new EthereumApiError('invalid-argument', 'The claim network does not match this relayer.');
      } else if (current.address !== address) {
        const signed = this.sql.exec(`SELECT 1 FROM claim_attempts WHERE ${SIGNED_UNRESOLVED} LIMIT 1`).toArray().length;
        if (signed || this.hasPendingPasskeySponsor()) throw new EthereumApiError('unavailable', 'The claim relayer has unresolved transactions.');
        this.sql.exec('UPDATE relayer_account SET address=?,next_nonce=NULL WHERE singleton=1', address);
      }
    });
  }

  account(): { chainId: 1 | 11155111; address: string; nextNonce: string | null } | null {
    const row = this.sql.exec('SELECT * FROM relayer_account WHERE singleton=1').toArray()[0];
    return row ? { chainId: Number(row.chain_id) as 1 | 11155111, address: String(row.address),
      nextNonce: row.next_nonce === null ? null : String(row.next_nonce) } : null;
  }

  releaseDirectAuthorization(scope: TarotClaimScope, deadline: number): boolean {
    return this.atomic(() => {
      if (this.reservedPasskey(scope) || this.activeClaim(scope)) return false;
      this.sql.exec(`INSERT INTO direct_authorization_deadlines VALUES(?,?,?,?) ON CONFLICT(chain_id,contract_address,token_id)
        DO UPDATE SET deadline=max(deadline,excluded.deadline)`, scope.chainId, scope.contractAddress, scope.tokenId, deadline);
      return true;
    });
  }

  private activeClaim(scope: TarotClaimScope) {
    return this.sql.exec(`SELECT * FROM claim_attempts WHERE chain_id=? AND contract_address=? AND token_id=?
      AND (state <> 'failed' OR raw_transaction IS NOT NULL AND finalized=0) ORDER BY id DESC LIMIT 1`,
      scope.chainId, scope.contractAddress, scope.tokenId).toArray()[0];
  }

  admit(input: TarotClaimInput, now: number): TarotClaimAttempt;
  admit(input: TarotClaimInput, now: number, action: 'reserve', finalizedTimestamp?: number): TarotClaimAttempt | DirectAuthorizationHold | null;
  admit(input: TarotClaimInput, now: number, action?: 'reserve', finalizedTimestamp?: number): TarotClaimAttempt | DirectAuthorizationHold | null {
    const result = this.atomic<TarotClaimAttempt | DirectAuthorizationHold | TarotClaimRejection | null>(() => {
      const replay = this.sql.exec('SELECT * FROM claim_attempts WHERE request_id=?', input.requestId).toArray()[0];
      if (replay) {
        const existing = attempt(replay);
        if (existing.chainId !== input.chainId || existing.contractAddress !== input.contractAddress || existing.tokenId !== input.tokenId ||
          existing.recipient !== input.recipient || existing.codeHash !== input.codeHash) {
          throw new EthereumApiError('invalid-argument', 'This claim request identifies a different recipient or card.');
        }
        return existing;
      }
      const rejection = this.rejection(input, input.passkey ? input.recipient : undefined);
      if (rejection) throw new TarotClaimRejected(rejection);
      const active = this.activeClaim(input);
      if (active) return attempt(active);
      if (this.sponsorshipExhausted(input)) {
        const failure: TarotClaimFailure = { code: 'failed-precondition', message: TAROT_SPONSORSHIP_LIMIT_MESSAGE,
          details: { kind: 'sponsorship-limit' } };
        this.insertRejection({ ...input, passkeyWallet:input.passkey ? input.recipient : undefined, failure }, now);
        return { rejection: failure };
      }
      const identity = this.reservation(input.requestId);
      if (identity) {
        this.requireIdentity(identity, input);
        if (!input.passkey || identity.recipient !== input.recipient) {
          throw new EthereumApiError('invalid-argument', 'This claim request identifies a different recipient or card.');
        }
      }

      const other = !identity && this.sql.exec(`SELECT 1 FROM passkey_mint_reservations
        WHERE chain_id=? AND contract_address=? AND token_id=?`, input.chainId, input.contractAddress, input.tokenId).toArray()[0];
      if (other || input.passkey && action !== 'reserve' && !identity) {
        const failure: TarotClaimFailure = {code:'failed-precondition', message:'This NFC claim reservation has changed.'};
        this.insertRejection({...input, passkeyWallet:input.passkey ? input.recipient : undefined, failure}, now);
        return {rejection:failure};
      }
      if (action === 'reserve') {
        if (!identity) {
          this.sql.exec(`INSERT INTO passkey_mint_reservations(chain_id,contract_address,token_id,request_id,recipient,code_hash)
            VALUES(?,?,?,?,?,?)`, input.chainId, input.contractAddress, input.tokenId, input.requestId, input.recipient, input.codeHash);
        }
        const deadline = this.directAuthorizationDeadline(input);
        if (deadline !== null && (finalizedTimestamp === undefined || finalizedTimestamp < deadline)) {
          return {directAuthorizationDeadline: deadline};
        }
        if (deadline !== null) this.sql.exec('DELETE FROM direct_authorization_deadlines WHERE chain_id=? AND contract_address=? AND token_id=?',
          input.chainId, input.contractAddress, input.tokenId);
        return null;
      }
      if (input.passkey && this.directAuthorizationDeadline(input) !== null) {
        throw new EthereumApiError('unavailable', 'An earlier wallet authorization is still outstanding.');
      }
      this.sql.exec(`INSERT INTO claim_attempts(chain_id,contract_address,token_id,request_id,recipient,code_hash,state,created_at_ms,updated_at_ms,passkey)
        VALUES(?,?,?,?,?,?,'submitting',?,?,?)`, input.chainId, input.contractAddress, input.tokenId, input.requestId,
        input.recipient, input.codeHash, now, now, input.passkey ? 1 : 0);
      if (identity) this.sql.exec('DELETE FROM passkey_mint_reservations WHERE request_id=?', input.requestId);
      const admitted = attempt(this.sql.exec('SELECT * FROM claim_attempts WHERE request_id=?', input.requestId).toArray()[0]);
      if (input.passkey) this.sql.exec('INSERT INTO passkey_mint_checks(attempt_id) VALUES(?)', admitted.id);
      return admitted;
    });
    if (result && 'rejection' in result) throw new TarotClaimRejected(result.rejection);
    return result;
  }

  reject(input: TarotClaimRejectionInput, now: number): TarotClaimAttempt | TarotClaimRejection {
    validateTarotClaimScope(input);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.requestId) ||
      !/^[0-9a-f]{64}$/.test(input.codeHash)) {
      throw new EthereumApiError('invalid-argument', 'Invalid sponsored claim request.');
    }
    return this.atomic(() => {
      const replay = this.sql.exec('SELECT * FROM claim_attempts WHERE request_id=?', input.requestId).toArray()[0];
      if (replay) {
        this.requireIdentity(replay, input);
        return attempt(replay);
      }
      const rejection = this.rejection(input,input.passkeyWallet);
      if (rejection) return { rejection };
      const active = this.activeClaim(input);
      if (active && !input.passkeyWallet) return attempt(active);
      const reservation = this.reservation(input.requestId);
      if (reservation) {
        this.requireIdentity(reservation, input);
        if (reservation.recipient !== input.passkeyWallet) {
          return {rejection:{code:'failed-precondition' as const, message:'This NFC claim is queued for a passkey wallet.',
            details:{requestNotDispatched:true}}};
        }
        this.sql.exec('DELETE FROM passkey_mint_reservations WHERE request_id=?', input.requestId);
      }
      this.insertRejection(input, now);
      return { rejection: input.failure };
    });
  }

  directAuthorizationDeadline(scope: TarotClaimScope): number | null {
    const [row] = this.sql.exec<{deadline: number}>(`SELECT deadline FROM direct_authorization_deadlines
      WHERE chain_id=? AND contract_address=? AND token_id=?`, scope.chainId, scope.contractAddress, scope.tokenId).toArray();
    return row?.deadline ?? null;
  }

  reservedPasskey(scope: TarotClaimScope): TarotClaimInput | null {
    const [row] = this.sql.exec(`SELECT * FROM passkey_mint_reservations WHERE chain_id=? AND contract_address=? AND token_id=?`,
      scope.chainId, scope.contractAddress, scope.tokenId).toArray();
    return row ? {...scope, requestId:String(row.request_id), recipient:String(row.recipient), codeHash:String(row.code_hash)} : null;
  }

  private reservation(id: string) {
    return this.sql.exec('SELECT * FROM passkey_mint_reservations WHERE request_id=?', id).toArray()[0];
  }

  private insertRejection(input: TarotClaimRejectionInput, now: number): void {
    this.sql.exec(`INSERT INTO claim_rejections(request_id,chain_id,contract_address,token_id,code_hash,failure,created_at_ms,passkey_wallet)
      VALUES(?,?,?,?,?,?,?,?)`, input.requestId, input.chainId, input.contractAddress, input.tokenId,
    input.codeHash, JSON.stringify(input.failure), now, input.passkeyWallet ?? null);
  }

  private rejection(input: TarotClaimScope & { requestId: string; codeHash: string }, wallet?: string): TarotClaimFailure | null {
    const row = this.sql.exec('SELECT * FROM claim_rejections WHERE request_id=?', input.requestId).toArray()[0];
    if (!row) return null;
    this.requireIdentity(row, input);
    if (wallet && row.passkey_wallet === null) {
      this.sql.exec('UPDATE claim_rejections SET passkey_wallet=? WHERE request_id=? AND passkey_wallet IS NULL',wallet,input.requestId);
    } else if (wallet && row.passkey_wallet !== wallet) {
      throw new EthereumApiError('invalid-argument','This claim request identifies a different wallet.');
    }
    return JSON.parse(String(row.failure)) as TarotClaimFailure;
  }

  setPasskeyRecoveryMessage(input: TarotClaimInput, message: string | null) {
    this.sql.exec(`UPDATE passkey_mint_reservations SET recovery_message=? WHERE request_id=? AND chain_id=?
      AND contract_address=? AND token_id=? AND recipient=? AND code_hash=? AND recovery_message IS NOT ?`,
      message, input.requestId, input.chainId, input.contractAddress, input.tokenId, input.recipient, input.codeHash, message);
  }

  readPasskeyClaim(input: PasskeyClaimLookup, present: (record: TarotClaimAttempt) => TarotBackendClaim): PasskeyClaimRecord | null {
    const matches = (value: Row) => value.chain_id === input.chainId && value.contract_address === input.contractAddress &&
      value.token_id === input.tokenId;
    const admitted = this.sql.exec('SELECT * FROM claim_attempts WHERE request_id=?', input.requestId).toArray()[0];
    if (admitted) {
      if (!matches(admitted) || admitted.recipient !== input.recipient || (!admitted.passkey && !input.indexed)) return {state:'occupied'};
      const backendClaim = present(attempt(admitted));
      if (input.indexed && backendClaim.state === 'failed') {
        const check = this.mintCheck(Number(admitted.id));
        if (check ? check.next_ms !== null : input.historicalCheck) {
          return {state:'admitted', backendClaim:{...backendClaim, state:'recovery-required', finalized:false,
            error:'Checking the finalized mint for this wallet.'}};
        }
      }
      return {state:'admitted', backendClaim};
    }
    const refused = this.sql.exec('SELECT * FROM claim_rejections WHERE request_id=?', input.requestId).toArray()[0];
    if (refused) {
      if (!matches(refused) || !(refused.passkey_wallet === input.recipient || refused.passkey_wallet === null && input.indexed)) {
        return {state:'occupied'};
      }
      const {code, message, details} = JSON.parse(String(refused.failure)) as TarotClaimFailure;
      const exhausted = details && typeof details === 'object' && 'kind' in details && details.kind === 'sponsorship-limit';
      return {state:'rejected', error:{code, message, ...(exhausted ? {sponsorshipExhausted:true as const} : {})}};
    }
    const held = this.reservation(input.requestId);
    if (held) {
      if (!matches(held) || held.recipient !== input.recipient) return {state:'occupied'};
      if (held.recovery_message) return {state:'queued', message:String(held.recovery_message), recoveryRequired:true};
      if (this.directAuthorizationDeadline(input) !== null) {
        return {state:'queued', message:`Your NFC claim is queued until the earlier wallet authorization expires on ${input.chainId === 1 ? 'Ethereum mainnet' : 'Sepolia'}.`};
      }
      return {state:'queued'};
    }
    return null;
  }

  private requireIdentity(row: Row, input: TarotClaimScope & { codeHash: string }): void {
    if (row.chain_id !== input.chainId || row.contract_address !== input.contractAddress || row.token_id !== input.tokenId ||
      row.code_hash !== input.codeHash) {
      throw new EthereumApiError('invalid-argument', 'This claim request identifies different credentials or a different card.');
    }
  }

  watchIndexedMint(id:number, now:number) {
    this.atomic(() => {
      const inserted = this.sql.exec('INSERT INTO passkey_mint_checks(attempt_id,next_ms) VALUES(?,?) ON CONFLICT DO NOTHING RETURNING attempt_id',id,now).toArray().length;
      const indexed = this.get(id);
      const digest = inserted && historicalMintDigest(indexed);
      if (digest && indexed.signed) this.sql.exec('INSERT OR IGNORE INTO passkey_mint_authorizations VALUES(?,?,?)',
        id,digest,indexed.signed.authorizationDeadline);
      this.sql.exec('UPDATE claim_attempts SET passkey=1 WHERE id=? AND passkey=0',id);
    });
  }

  private mintCheck(id:number) {
    return this.sql.exec<{next_ms:number|null; holder_hash:string|null}>(
      'SELECT next_ms,holder_hash FROM passkey_mint_checks WHERE attempt_id=?',id).toArray()[0];
  }

  hasMintCheck(id:number) {
    return !!this.mintCheck(id);
  }

  indexedMintStatus(id: number, claim: TarotBackendClaim): IndexedMintStatus {
    const check = this.mintCheck(id);
    if (!check) return claim;
    const retryable = claim.state === 'failed' && claim.finalized && !claim.transactionHash && check.next_ms === null && !check.holder_hash;
    return {...claim, indexedMintObserved:true, ...(check.holder_hash ? {indexedMintFinalized:true as const} : {}),
      ...(retryable ? {indexedMintRetryable:true as const} : {})};
  }

  saveMintAuthorization(id:number, hash:string, deadline:number, now:number) {
    this.atomic(() => {
      if (this.holderMint(id)) throw new EthereumApiError('failed-precondition','The NFC mint already finalized.');
      this.sql.exec(`INSERT INTO passkey_mint_authorizations(attempt_id,calldata_hash,deadline) VALUES(?,?,?) ON CONFLICT DO NOTHING`,id,hash,deadline);
      this.sql.exec(`INSERT INTO passkey_mint_checks(attempt_id,next_ms) VALUES(?,?) ON CONFLICT(attempt_id)
        DO UPDATE SET next_ms=coalesce(next_ms,excluded.next_ms) WHERE holder_hash IS NULL`,id,now);
    });
  }

  mintExecution(id:number) {
    return this.sql.exec<{execution_hash:string|null}>('SELECT execution_hash FROM passkey_mint_checks WHERE attempt_id=?',id).toArray()[0]?.execution_hash;
  }

  holderMint(id:number) {
    return this.sql.exec<{holder_hash:string|null}>('SELECT holder_hash FROM passkey_mint_checks WHERE attempt_id=?',id).toArray()[0]?.holder_hash;
  }

  nextMintCheck() {
    return this.sql.exec<{due:number|null}>('SELECT min(next_ms) AS due FROM passkey_mint_checks WHERE next_ms IS NOT NULL').toArray()[0].due;
  }

  dueMintChecks(now:number) {
    return this.sql.exec<{attempt_id:number; low:number; high:number|null}>(`SELECT attempt_id,low,high FROM passkey_mint_checks
      WHERE next_ms<=? ORDER BY next_ms,attempt_id LIMIT 4`,now).toArray();
  }

  takeMintCheck(id:number,now:number) {
    return this.sql.exec('UPDATE passkey_mint_checks SET next_ms=? WHERE attempt_id=? AND next_ms<=? RETURNING attempt_id',now+60_000,id,now).toArray().length === 1;
  }

  finishMintCheck(id:number) {
    this.sql.exec('UPDATE passkey_mint_checks SET next_ms=NULL WHERE attempt_id=?',id);
  }

  applyMintObservation(attempt:TarotClaimAttempt, result:MintObservation, now:number) {
    const id = attempt.id;
    this.atomic(() => {
      if (result.kind === 'search') {
        this.sql.exec('UPDATE passkey_mint_checks SET low=?,high=?,next_ms=? WHERE attempt_id=?',result.cursor.low,result.cursor.high,now+1_000,id);
      } else if (result.kind === 'unclaimed') {
        this.sql.exec('DELETE FROM passkey_mint_authorizations WHERE attempt_id=? AND deadline<=?',id,result.timestamp);
        const live = this.sql.exec('SELECT 1 FROM passkey_mint_authorizations WHERE attempt_id=? LIMIT 1',id).toArray().length > 0;
        const lastPossible = Math.max(attempt.signed?.authorizationDeadline ?? 0,Math.ceil(attempt.updatedAtMs/1000)+TAROT_AUTHORIZATION_TTL_SECONDS);
        const next = live || result.timestamp < lastPossible ? now+60_000 : null;
        this.sql.exec('UPDATE passkey_mint_checks SET low=?,high=NULL,next_ms=? WHERE attempt_id=?',result.from,next,id);
      } else if (result.kind === 'different') {
        this.finishMintCheck(id);
      } else {
        const mint = result.kind === 'holder' ? result.mint : result.execution;
        this.sql.exec(`UPDATE passkey_mint_checks SET holder_hash=?,block_number=?,block_hash=?
          WHERE attempt_id=? AND holder_hash IS NULL`,mint.transactionHash,mint.blockNumber,mint.blockHash,id);
        if (result.kind === 'executed') {
          const e = result.execution;
          this.sql.exec(`UPDATE passkey_mint_checks SET execution_hash=?,calldata_hash=?
            WHERE attempt_id=? AND holder_hash=? AND execution_hash IS NULL AND EXISTS(
              SELECT 1 FROM passkey_mint_authorizations WHERE attempt_id=? AND calldata_hash=?)`,
            e.transactionHash,e.calldataHash,id,e.transactionHash,id,e.calldataHash);
        }
        this.finishMintCheck(id);
      }
    });
  }

  get(id: number): TarotClaimAttempt {
    const row = this.sql.exec('SELECT * FROM claim_attempts WHERE id=?', id).toArray()[0];
    if (!row) throw new Error('Missing durable Tarot claim.');
    return attempt(row);
  }

  status(scope: TarotClaimScope & { requestId?: string }): TarotClaimAttempt | null {
    const row = this.sql.exec(`SELECT * FROM claim_attempts WHERE chain_id=? AND contract_address=? AND token_id=?
      ${scope.requestId ? 'AND request_id=?' : ''}
      ORDER BY EXISTS(SELECT 1 FROM passkey_mint_checks WHERE attempt_id=claim_attempts.id AND execution_hash IS NOT NULL) DESC,
        (raw_transaction IS NOT NULL AND finalized=0) DESC,(raw_transaction IS NOT NULL) DESC,id DESC LIMIT 1`,
    scope.chainId, scope.contractAddress, scope.tokenId,
    ...(scope.requestId ? [scope.requestId] : [])).toArray()[0];
    return row ? attempt(row) : null;
  }

  hasUnresolved(): boolean {
    return this.sql.exec(`SELECT 1 FROM claim_attempts WHERE ${UNRESOLVED_CLAIM} LIMIT 1`).toArray().length > 0;
  }

  hasRecoveryRequired(): boolean {
    return this.sql.exec(`SELECT 1 FROM claim_attempts WHERE ${SIGNED_UNRESOLVED} AND state='recovery-required' LIMIT 1`)
      .toArray().length > 0;
  }

  signingBlocked(nowMs: number): boolean {
    return this.hasBlockingPasskeySponsor() || this.sql.exec(`SELECT 1 FROM claim_attempts WHERE ${SIGNED_UNRESOLVED}
      AND ${SIGNING_BLOCKED_AT_MS} <= ? LIMIT 1`, nowMs).toArray().length > 0;
  }

  pendingSigned(): TarotSignedAttempt[] {
    return this.sql.exec(`SELECT * FROM claim_attempts WHERE ${SIGNED_UNRESOLVED}
      ORDER BY COALESCE(last_checked_at_ms,0),id`).toArray().map(row => attempt(row) as TarotSignedAttempt);
  }

  pendingUnsigned(order: 'signing' | 'recovery'): TarotClaimAttempt[] {
    const priority = order === 'signing' ? 'COALESCE(last_checked_at_ms,created_at_ms),last_checked_at_ms IS NOT NULL,id' : 'id';
    return this.sql.exec(`SELECT * FROM claim_attempts WHERE state='submitting' AND raw_transaction IS NULL
      ORDER BY ${priority}`).toArray().map(attempt);
  }

  sponsorshipExhausted(scope: TarotClaimScope): boolean {
    return this.sql.exec(`SELECT 1 FROM claim_attempts WHERE chain_id=? AND contract_address=? AND token_id=?
      AND raw_transaction IS NOT NULL AND state='failed' AND finalized=1 LIMIT 1`,
    scope.chainId, scope.contractAddress, scope.tokenId).toArray().length > 0;
  }

  hasUnfinalizedClaim(scope: TarotClaimScope, exceptId: number): boolean {
    return this.sql.exec(`SELECT 1 FROM claim_attempts WHERE chain_id=? AND contract_address=? AND token_id=?
      AND id<>? AND raw_transaction IS NOT NULL AND finalized=0 LIMIT 1`,
    scope.chainId, scope.contractAddress, scope.tokenId, exceptId).toArray().length > 0;
  }

  outstandingFeeWei(): string {
    return this.sql.exec<{maximum_fee_wei:string}>(`SELECT maximum_fee_wei FROM passkey_sponsor_transactions WHERE finalized=0
      UNION ALL SELECT maximum_fee_wei FROM claim_attempts WHERE ${SIGNED_UNRESOLVED}`)
      .toArray().reduce((sum, row) => sum + BigInt(row.maximum_fee_wei), 0n).toString();
  }

  hasPendingPasskeySponsor(): boolean {
    return this.sql.exec('SELECT 1 FROM passkey_sponsor_transactions WHERE finalized=0 LIMIT 1').toArray().length > 0;
  }

  hasBlockingPasskeySponsor(): boolean {
    return this.sql.exec('SELECT 1 FROM passkey_sponsor_transactions WHERE finalized=0 AND broadcast_observed=0 LIMIT 1').toArray().length > 0;
  }

  persistSigned(id: number, signed: TarotSignedClaim, now: number): void {
    this.atomic(() => {
      const row = this.get(id);
      const account = this.account();
      if (row.passkey && this.holderMint(id)) throw new EthereumApiError('failed-precondition','The NFC mint already finalized.');
      if (row.state !== 'submitting' || row.signed || !account || account.address !== signed.relayerAddress ||
        account.nextNonce !== null && account.nextNonce !== signed.nonce) throw new Error('Tarot relayer nonce state changed.');
      if (this.sponsorshipExhausted(row)) throw new EthereumApiError('failed-precondition', TAROT_SPONSORSHIP_LIMIT_MESSAGE);
      if (this.hasUnfinalizedClaim(row, id)) throw new Error('This card has an unresolved sponsored claim.');
      this.sql.exec(`UPDATE claim_attempts SET state='pending',raw_transaction=?,transaction_hash=?,nonce=?,authorization_deadline=?,
        maximum_fee_wei=?,relayer_address=?,paid_allocation_controller=?,paid_allocation_order_id=?,
        updated_at_ms=?,last_checked_at_ms=NULL,error=NULL,revision=revision+1 WHERE id=?`, signed.rawTransaction, signed.transactionHash,
      signed.nonce, signed.authorizationDeadline, signed.maximumFeeWei, signed.relayerAddress,
      signed.paidAllocation?.controllerAddress ?? null, signed.paidAllocation?.orderId ?? null, now, id);
      this.sql.exec('UPDATE relayer_account SET next_nonce=? WHERE singleton=1', (BigInt(signed.nonce) + 1n).toString());
    });
  }

  recordBroadcast(id: number, now: number): void {
    this.sql.exec('UPDATE claim_attempts SET last_broadcast_at_ms=?,updated_at_ms=? WHERE id=?', now, now, id);
  }

  acceptBroadcast(id: number, now: number): void {
    this.sql.exec(`UPDATE claim_attempts SET broadcast_accepted=1,
      revision=revision+CASE WHEN state<>'pending' OR error IS NOT NULL THEN 1 ELSE 0 END,
      state='pending',updated_at_ms=?,error=NULL WHERE id=?`, now, id);
  }

  checked(id: number, now: number): void {
    this.sql.exec('UPDATE claim_attempts SET last_checked_at_ms=? WHERE id=?', now, id);
  }

  settle(id: number, state: 'confirmed' | 'failed' | 'recovery-required', error: string | null, now: number): void {
    this.sql.exec(`UPDATE claim_attempts SET revision=revision+CASE WHEN state<>? OR error IS NOT ? THEN 1 ELSE 0 END,
      state=?,error=?,updated_at_ms=?,finalized=CASE WHEN raw_transaction IS NULL AND ?='failed' THEN 1 ELSE finalized END WHERE id=?`,
    state, error, state, error, now, state, id);
  }

  observe(id: number, inspection: TarotClaimInspection, now: number): void {
    this.atomic(() => {
      const row = this.get(id);
      if (!row.signed || row.finalized) return;
      const orphaned = inspection.blockHash === null && (row.receiptBlockHash !== null || row.state === 'confirmed' || row.state === 'failed');
      const state = inspection.blockHash === null && row.state === 'recovery-required' ? row.state : inspection.status;
      const error = state === 'recovery-required' ? row.error : state === 'failed' && inspection.finalized ? TAROT_SPONSORSHIP_LIMIT_MESSAGE : null;
      if (row.state === state && row.error === error && row.finalized === inspection.finalized &&
        row.receiptBlockHash === inspection.blockHash && row.receiptBlockNumber === inspection.blockNumber) return;
      this.sql.exec(`UPDATE claim_attempts SET state=?,error=?,receipt_block_number=?,receipt_block_hash=?,finalized=?,
        revision=revision+1,updated_at_ms=?,broadcast_accepted=CASE WHEN ? THEN 0 ELSE broadcast_accepted END,
        last_broadcast_at_ms=CASE WHEN ? THEN NULL ELSE last_broadcast_at_ms END WHERE id=?`,
      state, error, inspection.blockNumber, inspection.blockHash, Number(inspection.finalized), now, Number(orphaned), Number(orphaned), id);
    });
  }
}
