import assert from 'node:assert/strict';
import test from 'node:test';
import { PASSKEY_SAFE_PROFILE } from '../../../../shared/passkeySafe.ts';
import { handlePasskeyRequest } from '../src/passkeyRoutes.ts';

const holder = '0x' + '11'.repeat(20);
const other = '0x' + '22'.repeat(20);
const body = { code: '10000000-0000-4000-8000-000000000001', tokenId: 6, testnet: true,
  expectedCollection: other, expectedWallet: holder, requestId: '20000000-0000-4000-8000-000000000002' };

for (const aware of [true, false]) test(`NFC claim intake separates this request's refusal from prior admission (aware=${aware})`, async () => {
  let sessionValid = true;
  const env = {
    ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS:other, PASSKEY_SAFE_SPONSOR: {}, ETHEREUM_SEPOLIA_PASSKEYS_ENABLED: 'true',
    TAROT_ACCESS_IP_RATE_LIMITER: { limit: async () => ({ success: true }) },
    OPS_DB: { prepare(sql: string) {
      assert.match(sql, /passkey_sessions/, 'A refused request reached NFT or sponsor state');
      return { bind: () => ({ first: async () => sessionValid ? { address: holder, deployment_profile: PASSKEY_SAFE_PROFILE } : null }) };
    } },
  };
  const request = async (json: unknown, origin = 'https://mons.shop') => {
    const input = new Request('https://mons.shop/api/passkeys/claim', { method: 'POST', body: JSON.stringify(json), headers: {
      Origin: origin, 'X-Mons-CSRF': '1', 'CF-Connecting-IP': '192.0.2.1', 'Content-Type': 'application/json',
      Cookie: '__Host-mons_passkey=' + 'x'.repeat(43), ...(aware ? { 'X-Mons-Claim-Intake': '1' } : {}),
    } });
    const result = await handlePasskeyRequest({ env, request: input, dependencies: { providerFetch: fetch }, metrics: {} } as unknown as Parameters<typeof handlePasskeyRequest>[0], 'claim');
    return { status: result.status, details: ((await result.json()) as { error: { details?: object } }).error.details };
  };
  const marker = aware ? { claimAccepted: false, requestNotDispatched: true } : undefined;
  assert.deepEqual(await request({ ...body, tokenId: 'unknown' }), { status: 400, details: marker });
  assert.deepEqual(await request(body, 'https://invalid.example'), { status: 403, details: marker });
  assert.deepEqual(await request({ ...body, expectedWallet: other }), { status: 409, details: { ...marker, kind: 'passkey-wallet-changed' } });
  assert.deepEqual(await request({...body,expectedCollection:undefined}), {status:400, details:marker});
  assert.deepEqual(await request({...body,expectedCollection:holder}), {status:409, details:{kind:'passkey-collection-changed',claimAccepted:false,requestNotDispatched:true}});
  sessionValid = false;
  assert.deepEqual(await request(body), { status: 401, details: aware ? { ...marker, kind: 'passkey-session-required' } : undefined });
});
