import {
  NOTIFICATION_EMAIL_MAX_JOB_BYTES,
  isNotificationEmailJobV1,
  type NotificationEmailJobV1,
} from '../../../../shared/notificationEmailJob.js';
import {
  NOTIFICATION_ENQUEUE_PATH,
  NOTIFICATION_ENQUEUE_SIGNATURE_HEADER,
  NOTIFICATION_ENQUEUE_TIMESTAMP_HEADER,
  verifyNotificationEnqueueRequest,
} from '../../../../shared/notificationEnqueueAuth.js';
import { isRequestCancellationError, readBoundedRequestText } from './boundedRequest.js';
import { jsonResponse } from './httpResponse.js';
type NotificationEnqueueDependencies = {
  nowMs: () => number;
  log: (entry: Record<string, unknown>) => void;
};

const defaultDependencies: NotificationEnqueueDependencies = {
  nowMs: () => Date.now(),
  log: (entry) => console.log(entry),
};

function response(status: number, body: Record<string, unknown>): Response {
  return jsonResponse(body, status);
}

async function cancelBody(request: Request): Promise<void> {
  try {
    await request.body?.cancel();
  } catch {}
}

export async function handleNotificationEnqueue(
  request: Request,
  env: Pick<Env, 'NOTIFICATION_EMAIL_QUEUE' | 'NOTIFICATION_ENQUEUE_SECRET'>,
  overrides: Partial<NotificationEnqueueDependencies> = {},
): Promise<Response> {
  if (request.method !== 'POST') {
    await cancelBody(request);
    return response(405, { ok: false, error: 'method-not-allowed' });
  }
  if (String(request.headers.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    await cancelBody(request);
    return response(415, { ok: false, error: 'unsupported-media-type' });
  }
  const secret = typeof env.NOTIFICATION_ENQUEUE_SECRET === 'string' ? env.NOTIFICATION_ENQUEUE_SECRET : '';
  if (!secret) {
    await cancelBody(request);
    return response(503, { ok: false, error: 'enqueue-unavailable' });
  }
  let body: string;
  try {
    body = await readBoundedRequestText(request, {
      maxBytes: NOTIFICATION_EMAIL_MAX_JOB_BYTES,
      signal: request.signal,
      createError: (failure) => new Error(failure),
    });
  } catch (error) {
    if (isRequestCancellationError(request, error)) throw error;
    return response(400, { ok: false, error: 'invalid-request' });
  }
  const dependencies = { ...defaultDependencies, ...overrides };
  const authenticated = await verifyNotificationEnqueueRequest({
    secret,
    timestamp: request.headers.get(NOTIFICATION_ENQUEUE_TIMESTAMP_HEADER),
    signature: request.headers.get(NOTIFICATION_ENQUEUE_SIGNATURE_HEADER),
    method: request.method,
    pathname: new URL(request.url).pathname,
    body,
    nowMs: dependencies.nowMs(),
  });
  if (!authenticated) return response(401, { ok: false, error: 'unauthorized' });
  let job: NotificationEmailJobV1;
  try {
    const value: unknown = JSON.parse(body);
    if (!isNotificationEmailJobV1(value)) throw new Error('invalid-job');
    job = value;
  } catch {
    return response(400, { ok: false, error: 'invalid-request' });
  }
  try {
    await env.NOTIFICATION_EMAIL_QUEUE.send(job, { contentType: 'json' });
  } catch (error) {
    dependencies.log({
      event: 'notification_email_enqueue_failed',
      jobId: job.jobId,
      kind: job.kind,
      recipientCount: job.recipients.length,
      ...job.context,
      error: error instanceof Error ? { name: error.name, message: error.message } : { name: 'UnknownError' },
    });
    return response(503, { ok: false, error: 'enqueue-unavailable' });
  }
  dependencies.log({
    event: 'notification_email_enqueued',
    jobId: job.jobId,
    kind: job.kind,
    recipientCount: job.recipients.length,
    ...job.context,
  });
  return response(202, { queued: true });
}

export { NOTIFICATION_ENQUEUE_PATH };
