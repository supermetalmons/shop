import { dmxAllocationOrderId, type DmxStripeAllocationInput, type DmxStripeAllocationProof } from './dmxStripeAllocation.js';
import type { DmxDrainSnapshot } from '../../../../shared/ethereum/dmxDrain.js';
import { dmxStripeChainIdForDropId, parseDmxStripeAllocation } from '../../../../shared/ethereum/dmxStripe.js';
import { isExactStripeCheckoutFulfillmentJobV1, type StripeCheckoutFulfillmentJobV1 } from '../../../../shared/stripeCheckoutFulfillmentJob.js';

type FulfillmentNotice = { orderId: string; job: StripeCheckoutFulfillmentJobV1; attention: boolean };

export type DmxAllocationSignedTransaction = {
  rawTransaction: string;
  transactionHash: string;
  nonce: string;
  allocatorAddress: string;
  maximumFeeWei: string;
};

export type DmxAllocationRecovery = {
  fromBlock: number;
  toBlock: number;
  blockHash: string;
  nextToBlock: number;
  blockRange: number;
};

export type DmxAllocationJob = DmxStripeAllocationInput & {
  orderId: string;
  state: 'pending' | 'allocated' | 'ready' | 'failed';
  signed: DmxAllocationSignedTransaction | null;
  proof: DmxStripeAllocationProof | null;
  broadcastAccepted: boolean;
  lastBroadcastAt: number | null;
  lastCheckedAt: number | null;
  error: string | null;
  needsAttention: boolean;
  recovery: DmxAllocationRecovery | null;
};

export interface DmxAllocationSql {
  exec<T extends Record<string, string | number | null>>(query: string, ...bindings: Array<string | number | null>): { toArray(): T[] };
}

function jobFromRow(row: Record<string, string | number | null>): DmxAllocationJob {
  const input: DmxStripeAllocationInput = JSON.parse(String(row.input_json));
  const orderId = dmxAllocationOrderId(input);
  if (orderId !== row.order_id || !['pending', 'allocated', 'ready', 'failed'].includes(String(row.state))) {
    throw new Error('Invalid stored DMX allocation.');
  }
  return { ...input, orderId, state: row.state as DmxAllocationJob['state'],
    signed: row.signed_json === null ? null : JSON.parse(String(row.signed_json)),
    proof: row.proof_json === null ? null : JSON.parse(String(row.proof_json)),
    broadcastAccepted: row.broadcast_accepted === 1,
    lastBroadcastAt: row.last_broadcast_at === null ? null : Number(row.last_broadcast_at),
    lastCheckedAt: row.last_checked_at === null ? null : Number(row.last_checked_at),
    error: row.error === null ? null : String(row.error), needsAttention: row.needs_attention === 1,
    recovery: row.recovery_json === null ? null : JSON.parse(String(row.recovery_json)) };
}

export class DmxStripeAllocationStore {
  constructor(private readonly sql: DmxAllocationSql, private readonly atomic: <T>(action: () => T) => T) {
    this.atomic(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS allocation_account (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), address TEXT NOT NULL, next_nonce TEXT)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS v3_funding (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), nonce TEXT NOT NULL, transaction_hash TEXT NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS allocation_jobs (
        order_id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, input_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','allocated','ready','failed')),
        signed_json TEXT, proof_json TEXT, allocator_address TEXT, nonce TEXT,
        broadcast_accepted INTEGER NOT NULL DEFAULT 0, last_broadcast_at INTEGER,
        last_checked_at INTEGER, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(allocator_address,nonce))`);
      sql.exec('CREATE INDEX IF NOT EXISTS allocation_jobs_state ON allocation_jobs(state,last_checked_at,created_at)');
      const columns = new Set(sql.exec('PRAGMA table_info(allocation_jobs)').toArray().map(row => row.name));
      if (!columns.has('needs_attention')) sql.exec('ALTER TABLE allocation_jobs ADD COLUMN needs_attention INTEGER NOT NULL DEFAULT 0');
      if (!columns.has('recovery_json')) sql.exec('ALTER TABLE allocation_jobs ADD COLUMN recovery_json TEXT');
      sql.exec(`CREATE TABLE IF NOT EXISTS allocation_fulfillment (
        order_id TEXT PRIMARY KEY REFERENCES allocation_jobs(order_id),
        job_json TEXT NOT NULL, attention_sent INTEGER NOT NULL DEFAULT 0)`);
    });
  }

  get(orderId: string): DmxAllocationJob | null {
    const row = this.sql.exec('SELECT * FROM allocation_jobs WHERE order_id=?', orderId).toArray()[0];
    return row ? jobFromRow(row) : null;
  }

  admit(input: DmxStripeAllocationInput, now: number, fulfillment?: StripeCheckoutFulfillmentJobV1): DmxAllocationJob {
    const orderId = dmxAllocationOrderId(input);
    if (fulfillment !== undefined && (!isExactStripeCheckoutFulfillmentJobV1(fulfillment) ||
      fulfillment.sessionId !== input.sessionId || dmxStripeChainIdForDropId(fulfillment.dropId) !== input.chainId)) {
      throw new Error('The fulfillment job does not match the DMX allocation.');
    }
    return this.atomic(() => {
      const existing = this.sql.exec('SELECT * FROM allocation_jobs WHERE session_id=?', input.sessionId).toArray()[0];
      if (!existing) {
        this.sql.exec(`INSERT INTO allocation_jobs(order_id,session_id,input_json,state,created_at,updated_at)
          VALUES(?,?,?,'pending',?,?)`, orderId, input.sessionId, JSON.stringify(input), now, now);
      }
      const job = existing ? jobFromRow(existing) : this.get(orderId)!;
      if (job.orderId !== orderId || job.quantity !== input.quantity) throw new Error('The payment already identifies another DMX allocation.');
      if (fulfillment && (job.state === 'pending' || job.state === 'allocated')) {
        this.sql.exec(`INSERT INTO allocation_fulfillment(order_id, job_json, attention_sent)
          VALUES(?,?,?) ON CONFLICT(order_id) DO NOTHING`, orderId, JSON.stringify(fulfillment), Number(job.needsAttention));
      }
      return job;
    });
  }

  hasWork(): boolean {
    return this.sql.exec(`SELECT 1 FROM allocation_jobs WHERE state IN ('pending','allocated')
      UNION ALL SELECT 1 FROM allocation_fulfillment LIMIT 1`).toArray().length !== 0;
  }

  fulfillmentNotices(): FulfillmentNotice[] {
    const rows = this.sql.exec(`SELECT f.order_id, f.job_json, a.state, a.session_id
      FROM allocation_fulfillment f JOIN allocation_jobs a ON a.order_id = f.order_id
      WHERE a.state IN ('ready','failed') OR (a.needs_attention = 1 AND f.attention_sent = 0)
      ORDER BY f.rowid LIMIT 64`).toArray();
    return rows.map(row => {
      const job: unknown = JSON.parse(String(row.job_json));
      if (!isExactStripeCheckoutFulfillmentJobV1(job) || job.sessionId !== row.session_id) {
        throw new Error('Invalid stored DMX fulfillment job.');
      }
      return { orderId: String(row.order_id), job, attention: row.state === 'allocated' };
    });
  }

  acknowledgeFulfillment(notices: readonly FulfillmentNotice[]): void {
    this.atomic(() => {
      for (const notice of notices) {
        if (notice.attention) this.sql.exec('UPDATE allocation_fulfillment SET attention_sent=1 WHERE order_id=?', notice.orderId);
        else this.sql.exec('DELETE FROM allocation_fulfillment WHERE order_id=?', notice.orderId);
      }
    });
  }

  unresolved(): DmxAllocationJob[] {
    return this.sql.exec("SELECT * FROM allocation_jobs WHERE state IN ('pending','allocated') ORDER BY last_checked_at,created_at LIMIT 64")
      .toArray().map(jobFromRow);
  }

  drainSnapshot(allocatorAddress: string): DmxDrainSnapshot {
    const account = this.account();
    if (account && account.address !== allocatorAddress) throw new Error('DMX allocator changed.');
    const rows = this.sql.exec(`SELECT order_id, session_id, input_json, state, proof_json, needs_attention
      FROM allocation_jobs ORDER BY order_id LIMIT 500`).toArray();
    if (rows.length > 499) throw new Error('DMX journal exceeds the sale pool.');
    const orders: DmxDrainSnapshot['orders'] = [];
    for (const row of rows) {
      if (row.state !== 'ready' || row.needs_attention !== 0) continue;
      const input: DmxStripeAllocationInput = JSON.parse(String(row.input_json));
      const proof = parseDmxStripeAllocation({ ...JSON.parse(String(row.proof_json)), ...input });
      if (!proof || proof.orderId !== row.order_id || row.session_id !== input.sessionId ||
        dmxAllocationOrderId(input) !== proof.orderId || proof.cardIds.length !== input.quantity) {
        throw new Error('Invalid DMX allocation journal.');
      }
      orders.push({ ...proof, sessionId: input.sessionId });
    }
    return { allocatorAddress, nextNonce: account?.nextNonce ?? null, unresolved: rows.length - orders.length, orders };
  }

  account(): { address: string; nextNonce: string | null } | null {
    const row = this.sql.exec('SELECT * FROM allocation_account WHERE singleton=1').toArray()[0];
    return row ? { address: String(row.address), nextNonce: row.next_nonce === null ? null : String(row.next_nonce) } : null;
  }

  fundingReserved(hash: string, nonce: number): boolean {
    const row = this.sql.exec('SELECT nonce, transaction_hash FROM v3_funding WHERE singleton=1').toArray()[0];
    if (!row) return false;
    if (row.transaction_hash !== hash || row.nonce !== String(nonce)) throw new Error('A different V3 transfer is already reserved.');
    return true;
  }

  reserveV3Funding(address: string, hash: string, nonce: number): void {
    this.atomic(() => {
      if (this.fundingReserved(hash, nonce)) return;
      if (this.sql.exec("SELECT 1 FROM allocation_jobs WHERE state<>'ready' OR needs_attention<>0 LIMIT 1").toArray().length) {
        throw new Error('Resolve all DMX allocation jobs before reserving V3 funding.');
      }
      const updated = this.sql.exec(`UPDATE allocation_account SET next_nonce=?
        WHERE singleton=1 AND address=? AND next_nonce=? RETURNING next_nonce`, String(nonce + 1), address, String(nonce)).toArray();
      if (updated.length !== 1) throw new Error('Allocator account or nonce changed.');
      this.sql.exec('INSERT INTO v3_funding(singleton,nonce,transaction_hash) VALUES(1,?,?)', String(nonce), hash);
    });
  }

  pinAccount(address: string): void {
    this.atomic(() => {
      const current = this.account();
      if (current?.address === address) return;
      if (current && this.sql.exec("SELECT order_id FROM allocation_jobs WHERE state='pending' AND signed_json IS NOT NULL LIMIT 1").toArray().length) {
        throw new Error('The DMX allocator has unresolved transactions.');
      }
      this.sql.exec('INSERT INTO allocation_account(singleton,address,next_nonce) VALUES(1,?,NULL) ON CONFLICT(singleton) DO UPDATE SET address=excluded.address,next_nonce=NULL', address);
    });
  }

  persistSigned(orderId: string, signed: DmxAllocationSignedTransaction, now: number): void {
    this.atomic(() => {
      const job = this.get(orderId);
      const account = this.account();
      if (!job || job.state !== 'pending' || job.signed || !account || account.address !== signed.allocatorAddress ||
        account.nextNonce !== null && account.nextNonce !== signed.nonce) throw new Error('The DMX allocation changed while signing.');
      this.sql.exec('UPDATE allocation_jobs SET signed_json=?,allocator_address=?,nonce=?,updated_at=? WHERE order_id=?',
        JSON.stringify(signed), signed.allocatorAddress, signed.nonce, now, orderId);
      this.sql.exec('UPDATE allocation_account SET next_nonce=? WHERE singleton=1', String(BigInt(signed.nonce) + 1n));
    });
  }

  checked(orderId: string, now: number): void {
    this.sql.exec('UPDATE allocation_jobs SET last_checked_at=?,updated_at=? WHERE order_id=?', now, now, orderId);
  }

  broadcast(orderId: string, now: number, accepted = false): void {
    this.sql.exec('UPDATE allocation_jobs SET last_broadcast_at=?,broadcast_accepted=max(broadcast_accepted,?),updated_at=? WHERE order_id=?',
      now, accepted ? 1 : 0, now, orderId);
  }

  error(orderId: string, message: string, now: number, failed = false, attention = false): void {
    this.sql.exec(`UPDATE allocation_jobs SET error=?,updated_at=?,state=CASE WHEN ?=1 THEN 'failed' ELSE state END,
      needs_attention=max(needs_attention,?) WHERE order_id=?`, message, now, failed ? 1 : 0, attention ? 1 : 0, orderId);
  }

  recovery(orderId: string, recovery: DmxAllocationRecovery, now: number): void {
    this.sql.exec("UPDATE allocation_jobs SET recovery_json=?,updated_at=? WHERE order_id=? AND state='pending'",
      JSON.stringify(recovery), now, orderId);
  }

  allocated(orderId: string, proof: DmxStripeAllocationProof, now: number): void {
    this.sql.exec("UPDATE allocation_jobs SET state='allocated',proof_json=?,error=NULL,recovery_json=NULL,needs_attention=0,updated_at=? WHERE order_id=? AND state='pending'",
      JSON.stringify(proof), now, orderId);
  }

  ready(orderId: string, now: number): void {
    this.sql.exec("UPDATE allocation_jobs SET state='ready',error=NULL,needs_attention=0,updated_at=? WHERE order_id=? AND state='allocated' AND proof_json IS NOT NULL", now, orderId);
  }

  outstandingFeeWei(): string {
    return this.sql.exec("SELECT signed_json FROM allocation_jobs WHERE state='pending' AND signed_json IS NOT NULL")
      .toArray().reduce((sum, row) => sum + BigInt((JSON.parse(String(row.signed_json)) as DmxAllocationSignedTransaction).maximumFeeWei), 0n).toString();
  }

  hasUnacknowledgedTransaction(): boolean {
    return this.sql.exec("SELECT order_id FROM allocation_jobs WHERE state='pending' AND signed_json IS NOT NULL AND broadcast_accepted=0 LIMIT 1")
      .toArray().length !== 0;
  }
}
