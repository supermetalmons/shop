export function shipStationRateCarrier(value: unknown): 'usps' | 'dhl' | undefined {
  const code = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (code === 'usps' || code === 'usps_walleted' || code === 'stamps_com' || code === 'endicia') return 'usps';
  if (code.startsWith('dhl_') || code === 'deutsche_post_dhl') return 'dhl';
  return undefined;
}
