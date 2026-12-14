const MAX_SESSION_RESPONSE_BYTES = 8192;

export async function readSessionJson(response: Response, invalidResponse: () => Error): Promise<unknown> {
  const contentLength = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_SESSION_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw invalidResponse();
  }
  if (!response.body) throw invalidResponse();
  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_SESSION_RESPONSE_BYTES);
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > bytes.length) {
      await reader.cancel().catch(() => undefined);
      throw invalidResponse();
    }
    bytes.set(value, size);
    size += value.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
  } catch {
    throw invalidResponse();
  }
}
