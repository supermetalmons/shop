import { createHash } from 'node:crypto';
import { createWorkerTransactionSigner } from './signer.ts';

export type WorkerTransactionBatchSignerConfig = {
  messagesBase64: string[];
  authority: string;
  signerBinding: string;
  tokenHash: string;
  expiresAt: number;
};

export function workerBatchManifestSha256(messagesBase64: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(messagesBase64)).digest('hex');
}

export function createWorkerTransactionBatchSigner(config: WorkerTransactionBatchSignerConfig, dependencies: { now?: () => number } = {}) {
  if (!Array.isArray(config.messagesBase64) || config.messagesBase64.length < 1 || config.messagesBase64.length > 64 ||
    new Set(config.messagesBase64).size !== config.messagesBase64.length) throw new Error('Batch must contain 1–64 distinct fixed messages.');
  const messages = [...config.messagesBase64];
  const manifestSha256 = workerBatchManifestSha256(messages);
  const signers = messages.map(messageBase64 => createWorkerTransactionSigner({ ...config, messageBase64 }, dependencies));
  return {
    async fetch(request: Request, env: Record<string, string>): Promise<Response> {
      const headers = { 'Cache-Control': 'no-store', 'X-Worker-Transaction-Message-Sha256': manifestSha256 };
      const signatures: string[] = [];
      for (const signer of signers) {
        const response = await signer.fetch(request.clone(), env);
        if (!response.ok) return new Response(response.body, { status: response.status, headers });
        const result = await response.json() as { signature: string };
        signatures.push(result.signature);
      }
      return Response.json({ signatures }, { headers });
    },
  };
}
