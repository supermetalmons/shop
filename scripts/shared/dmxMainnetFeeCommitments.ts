import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import type { DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS } from '../../shared/ethereum/dmxStripe.ts';
import { loadD1Credentials } from './d1MaintenanceRunner.ts';

type MaintenanceBinding = {
  v3Readiness(): Promise<{
    controllerAddress: string; version: string; deploymentBlock: number; deploymentBlockHash: string;
    stripeEnabled: boolean; stripeUnitAmountCents: number;
  }>;
  stagedCheckoutReadiness(): Promise<{ ready: true } | { ready: false; reason: 'funding' | 'fees' | 'unavailable' }>;
  feeCommitments(): Promise<{
    chainId: 1; allocatorAddress: string; relayerAddress: string; observedAtMs: number;
    allocatorOutstandingFeeWei: string; relayerOutstandingFeeWei: string;
    allocatorMaximumFeeWei: string; relayerMaximumFeeWei: string; stripeEnabled: boolean; sponsorshipEnabled: boolean;
  }>;
  checkStagedCheckout(input: { sessionId: string; operationId: string; subject: string; action: 'inspect' | 'expire' }): Promise<
    { ok: false; reason: string } |
    { ok: true; status: 'open' | 'expired'; paymentStatus: 'unpaid'; unitAmountCents: typeof DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS; automaticTax: true;
      returnVerified: true; shippingVerified: true }
  >;
};

async function call<T>(operation: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DMX maintenance timed out. Inspect the same operation before retrying.')), 60_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function withDmxMainnetMaintenance<T>(run: (binding: MaintenanceBinding) => Promise<T>): Promise<T> {
  loadD1Credentials();
  const proxy = await getPlatformProxy<{ DMX_MAINNET: MaintenanceBinding }>({
    configPath: fileURLToPath(new URL('../ops/dmx-mainnet-maintenance.wrangler.jsonc', import.meta.url)),
    envFiles: [], persist: false, remoteBindings: true,
  });
  try {
    return await run({
      async v3Readiness() {
        const {controllerAddress,version,deploymentBlock,deploymentBlockHash,stripeEnabled,stripeUnitAmountCents} =
          await call(proxy.env.DMX_MAINNET.v3Readiness());
        return {controllerAddress,version,deploymentBlock,deploymentBlockHash,stripeEnabled,stripeUnitAmountCents};
      },
      async stagedCheckoutReadiness() {
        const result = await call(proxy.env.DMX_MAINNET.stagedCheckoutReadiness());
        if (result.ready === true) return {ready: true};
        if (result.ready === false && ['funding', 'fees', 'unavailable'].includes(result.reason)) {
          return {ready: false, reason: result.reason};
        }
        throw new Error('Invalid staged checkout readiness');
      },
      async feeCommitments() {
        const result = await call(proxy.env.DMX_MAINNET.feeCommitments());
        return {
          chainId: result.chainId, allocatorAddress: result.allocatorAddress, relayerAddress: result.relayerAddress,
          allocatorOutstandingFeeWei: result.allocatorOutstandingFeeWei, relayerOutstandingFeeWei: result.relayerOutstandingFeeWei,
          allocatorMaximumFeeWei: result.allocatorMaximumFeeWei, relayerMaximumFeeWei: result.relayerMaximumFeeWei,
          stripeEnabled: result.stripeEnabled, sponsorshipEnabled: result.sponsorshipEnabled, observedAtMs: result.observedAtMs,
        };
      },
      async checkStagedCheckout(input) {
        const result = await call(proxy.env.DMX_MAINNET.checkStagedCheckout(input));
        if (!result.ok) return {ok: false, reason: result.reason};
        return {ok: true, status: result.status, paymentStatus: result.paymentStatus, unitAmountCents: result.unitAmountCents,
          automaticTax: result.automaticTax, returnVerified: result.returnVerified, shippingVerified: result.shippingVerified};
      },
    });
  } finally {
    await proxy.dispose();
  }
}

export function readDmxMainnetFeeCommitments() {
  return withDmxMainnetMaintenance(binding => binding.feeCommitments());
}
