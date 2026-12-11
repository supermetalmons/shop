import type { DurableObjectNamespace as HarnessNamespace } from '@cloudflare/workers-types';

export type ApiHarnessEnv<Bindings = Env> = Bindings & {
  [Name in keyof Bindings as Bindings[Name] extends DurableObjectNamespace ? Name : never]: HarnessNamespace;
};
