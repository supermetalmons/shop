import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { loadD1Credentials } from './d1MaintenanceRunner.ts';

type MaintenanceBinding = {
  v3Readiness(): Promise<{
    controllerAddress: string; version: string; deploymentBlock: number; deploymentBlockHash: string;
    stripeEnabled: boolean; stripeUnitAmountCents: number;
  }>;
  feeCommitments(): Promise<{
    chainId: 1; allocatorAddress: string; relayerAddress: string; observedAtMs: number;
    allocatorOutstandingFeeWei: string; relayerOutstandingFeeWei: string;
    allocatorMaximumFeeWei: string; relayerMaximumFeeWei: string; stripeEnabled: boolean; sponsorshipEnabled: boolean;
  }>;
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
      async feeCommitments() {
        const result = await call(proxy.env.DMX_MAINNET.feeCommitments());
        return {
          chainId: result.chainId, allocatorAddress: result.allocatorAddress, relayerAddress: result.relayerAddress,
          allocatorOutstandingFeeWei: result.allocatorOutstandingFeeWei, relayerOutstandingFeeWei: result.relayerOutstandingFeeWei,
          allocatorMaximumFeeWei: result.allocatorMaximumFeeWei, relayerMaximumFeeWei: result.relayerMaximumFeeWei,
          stripeEnabled: result.stripeEnabled, sponsorshipEnabled: result.sponsorshipEnabled, observedAtMs: result.observedAtMs,
        };
      },
    });
  } finally {
    await proxy.dispose();
  }
}

export function readDmxMainnetFeeCommitments() {
  return withDmxMainnetMaintenance(binding => binding.feeCommitments());
}
