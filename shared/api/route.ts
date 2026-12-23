export type ApiRoute<Path extends string, Request, Response> = {
  readonly path: Path;
  readonly timeoutMs: number;
  readonly types?: { request: Request; response: Response };
};

export function route<Request, Response>() {
  return <Path extends `/${string}`>(path: Path, timeoutMs = 20_000): ApiRoute<Path, Request, Response> =>
    ({ path, timeoutMs });
}
