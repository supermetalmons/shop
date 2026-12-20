const WEEK_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export function getBuildInfo(doc = globalThis.document): string {
  const buildUnixSeconds = Number(doc?.querySelector<HTMLMetaElement>('meta[name="build-time"]')?.content);
  const date = new Date(buildUnixSeconds * 1000);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= 0) return 'local dev';

  const day = WEEK_DAYS[date.getDay()];
  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');
  return `build ${day} ${hours}:${minutes}`;
}
