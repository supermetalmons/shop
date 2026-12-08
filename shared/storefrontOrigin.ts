export function isStorefrontOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false;
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
    return url.protocol === 'http:' || url.protocol === 'https:';
  }
  return url.protocol === 'https:' && (
    url.hostname === 'mons.shop' ||
    url.hostname === 'www.mons.shop' ||
    /^(?:candidate|[0-9a-f]{8})-mons-shop\.lil-org\.workers\.dev$/.test(url.hostname)
  );
}
