const REVEAL_MEDIA_ORIGINS = ['https://mons.shop', 'https://vvv.so', 'https://www.vvv.so'] as const;

export function requireRevealHtmlHeaderExposure(headers: Headers): void {
  const exposed = (headers.get('Access-Control-Expose-Headers') ?? '').toLowerCase().split(',').map(name => name.trim());
  if (exposed.includes('*')) return;
  for (const name of ['Content-Security-Policy', 'X-Frame-Options']) {
    if (headers.has(name) && !exposed.includes(name.toLowerCase())) {
      throw new Error(`Release HTML must expose ${name} to the artwork viewer.`);
    }
  }
}

export function requireRevealHtmlFrame(headers: Headers, url: string, origin: string): void {
  const parent = new URL(origin);
  const matches = (source: string) => {
    if (source === "'self'") return new URL(url).origin === origin;
    if (source === '*' || source === 'https:') return true;
    const host = /^(?:https:\/\/)?(\*|(?:\*\.)?[a-z0-9.-]+)(?::443|:\*)?\/?$/.exec(source)?.[1];
    return host?.startsWith('*.') ? parent.hostname.endsWith(host.slice(1)) : host === '*' || host === parent.hostname;
  };
  let hasFrameAncestors = false;
  for (const policy of (headers.get('Content-Security-Policy') ?? '').toLowerCase().split(',')) {
    const ancestors = policy.split(';').map(value => value.trim()).find(value => /^frame-ancestors(?:\s|$)/.test(value));
    if (!ancestors) continue;
    hasFrameAncestors = true;
    if (!ancestors.split(/\s+/).slice(1).some(matches)) {
      throw new Error('Release HTML frame-ancestors must allow inline display on ' + origin + '.');
    }
  }
  const frameOptions = headers.get('X-Frame-Options') ?? '';
  if (/^attachment\b/i.test(headers.get('Content-Disposition') ?? '') ||
    !hasFrameAncestors && frameOptions.split(',').some(value => /^(?:deny|sameorigin)$/i.test(value.trim()))) {
    throw new Error('Release HTML must allow inline display on holder sites.');
  }
}

export async function checkRevealMedia(url: string, mimeTypes: readonly string[], fetchSource: typeof fetch = fetch): Promise<void> {
  const methods = mimeTypes.includes('text/html') ? ['HEAD', 'GET'] : ['GET'];
  for (const origin of REVEAL_MEDIA_ORIGINS) for (const method of methods) {
    let response: Response;
    try {
      response = await fetchSource(url, { method, redirect: 'manual', signal: AbortSignal.timeout(15_000),
        headers: { Origin: origin, ...(method === 'GET' && { Range: 'bytes=0-32' }) } });
    } catch {
      throw new Error('Release media request failed.');
    }
    try {
      const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      const cors = response.headers.get('access-control-allow-origin');
      const ok = response.status === 200 || method === 'GET' && response.status === 206;
      if (!ok || !mimeTypes.includes(mime) || (cors !== '*' && cors !== origin)) {
        throw new Error('Release media failed its status, type or CORS check.');
      }
      if (mime === 'text/html') {
        requireRevealHtmlFrame(response.headers, url, origin);
        if (method === 'HEAD') requireRevealHtmlHeaderExposure(response.headers);
      }
      if (method === 'HEAD') continue;
      if (!response.body) throw new Error('Release media returned no data.');
      const reader = response.body.getReader();
      try {
        const chunk = await reader.read().catch(() => undefined);
        if (!chunk?.value?.byteLength) throw new Error('Release media returned no readable data.');
      } finally {
        reader.releaseLock();
      }
    } finally { await response.body?.cancel().catch(() => undefined); }
  }
}
