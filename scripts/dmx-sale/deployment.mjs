import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { maxUint256 } from 'viem';
import { deploymentGas } from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const transactionGasCap = 16_777_216n;
export const perTxCap = 5_000_000_000_000_000n;
export const totalCap = 10_000_000_000_000_000n;

export function boundedFees(estimate, price, gasCap = transactionGasCap) {
  assert.ok(estimate <= gasCap, 'Gas estimate exceeds transaction cap');
  const fees = deploymentGas(estimate, price, maxUint256);
  const padded = BigInt(fees.gasLimit);
  const gasLimit = padded < gasCap ? padded : gasCap;
  const maximumFee = gasLimit * BigInt(fees.gasPrice);
  assert.ok(maximumFee <= perTxCap, 'Deployment exceeds the Sepolia fee ceiling');
  return {...fees, gasLimit: gasLimit.toString(), maximumFeeWei: maximumFee.toString()};
}
