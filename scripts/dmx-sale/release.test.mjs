import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getContractAddress, keccak256 } from 'viem';
import { boundedFees, transactionGasCap } from './deployment.mjs';
import { validateRaw } from './release.mjs';

test('a release signature binds nonce, destination, exact payload, fees, Sepolia and the admin', async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const admin = wallet.address.toLowerCase();
  const nonce = 10;
  const plan = {admin, address: getContractAddress({from: admin, nonce: BigInt(nonce)}).toLowerCase(), nonce};
  const to = '0x' + 'a'.repeat(40);
  const data = '0xabcd';
  const tx = {type: 'legacy', gas: 30_000n, gasPrice: 1_000n, value: 0n, chainId: 11155111, nonce, data, to};
  const step = {nonce, to, dataHash: keccak256(data), gasLimit: '30000', gasPrice: '1000', maximumFeeWei: '30000000'};
  const raw = await wallet.signTransaction(tx);
  await validateRaw(raw, plan, step);
  for (const mutation of [{nonce: nonce + 1}, {to: null}, {chainId: 1}, {data: '0x03'}, {gas: 100_000n}, {gasPrice: 2_000n}, {value: 1n}]) {
    await assert.rejects(validateRaw(await wallet.signTransaction({...tx, ...mutation}), plan, step));
  }
});

test('deployment quotes fit transaction gas and authorized fee ceilings', () => {
  const fees = boundedFees(16_600_000n, 100n);
  assert.equal(BigInt(fees.gasLimit), transactionGasCap);
  assert.equal(BigInt(fees.maximumFeeWei), transactionGasCap * BigInt(fees.gasPrice));
  assert.throws(() => boundedFees(transactionGasCap + 1n, 100n));
  assert.throws(() => boundedFees(10_000_000n, 10_000_000_000n));
});
