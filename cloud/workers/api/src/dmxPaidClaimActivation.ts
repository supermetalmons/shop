import { DMX_CLAIM_FENCE, DMX_CLAIM_FENCE_IDS, DMX_SEPOLIA_SALE_REVOKED_AT_MS, saleSigningFenced } from '../../../../shared/ethereum/dmxSepoliaClaimFence.js';
import { EthereumApiError } from './ethereumError.js';

export type DmxPaidAllocationProof = {
  chainId: 11155111;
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
  if (normalized.chainId !== DMX_CLAIM_FENCE.chainId || normalized.collectionAddress !== DMX_CLAIM_FENCE.collection ||
    !addressPattern.test(normalized.controllerAddress) || /^0x0+$/.test(normalized.controllerAddress) ||
    normalized.controllerAddress === normalized.collectionAddress ||
    !hashPattern.test(normalized.orderId) || /^0x0+$/.test(normalized.orderId) ||
    !hashPattern.test(normalized.transactionHash) || !hashPattern.test(normalized.blockHash) ||
    !/^cs_test_[A-Za-z0-9_]{1,247}$/.test(normalized.stripeSessionId) || normalized.finalized !== true ||
    !Number.isSafeInteger(normalized.blockNumber) || normalized.blockNumber < 0 ||
    !Number.isInteger(normalized.quantity) || normalized.quantity < 1 || normalized.quantity > 15 ||
    !Array.isArray(normalized.cardIds) || normalized.cardIds.length !== normalized.quantity ||
    new Set(normalized.cardIds).size !== normalized.quantity ||
    normalized.cardIds.some(id => !Number.isInteger(id) || !reservedIds.has(id))) {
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
  const row = await db.prepare(`SELECT * FROM dmx_paid_claim_allocations
    WHERE chain_id=? AND controller_address=? AND order_id=?`)
    .bind(proof.chainId, proof.controllerAddress, proof.orderId).first<Row>();
  if (!row) return false;
  if (proofColumns.some((column, index) => row[column] !== proofValues(proof)[index])) {
    return invalid('DMX order already identifies a different allocation.');
  }
  const { results } = await db.prepare(`SELECT a.token_id,a.card_index,a.code_hash,a.credential_created_at_ms,
    c.code_hash AS current_code_hash,c.created_at_ms AS current_created_at_ms
    FROM dmx_paid_claim_activations a JOIN tarot_claim_codes c
      ON c.chain_id=a.chain_id AND c.contract_address=a.contract_address AND c.token_id=a.token_id
    WHERE a.chain_id=? AND a.controller_address=? AND a.order_id=? ORDER BY a.card_index`)
    .bind(proof.chainId, proof.controllerAddress, proof.orderId).all<Row>();
  if (results.length !== proof.quantity || results.some((activation, index) =>
    activation.card_index !== index || activation.token_id !== proof.cardIds[index] ||
    activation.code_hash !== activation.current_code_hash ||
    activation.credential_created_at_ms !== activation.current_created_at_ms)) {
    return invalid('DMX allocation has inconsistent claim credentials.');
  }
  return true;
}

export async function activateDmxPaidAllocation(db: Database, input: DmxPaidAllocationProof,
  nowMs = Date.now()): Promise<ActivationResult> {
  const proof = normalizeProof(input);
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return invalid('Invalid DMX activation time.');
  const replay = (): ActivationResult => ({ activated: 0, alreadyActivated: proof.quantity, cardIds: proof.cardIds });
  if (await existingAllocation(db, proof)) return replay();
  const { results: credentials } = await db.prepare(`SELECT token_id,code_hash,created_at_ms,revoked_at_ms
    FROM tarot_claim_codes WHERE chain_id=? AND contract_address=? AND token_id IN (${proof.cardIds.map(() => '?').join(',')})`)
    .bind(proof.chainId, proof.collectionAddress, ...proof.cardIds).all<Row>();
  const byId = new Map(credentials.map(row => [row.token_id, row]));
  if (credentials.length !== proof.quantity || proof.cardIds.some(id => {
    const row = byId.get(id);
    return !row || row.revoked_at_ms !== DMX_SEPOLIA_SALE_REVOKED_AT_MS ||
      typeof row.code_hash !== 'string' || !/^[0-9a-f]{64}$/.test(row.code_hash) ||
      typeof row.created_at_ms !== 'number' || !Number.isSafeInteger(row.created_at_ms);
  })) {
    if (await existingAllocation(db, proof)) return replay();
    return invalid('DMX allocation credentials are not in their expected sale-revoked state.');
  }
  const sameProof = proofColumns.map(column => `dmx_paid_claim_allocations.${column}=excluded.${column}`).join(' AND ');
  const statements = [db.prepare(`INSERT INTO dmx_paid_claim_allocations(${proofColumns.join(',')},activated_at_ms)
    VALUES(${Array.from({length: proofColumns.length + 1}, () => '?').join(',')})
    ON CONFLICT(chain_id,controller_address,order_id) DO UPDATE SET stripe_session_id=
      CASE WHEN ${sameProof} THEN dmx_paid_claim_allocations.stripe_session_id ELSE NULL END`)
    .bind(...proofValues(proof), nowMs)];
  for (const [index, tokenId] of proof.cardIds.entries()) {
    const credential = byId.get(tokenId)!;
    statements.push(db.prepare(`INSERT INTO dmx_paid_claim_activations(chain_id,contract_address,token_id,
      controller_address,order_id,card_index,code_hash,credential_created_at_ms,original_revoked_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(chain_id,contract_address,token_id) DO UPDATE SET code_hash=
      CASE WHEN dmx_paid_claim_activations.controller_address=excluded.controller_address
        AND dmx_paid_claim_activations.order_id=excluded.order_id AND dmx_paid_claim_activations.card_index=excluded.card_index
        AND dmx_paid_claim_activations.code_hash=excluded.code_hash
        AND dmx_paid_claim_activations.credential_created_at_ms=excluded.credential_created_at_ms
        AND dmx_paid_claim_activations.original_revoked_at_ms=excluded.original_revoked_at_ms
      THEN dmx_paid_claim_activations.code_hash ELSE NULL END`)
      .bind(proof.chainId, proof.collectionAddress, tokenId, proof.controllerAddress, proof.orderId, index,
        credential.code_hash, credential.created_at_ms, DMX_SEPOLIA_SALE_REVOKED_AT_MS));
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
  if (!saleSigningFenced(scope.chainId, scope.collectionAddress, scope.tokenId)) return null;
  const row = await db.prepare(`SELECT a.controller_address,a.order_id FROM dmx_paid_claim_activations a
    JOIN dmx_paid_claim_allocations p ON p.chain_id=a.chain_id
      AND p.controller_address=a.controller_address AND p.order_id=a.order_id
    JOIN tarot_claim_codes c ON c.chain_id=a.chain_id AND c.contract_address=a.contract_address AND c.token_id=a.token_id
    WHERE a.chain_id=? AND a.contract_address=? AND a.token_id=?
      AND p.contract_address=a.contract_address AND p.finalized=1
      AND json_extract(p.card_ids_json, '$[' || a.card_index || ']')=a.token_id
      AND c.code_hash=a.code_hash AND c.created_at_ms=a.credential_created_at_ms AND c.revoked_at_ms IS NULL
      AND (SELECT count(*) FROM dmx_paid_claim_activations all_cards
        WHERE all_cards.chain_id=p.chain_id AND all_cards.controller_address=p.controller_address
          AND all_cards.order_id=p.order_id)=p.quantity
      AND NOT EXISTS (SELECT 1 FROM dmx_retired_sepolia_deployments r
        WHERE r.chain_id=a.chain_id AND r.contract_address=a.contract_address)`)
    .bind(scope.chainId, scope.collectionAddress, scope.tokenId).first<Row>();
  if (!row) return null;
  if (typeof row.controller_address !== 'string' || !addressPattern.test(row.controller_address) ||
    typeof row.order_id !== 'string' || !hashPattern.test(row.order_id)) {
    return invalid('Invalid DMX claim activation.');
  }
  return { controllerAddress: row.controller_address, orderId: row.order_id };
}
