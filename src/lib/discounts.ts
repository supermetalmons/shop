import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import checksums from 'virtual:discount-proof-checksums';
import { discountProofFiles, discountProofRoot, isDiscountProof } from '../../shared/discountProofs';
import { raceWithSignal } from '../../shared/raceWithSignal';
import { getFrontendDrop } from '../config/deployment';
import { abortScope } from './abortScope';

type Proofs = Record<string, string[]>;

const buckets = new Map<string, Promise<Proofs>>();

async function fetchProofs(path: string, root: string, bucket: number): Promise<Proofs> {
  const scope = abortScope([], 10_000);
  try {
    const { signal } = scope;
    const response = await raceWithSignal(fetch('/' + path, { credentials: 'omit', cache: 'no-cache', signal }), signal);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await raceWithSignal(response.text(), signal);
    if (bytesToHex(sha256(body)) !== checksums[root]?.[bucket]) {
      throw new Error('Discount proof checksum mismatch');
    }
    const data = JSON.parse(body);
    if (data?.root !== root || data.bucket !== bucket || !data.proofs || typeof data.proofs !== 'object' || Array.isArray(data.proofs)) {
      throw new Error('Unexpected discount proof dataset');
    }
    for (const [address, proof] of Object.entries(data.proofs)) {
      if (!isDiscountProof(proof) || discountProofFiles.bucketFor(address) !== bucket || discountProofRoot(address, proof) !== root) {
        throw new Error('Invalid discount proof entry');
      }
    }
    return data.proofs;
  } finally {
    scope.dispose();
  }
}

async function resolveProof(dropId: string, address: string): Promise<string[] | null> {
  const drop = getFrontendDrop(dropId);
  if (!drop) throw new Error('Missing discount configuration');
  const bucket = discountProofFiles.bucketFor(address);
  const root = drop.discountMerkleRoot.trim().toLowerCase();
  const path = discountProofFiles.path(drop.dropFamily.trim().toLowerCase(), root, bucket);
  let request = buckets.get(path);
  if (!request) {
    request = fetchProofs(path, root, bucket).catch(error => {
      buckets.delete(path);
      throw error;
    });
    buckets.set(path, request);
  }
  const proofs = await request;
  return Object.hasOwn(proofs, address) ? proofs[address] : null;
}

export async function isDiscountListed(dropId: string, address: string): Promise<boolean> {
  return (await resolveProof(dropId, address)) !== null;
}

export async function getDiscountProof(dropId: string, address: string): Promise<Uint8Array[] | null> {
  const proof = await resolveProof(dropId, address);
  return proof?.map(node => hexToBytes(node)) ?? null;
}
