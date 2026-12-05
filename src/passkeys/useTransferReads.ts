import { useEffect, useRef, useState } from 'react';
import { passkeyApi, PasskeyError, type PasskeyWallet, type TransferState, type TransferTicket } from './client';

type Events = {
  discovered: (tickets: TransferTicket[]) => void;
  observed: (status: TransferState, ticket: TransferTicket) => void;
  missing: (ticket: TransferTicket) => void;
  expired: () => void;
};
type Read = { at: number; delay: number; state: string; failed?: boolean };
const initialRead = (): Read => ({ at: 0, delay: 5_000, state: '' });
const readsPerMinute = 20;

export function useTransferReads(wallet: PasskeyWallet, tickets: TransferTicket[], revision: number, events: Events) {
  const latest = useRef({ tickets, events, revision });
  latest.current = { tickets, events, revision };
  const wake = useRef<() => void>(undefined);
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => {
    const controller = new AbortController();
    const reads = new Map<string, Read>();
    const list = initialRead();
    const starts: number[] = [];
    let cursor: string | undefined;
    let retryAt = 0;
    let busy = false;
    let currentRevision = latest.current.revision;
    let timer: ReturnType<typeof setTimeout>;
    let channel: BroadcastChannel | undefined;
    const trimStarts = (now: number) => {
      while (starts.length && starts[0] <= now - 60_000) starts.shift();
    };
    try {
      channel = new window.BroadcastChannel('mons.shop.passkey.transfer-reads');
      channel.onmessage = ({data}) => {
        if (data === 'read') {
          const now = Date.now();
          trimStarts(now);
          starts.push(now);
        }
        else if (Number.isSafeInteger(data)) retryAt = Math.max(retryAt, data);
      };
    } catch {}
    const report = (id: string, message: string) => setErrors(previous =>
      (previous[id] ?? '') === message ? previous : { ...previous, [id]: message });
    const poll = async () => {
      clearTimeout(timer);
      if (controller.signal.aborted || busy || document.visibilityState === 'hidden') return;
      if (currentRevision !== latest.current.revision) {
        currentRevision = latest.current.revision;
        if (!list.failed) list.at = 0;
      }
      let job = list;
      let ticket: TransferTicket | undefined;
      for (const candidate of latest.current.tickets) {
        let read = reads.get(candidate.operationId);
        if (!read) { read = initialRead(); reads.set(candidate.operationId, read); }
        if (read.at < job.at) { job = read; ticket = candidate; }
      }
      const now = Date.now();
      trimStarts(now);
      const at = Math.max(job.at, retryAt, starts.length >= readsPerMinute ? starts[starts.length - readsPerMinute] + 60_000 : 0);
      if (!Number.isFinite(at)) return;
      if (at > now) { timer = setTimeout(() => void poll(), Math.min(at - now, 2_147_483_647)); return; }
      busy = true;
      starts.push(now);
      channel?.postMessage('read');
      const id = ticket?.operationId ?? '';
      try {
        if (ticket) {
          const result = await passkeyApi.status(id, wallet, controller.signal);
          if (controller.signal.aborted) return;
          const state = result.state + ':' + result.transactionHash;
          job.delay = state === job.state ? Math.min(job.delay * 2, 30_000) : 5_000;
          job.state = state;
          job.at = result.state === 'confirmed' || result.state === 'failed' ? Infinity : Date.now() + job.delay;
          latest.current.events.observed(result, ticket);
        } else {
          const page = await passkeyApi.openTransfers(wallet, controller.signal, cursor);
          if (controller.signal.aborted) return;
          if (page.tickets.length) latest.current.events.discovered(page.tickets);
          cursor = page.nextCursor ?? undefined;
          list.delay = 5_000;
          list.at = Date.now() + (cursor ? 0 : 30_000);
        }
        job.failed = false;
        report(id, '');
      } catch (error) {
        if (controller.signal.aborted) return;
        job.failed = true;
        if (error instanceof PasskeyError && error.needsSignIn) {
          controller.abort();
          latest.current.events.expired();
        } else if (error instanceof PasskeyError && error.status === 404 && (!ticket || error.kind === 'passkey-transfer-not-found')) {
          job.at = ticket ? Infinity : Date.now() + 60_000;
          if (ticket) latest.current.events.missing(ticket);
          else report(id, '');
        } else {
          job.delay = Math.min(job.delay * 2, 60_000);
          const hint = error instanceof PasskeyError ? error.retryAfterMs ?? (error.status === 429 ? 60_000 : 0) : 0;
          job.at = Date.now() + Math.max(job.delay, hint);
          if (error instanceof PasskeyError && error.status === 429) {
            retryAt = Math.max(retryAt, job.at);
            channel?.postMessage(retryAt);
          }
          report(id, ticket ? 'Couldn’t check this transfer. Checking again shortly.' : 'Couldn’t load pending transfers. Checking again shortly.');
        }
      } finally { busy = false; void poll(); }
    };
    const foreground = () => {
      if (document.visibilityState !== 'hidden') {
        if (!list.failed) list.at = 0;
        for (const job of reads.values()) if (!job.failed && Number.isFinite(job.at)) job.at = Math.min(job.at, Date.now());
      }
      void poll();
    };
    wake.current = poll;
    void poll();
    window.addEventListener('focus', foreground);
    document.addEventListener('visibilitychange', foreground);
    return () => {
      controller.abort();
      clearTimeout(timer);
      channel?.close();
      wake.current = undefined;
      window.removeEventListener('focus', foreground);
      document.removeEventListener('visibilitychange', foreground);
    };
  }, [wallet]);
  useEffect(() => { wake.current?.(); }, [tickets, revision]);
  return errors;
}
