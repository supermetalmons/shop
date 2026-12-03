import type { ProfileAddress } from '../../../../shared/contracts.js';
import { parseProfileAddress, type D1ProfileAddress } from '../../../../shared/profileD1.js';
import { saveProfileAddress } from './profilePersistence.js';

function profileStorage(chainId: number) {
  if (chainId === 11155111) return { profileTable: 'ethereum_profiles' as const,
    addressTable: 'ethereum_profile_addresses', identity: 'wallet = ?', scope: [] };
  if (chainId !== 1 && chainId !== 31337) throw new Error('Unsupported Ethereum profile network.');
  return { profileTable: 'ethereum_network_profiles' as const,
    addressTable: 'ethereum_network_profile_addresses', identity: 'chain_id = ? AND wallet = ?', scope: [chainId] };
}

function parseAddressRow(row: Record<string, unknown>): ProfileAddress {
  if (typeof row.address_json !== 'string') throw new Error('Profile address is invalid.');
  const address = parseProfileAddress(JSON.parse(row.address_json));
  if (address.id !== row.address_id) throw new Error('Profile address identity is invalid.');
  return address;
}

export async function loadEthereumProfileAddress(
  db: D1Database,
  chainId: number,
  wallet: string,
  id: string,
  signal?: AbortSignal,
): Promise<ProfileAddress | null> {
  signal?.throwIfAborted();
  const storage = profileStorage(chainId);
  const row = await db.prepare(`SELECT address_id, address_json FROM ${storage.addressTable}
    WHERE ${storage.identity} AND address_id = ?`).bind(...storage.scope, wallet, id).first<Record<string, unknown>>();
  return row ? parseAddressRow(row) : null;
}

export function saveEthereumProfileAddress(
  db: D1Database,
  chainId: number,
  address: D1ProfileAddress,
  signal?: AbortSignal,
): Promise<ProfileAddress> {
  const storage = profileStorage(chainId);
  return saveProfileAddress(db, address, {
    profileTable: storage.profileTable, chainId,
    insertAddress: (database, value) => database.prepare(`INSERT INTO ${storage.addressTable}
      (${storage.scope.length ? 'chain_id, ' : ''}wallet, address_id, address_json, created_at_ms)
      VALUES (${storage.scope.length ? '?, ' : ''}?, ?, ?, ?)`)
      .bind(...storage.scope, value.wallet, value.id, JSON.stringify(parseProfileAddress(value)), value.createdAtMs),
  }, signal);
}

export async function loadEthereumProfile(
  db: D1Database,
  chainId: number,
  wallet: string,
  signal?: AbortSignal,
): Promise<{ wallet: string; email?: string; addresses: ProfileAddress[] }> {
  signal?.throwIfAborted();
  const storage = profileStorage(chainId);
  const [profile, addresses] = await Promise.all([
    db.prepare(`SELECT email FROM ${storage.profileTable} WHERE ${storage.identity}`)
      .bind(...storage.scope, wallet).first<{ email: unknown }>(),
    db.prepare(`SELECT address_id, address_json FROM ${storage.addressTable}
      WHERE ${storage.identity} ORDER BY created_at_ms DESC LIMIT 100`).bind(...storage.scope, wallet).all<Record<string, unknown>>(),
  ]);
  const email = profile?.email;
  if (email != null && (typeof email !== 'string' || email.length > 254)) throw new Error('Profile email is invalid.');
  return { wallet, ...(email ? { email } : {}), addresses: addresses.results.map(parseAddressRow) };
}
