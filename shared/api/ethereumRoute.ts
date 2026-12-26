import { validatedRoute, type ApiRoute } from './validatedRoute.ts';

export type EthereumRoute<Request, Result> = ApiRoute<string, Request, Result> & { readonly method: 'GET' | 'POST' };

export function ethereumRoute<Method extends 'GET' | 'POST', Path extends `/ethereum/${string}`, Request, Result extends object>(
  method: Method, path: Path, decode: (value: unknown, request: Request) => Result | null,
) {
  return { ...validatedRoute(path, decode, 30_000), method };
}
