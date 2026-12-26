export type ApiRoute<Path extends string, Request, Response> = {
  readonly path: Path;
  readonly timeoutMs: number;
  readonly decode: (value: unknown, request: Request) => Response | null;
};

export function validatedRoute<Path extends `/${string}`, Request, Response extends object>(
  path: Path,
  decode: (value: unknown, request: Request) => Response | null,
  timeoutMs = 20_000,
): ApiRoute<Path, Request, Response> {
  return { path, timeoutMs, decode };
}
