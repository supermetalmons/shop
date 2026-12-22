export function deploymentRegistryFixture(
  drops: unknown,
  receiptPools: Record<string, unknown> = {},
): string {
  return `${JSON.stringify({ drops, tombstones: {}, receiptPools }, null, 2)}\n`;
}
