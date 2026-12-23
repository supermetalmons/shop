import { route } from './route.ts';

export function validatedRoute<Path extends `/${string}`, Request, Response extends object>(
  path: Path,
  decode: (value: unknown, request: Request) => Response | null,
  timeoutMs?: number,
) {
  return { ...route<Request, Response>()(path, timeoutMs), decode };
}
