import { DMX_CLAIM_FENCE, DMX_CLAIM_FENCE_IDS, DMX_SEPOLIA_SALE_REVOKED_AT_MS, saleSigningFenced } from '../../../../shared/ethereum/dmxSepoliaClaimFence.js';
import { DMX_MAINNET_CLAIM_FENCE, mainnetSaleSigningFenced, mainnetSaleRevokedAtMs } from '../../../../shared/ethereum/dmxMainnetClaimFence.js';
import { EthereumApiError } from './ethereumError.js';

export type DmxPaidAllocationProof = {
  chainId: 1 | 11155111;
  collectionAddress: string;
  controllerAddress: string;
  orderId: string;
  stripeSessionId: string;
  quantity: number;
  cardIds: number[];
  transactionHash: string;
  blockNumber: number;
  blockHash: string;
  finalized: true;
};

export type DmxPaidClaimReference = { controllerAddress: string; orderId: string };
type ActivationResult = { activated: number; alreadyActivated: number; cardIds: number[] };
type Database = Pick<D1Database, 'prepare' | 'batch'>;
type Row = Record<string, string | number | null>;
const reservedIds = new Set(DMX_CLAIM_FENCE_IDS);
const boundBatch = `JOIN dmx_mainnet_claim_batches b ON b.batch_id=c.batch_id
  AND b.collection_key='dmx-mainnet-v1' AND b.chain_id=1 AND b.status='bound'
  AND b.contract_address=c.contract_address AND b.credential_count=777
  AND b.verified_at_ms IS NOT NULL AND b.bound_at_ms >= b.verified_at_ms`;

export function isDmxSaleSigningFenced(chainId: number, collectionAddress: string | null, tokenId: number): boolean {
  return saleSigningFenced(chainId, collectionAddress, tokenId) || mainnetSaleSigningFenced(chainId, collectionAddress, tokenId);
}

function allocationStore(chainId: number) {
  return chainId === 1 ? {
    allocations: 'dmx_mainnet_paid_claim_allocations', activations: 'dmx_mainnet_paid_claim_activations',
    credentials: 'dmx_mainnet_bound_claim_codes', batchJoin: boundBatch, batchMatch: 'AND c.batch_id=a.batch_id',
    retirement: '',
  } : {
    allocations: 'dmx_paid_claim_allocations', activations: 'dmx_paid_claim_activations', credentials: 'tarot_claim_codes',
    batchJoin: '', batchMatch: '', retirement: `AND NOT EXISTS (SELECT 1 FROM dmx_retired_sepolia_deployments r
      WHERE r.chain_id=a.chain_id AND r.contract_address=a.contract_address)`,
  };
}

function expectedRevocation(chainId: number, tokenId: number): number | null {
  return chainId === 1 ? mainnetSaleRevokedAtMs(tokenId)
    : chainId === 11155111 && reservedIds.has(tokenId) ? DMX_SEPOLIA_SALE_REVOKED_AT_MS : null;
}
const addressPattern = /^0x[0-9a-f]{40}$/;
const hashPattern = /^0x[0-9a-f]{64}$/;

function invalid(message: string): never {
  throw new EthereumApiError('failed-precondition', message);
}

function normalizeProof(proof: DmxPaidAllocationProof): DmxPaidAllocationProof {
  const normalized = { ...proof,
    collectionAddress: String(proof.collectionAddress).toLowerCase(),
    controllerAddress: String(proof.controllerAddress).toLowerCase(),
    orderId: String(proof.orderId).toLowerCase(),
    transactionHash: String(proof.transactionHash).toLowerCase(),
    blockHash: String(proof.blockHash).toLowerCase(),
  };
  const fence = normalized.chainId === 1 ? DMX_MAINNET_CLAIM_FENCE : DMX_CLAIM_FENCE;
  if (normalized.chainId !== fence.chainId || normalized.collectionAddress !== fence.collection ||
    !addressPattern.test(normalized.controllerAddress) || /^0x0+$/.test(normalized.controllerAddress) ||
    normalized.controllerAddress === normalized.collectionAddress ||
    !hashPattern.test(normalized.orderId) || /^0x0+$/.test(normalized.orderId) ||
    !hashPattern.test(normalized.transactionHash) || !hashPattern.test(normalized.blockHash) ||
    !(normalized.chainId === 1 ? /^cs_live_[A-Za-z0-9_]{1,247}$/ : /^cs_test_[A-Za-z0-9_]{1,247}$/).test(normalized.stripeSessionId) || normalized.finalized !== true ||
    !Number.isSafeInteger(normalized.blockNumber) || normalized.blockNumber < 0 ||
    !Number.isInteger(normalized.quantity) || normalized.quantity < 1 || normalized.quantity > 15 ||
    !Array.isArray(normalized.cardIds) || normalized.cardIds.length !== normalized.quantity ||
    new Set(normalized.cardIds).size !== normalized.quantity ||
    normalized.cardIds.some(id => !Number.isInteger(id) || expectedRevocation(normalized.chainId, id) === null)) {
    return invalid('Invalid finalized DMX paid allocation.');
  }
  return { ...normalized, cardIds: [...normalized.cardIds] };
}

function proofValues(proof: DmxPaidAllocationProof): Array<string | number> {
  return [proof.chainId, proof.collectionAddress, proof.controllerAddress, proof.orderId, proof.stripeSessionId,
    proof.quantity, JSON.stringify(proof.cardIds), proof.transactionHash, proof.blockNumber, proof.blockHash, 1];
}

const proofColumns = ['chain_id', 'contract_address', 'controller_address', 'order_id', 'stripe_session_id',
  'quantity', 'card_ids_json', 'transaction_hash', 'block_number', 'block_hash', 'finalized'] as const;

async function existingAllocation(db: Database, proof: DmxPaidAllocationProof): Promise<boolean> {
  const store = allocationStore(proof.chainId);
  const row = await db.prepare(`SELECT * FROM ${store.allocations}
    WHERE chain_id=? AND controller_address=? AND order_id=?`)
    .bind(proof.chainId, proof.controllerAddress, proof.orderId).first<Row>();
  if (!row) return false;
  if (proofColumns.some((column, index) => row[column] !== proofValues(proof)[index])) {
    return invalid('DMX order already identifies a different allocation.');
  }
  const { results } = await db.prepare(`SELECT a.token_id,a.card_index,a.code_hash,a.credential_created_at_ms,a.original_revoked_at_ms,
    c.code_hash AS current_code_hash,c.created_at_ms AS current_created_at_ms
    FROM ${store.activations} a JOIN ${store.credentials} c
      ON c.chain_id=a.chain_id AND c.contract_address=a.contract_address AND c.token_id=a.token_id ${store.batchMatch}
    ${store.batchJoin}
    WHERE a.chain_id=? AND a.controller_address=? AND a.order_id=? ORDER BY a.card_index`)
    .bind(proof.chainId, proof.controllerAddress, proof.orderId).all<Row>();
  if (results.length !== proof.quantity || results.some((activation, index) =>
    activation.card_index !== index || activation.token_id !== proof.cardIds[index] ||
    activation.code_hash !== activation.current_code_hash ||
    activation.credential_created_at_ms !== activation.current_created_at_ms ||
    activation.original_revoked_at_ms !== expectedRevocation(proof.chainId, proof.cardIds[index]))) {
    return invalid('DMX allocation has inconsistent claim credentials.');
  }
  return true;
}

export async function activateDmxPaidAllocation(db: Database, input: DmxPaidAllocationProof,
  nowMs = Date.now()): Promise<ActivationResult> {
  const proof = normalizeProof(input);
  const store = allocationStore(proof.chainId);
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return invalid('Invalid DMX activation time.');
  const replay = (): ActivationResult => ({ activated: 0, alreadyActivated: proof.quantity, cardIds: proof.cardIds });
  if (await existingAllocation(db, proof)) return replay();
  const { results: credentials } = await db.prepare(`SELECT c.token_id,c.code_hash,c.created_at_ms,c.revoked_at_ms${proof.chainId === 1 ? ',c.batch_id' : ''}
    FROM ${store.credentials} c ${store.batchJoin}
    WHERE c.chain_id=? AND c.contract_address=? AND c.token_id IN (${proof.cardIds.map(() => '?').join(',')})`)
    .bind(proof.chainId, proof.collectionAddress, ...proof.cardIds).all<Row>();
  const byId = new Map(credentials.map(row => [row.token_id, row]));
  if (credentials.length !== proof.quantity || proof.cardIds.some(id => {
    const row = byId.get(id);
    return !row || row.revoked_at_ms !== expectedRevocation(proof.chainId, id) ||
      typeof row.code_hash !== 'string' || !/^[0-9a-f]{64}$/.test(row.code_hash) ||
      typeof row.created_at_ms !== 'number' || !Number.isSafeInteger(row.created_at_ms) || row.created_at_ms < 0 ||
      proof.chainId === 1 && (typeof row.batch_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.batch_id));
  })) {
    if (await existingAllocation(db, proof)) return replay();
    return invalid('DMX allocation credentials are not in their expected sale-revoked state.');
  }
  const sameProof = proofColumns.map(column => `${store.allocations}.${column}=excluded.${column}`).join(' AND ');
  const statements = [db.prepare(`INSERT INTO ${store.allocations}(${proofColumns.join(',')},activated_at_ms)
    VALUES(${Array.from({length: proofColumns.length + 1}, () => '?').join(',')})
    ON CONFLICT(chain_id,controller_address,order_id) DO UPDATE SET stripe_session_id=
      CASE WHEN ${sameProof} THEN ${store.allocations}.stripe_session_id ELSE NULL END`)
    .bind(...proofValues(proof), nowMs)];
  for (const [index, tokenId] of proof.cardIds.entries()) {
    const credential = byId.get(tokenId)!;
    statements.push(db.prepare(`INSERT INTO ${store.activations}(chain_id,contract_address,token_id,
      controller_address,order_id,card_index,code_hash,credential_created_at_ms,original_revoked_at_ms${proof.chainId === 1 ? ',batch_id' : ''})
      VALUES(?,?,?,?,?,?,?,?,?${proof.chainId === 1 ? ',?' : ''}) ON CONFLICT(chain_id,contract_address,token_id) DO UPDATE SET code_hash=
      CASE WHEN ${store.activations}.controller_address=excluded.controller_address
        AND ${store.activations}.order_id=excluded.order_id AND ${store.activations}.card_index=excluded.card_index
        AND ${store.activations}.code_hash=excluded.code_hash
        AND ${store.activations}.credential_created_at_ms=excluded.credential_created_at_ms
        AND ${store.activations}.original_revoked_at_ms=excluded.original_revoked_at_ms
        ${proof.chainId === 1 ? `AND ${store.activations}.batch_id=excluded.batch_id` : ''}
      THEN ${store.activations}.code_hash ELSE NULL END`)
      .bind(proof.chainId, proof.collectionAddress, tokenId, proof.controllerAddress, proof.orderId, index,
        credential.code_hash, credential.created_at_ms, expectedRevocation(proof.chainId, tokenId),
        ...(proof.chainId === 1 ? [credential.batch_id] : [])));
  }
  try {
    const results = await db.batch(statements);
    if (results.length !== statements.length || results.some(result => !result.success)) {
      return invalid('DMX claim activation did not complete.');
    }
  } catch (error) {
    if (await existingAllocation(db, proof)) return replay();
    throw error;
  }
  if (!await existingAllocation(db, proof)) return invalid('DMX claim activation is missing.');
  return { activated: proof.quantity, alreadyActivated: 0, cardIds: proof.cardIds };
}

export async function readDmxPaidClaimActivation(db: Pick<D1Database, 'prepare'>, scope: {
  chainId: number; collectionAddress: string; tokenId: number;
}): Promise<DmxPaidClaimReference | null> {
  if (!isDmxSaleSigningFenced(scope.chainId, scope.collectionAddress, scope.tokenId)) return null;
  const store = allocationStore(scope.chainId);
  const row = await db.prepare(`SELECT a.controller_address,a.order_id FROM ${store.activations} a
    JOIN ${store.allocations} p ON p.chain_id=a.chain_id
      AND p.controller_address=a.controller_address AND p.order_id=a.order_id
    JOIN ${store.credentials} c ON c.chain_id=a.chain_id AND c.contract_address=a.contract_address AND c.token_id=a.token_id ${store.batchMatch}
    ${store.batchJoin}
    WHERE a.chain_id=? AND a.contract_address=? AND a.token_id=?
      AND p.contract_address=a.contract_address AND p.finalized=1
      AND json_extract(p.card_ids_json, '$[' || a.card_index || ']')=a.token_id
      AND c.code_hash=a.code_hash AND c.created_at_ms=a.credential_created_at_ms AND c.revoked_at_ms IS NULL
      AND (SELECT count(*) FROM ${store.activations} all_cards
        WHERE all_cards.chain_id=p.chain_id AND all_cards.controller_address=p.controller_address
          AND all_cards.order_id=p.order_id)=p.quantity
      AND a.original_revoked_at_ms=? ${store.retirement}`)
    .bind(scope.chainId, scope.collectionAddress, scope.tokenId, expectedRevocation(scope.chainId, scope.tokenId)).first<Row>();
  if (!row) return null;
  if (typeof row.controller_address !== 'string' || !addressPattern.test(row.controller_address) ||
    typeof row.order_id !== 'string' || !hashPattern.test(row.order_id)) {
    return invalid('Invalid DMX claim activation.');
  }
  return { controllerAddress: row.controller_address, orderId: row.order_id };
}
