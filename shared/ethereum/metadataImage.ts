export function isEthereumHtmlMedia(image: unknown, animationUrl: unknown): animationUrl is string {
  const poster = typeof image === 'string' && /^(https:\/\/cdn\.lil\.org\/nft\/111k\/html\/)([1-9]\d{0,5})\.png$/.exec(image);
  return !!poster && (animationUrl === `${poster[1]}${poster[2]}.html` || animationUrl === `${poster[1]}clean/${poster[2]}.html`);
}

export function isEthereumMetadataImage(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (/^data:image\/svg\+xml(?:;base64)?,/.test(value)) return true;
  if (!/^https:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}
