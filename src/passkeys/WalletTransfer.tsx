import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AuthenticationResponseJSON } from '@simplewebauthn/browser';
import { TAROT_RECEIPT_OFFSET } from '../../shared/ethereum/tarot';
import { passkeySequenceReviewDigest, type PasskeyOutstandingApproval } from '../../shared/passkeySafe';
import { actionError, assetName, passkeyApi, PasskeyError, validAddress, type PasskeyWallet, type TicketAsset, type TransferState, type TransferTicket, type WalletAsset } from './client';
import { TransferProgress } from './TransferProgress';
import { useTransferReads } from './useTransferReads';
import { persistTransferTicket, removeTransferTicket, savedTransferTickets, transferTicketPrefix } from './transferTicket';
import { passkeyChainName, passkeyTransactionUrl } from './network';

type Props = { wallet: PasskeyWallet; selection: WalletAsset | null; revision: number; onClose: () => void;
  onFreshReview: (asset: WalletAsset) => void; onWatching: (watching: boolean) => void; onInventoryChanged: () => void; onExpired: () => void };
export function WalletTransfer(props: Props) {
  const { wallet, selection, revision } = props;
  const collection = selection?.collection;
  const events = useRef(props);
  events.current = props;
  const finished = useRef(new Set<string>());
  const [tickets, setTickets] = useState(() => savedTransferTickets(wallet, finished.current));
  const [statuses, setStatuses] = useState<Record<string, TransferState>>({});
  const [released, setReleased] = useState<ReadonlySet<string>>(new Set());
  const replacementId = tickets.find(ticket => released.has(ticket.operationId))?.operationId;
  const blocking = tickets.some(ticket => !released.has(ticket.operationId) || !statuses[ticket.operationId]?.approvalOutstanding);
  const [completed, setCompleted] = useState<{ asset: TicketAsset; recipient: string; hash: string } | null>(null);
  const [address, setAddress] = useState('');
  const [preview, setPreview] = useState<string | null>(null);
  const [outstanding, setOutstanding] = useState<{nonce:string; approvals:PasskeyOutstandingApproval[]} | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [submissionError, setSubmissionError] = useState<{ id: string; message: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  const assertion = useRef<{ operationId: string; response: AuthenticationResponseJSON } | null>(null);
  const heading = useRef<HTMLHeadingElement | null>(null);
  const reviewAgain = useRef<TransferTicket | null>(null);
  const forget = (current: TransferTicket) => {
    if (assertion.current?.operationId === current.operationId) assertion.current = null;
    if (replacementId === current.operationId && selection) {
      active.current?.abort();
      active.current = null;
      setBusy(false);
      events.current.onClose();
    }
    finished.current.add(current.operationId);
    removeTransferTicket(wallet, current.operationId);
    setTickets(items => items.filter(item => item.operationId !== current.operationId));
  };
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (!event.key?.startsWith(transferTicketPrefix(wallet)) || !event.newValue) return;
      const stored = savedTransferTickets(wallet, finished.current);
      setTickets(items => [...items, ...stored.filter(item => !items.some(saved => saved.operationId === item.operationId))]);
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [wallet]);
  useEffect(() => {
    events.current.onWatching(blocking);
    return () => events.current.onWatching(false);
  }, [blocking]);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    const retry = reviewAgain.current;
    reviewAgain.current = null;
    const approvedAddress = selection && retry?.asset.collection === selection.collection && retry.asset.tokenId === selection.tokenId ? retry.recipient : null;
    setPreview(approvedAddress);
    setOutstanding(null);
    setAddress(approvedAddress ?? '');
    if (selection) {
      setCompleted(null);
      if (!approvedAddress) setError('');
      heading.current?.focus();
    }
  }, [selection]);
  const observe = (operation: TransferState, current: TransferTicket) => {
    if (finished.current.has(operation.operationId)) return;
    setStatuses(previous => {
      const prior = previous[operation.operationId];
      if (operation.state === 'prepared' && (prior?.state === 'pending' || prior?.state === 'recovery-required')) return previous;
      if (prior?.approvalOutstanding && operation.state === 'pending' && (prior.transactionHash || !operation.transactionHash)) return previous;
      if (prior?.transactionHash && !operation.transactionHash &&
        (operation.state === 'pending' || operation.state === 'recovery-required')) return previous;
      return { ...previous, [operation.operationId]: operation };
    });
    if (operation.state !== 'prepared') setSubmissionError(previous => previous?.id === operation.operationId ? null : previous);
    if (operation.state !== 'confirmed' && operation.state !== 'failed') return;
    const ownAssertion = assertion.current?.operationId === current.operationId;
    forget(current);
    if (operation.state === 'confirmed' && operation.transactionHash) {
      setCompleted({ asset: current.asset, recipient: current.recipient, hash: operation.transactionHash });
      events.current.onInventoryChanged();
    } else {
      setError(operation.error ?? 'The transfer failed or expired. Review your NFTs before trying again.');
      if (operation.safeNonceConsumed) events.current.onInventoryChanged();
      if (operation.assertionRejected && ownAssertion && current.asset.collection) {
        reviewAgain.current = current;
        events.current.onFreshReview({...current.asset, collection:current.asset.collection});
      }
    }
  };
  const review = (event: FormEvent) => {
    event.preventDefault();
    const recipient = validAddress(address.trim());
    if (!recipient || recipient.toLowerCase() === wallet.address.toLowerCase() || recipient.toLowerCase() === collection?.toLowerCase()) {
      setError('Enter a different, valid Ethereum address.'); return;
    }
    setError('');
    setPreview(recipient);
  };
  const send = async (ticket?: TransferTicket, acknowledged?: typeof outstanding) => {
    const retry = ticket && assertion.current?.operationId === ticket.operationId ? { ticket, response: assertion.current.response } : null;
    if (active.current || ticket && !retry || (!retry && (!preview || !selection || !collection || blocking))) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setSubmissionError(null);
    let submittedId: string | undefined;
    try {
      let submission = retry;
      if (!submission) {
        const review = acknowledged ? { nonce: acknowledged.nonce, digest: passkeySequenceReviewDigest(wallet.address, acknowledged.nonce, acknowledged.approvals, wallet.chainId)! } : undefined;
        const prepared = await passkeyApi.prepare(wallet, collection!, selection!.tokenId, preview!, controller.signal, review, replacementId);
        const response = await passkeyApi.approve(prepared.options, controller.signal);
        controller.signal.throwIfAborted();
        const next = { operationId: prepared.challengeId, asset: selection!, recipient: preview! };
        submission = { ticket: next, response };
      }
      persistTransferTicket(wallet, submission.ticket);
      assertion.current = { operationId: submission.ticket.operationId, response: submission.response };
      submittedId = submission.ticket.operationId;
      if (!retry) {
        const submitted = submission.ticket;
        setTickets(items => [...items, submitted]);
        events.current.onClose();
      }
      const result = await passkeyApi.submit(submission.ticket.operationId, submission.response, wallet, controller.signal);
      if (!controller.signal.aborted) observe(result, submission.ticket);
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (cause instanceof PasskeyError && cause.needsSignIn) events.current.onExpired();
        else if (cause instanceof PasskeyError && cause.approvalReview) setOutstanding(cause.approvalReview);
        else if (submittedId) {
          if (!finished.current.has(submittedId)) setSubmissionError({ id: submittedId, message: actionError(cause) });
        }
        else setError(actionError(cause));
      }
    } finally { if (!controller.signal.aborted) { setBusy(false); active.current = null; } }
  };
  const readErrors = useTransferReads(wallet, tickets, revision, {
    discovered(open) {
      setTickets(items => {
        const all = new Map(items.map(ticket => [ticket.operationId, ticket]));
        for (const ticket of open) if (!finished.current.has(ticket.operationId)) all.set(ticket.operationId, ticket);
        return [...all.values()];
      });
    },
    observed: observe,
    missing(ticket) {
      forget(ticket);
      setError('This transfer is no longer available. Refresh your NFTs to check ownership.');
    },
    expired: props.onExpired,
  });
  const hasFutureApproval = outstanding?.approvals.some(approval => BigInt(approval.nonce) > BigInt(outstanding.nonce));
  const hasCompetingApproval = outstanding?.approvals.some(approval => approval.nonce === outstanding.nonce);
  return <>{tickets.map(ticket => <TransferProgress key={ticket.operationId} chainId={wallet.chainId} readError={readErrors[ticket.operationId]} ticket={ticket} status={statuses[ticket.operationId]}
    busy={busy} canRetry={assertion.current?.operationId === ticket.operationId} retry={() => void send(ticket)}
    submissionError={submissionError?.id === ticket.operationId ? submissionError.message : undefined}
    allowAnother={released.has(ticket.operationId)} chooseAnother={() => setReleased(previous => new Set(previous).add(ticket.operationId))} />)}
  {selection && !blocking && <section className="passkey-transfer" aria-label="Send NFT">
    <h2 ref={heading} tabIndex={-1}>{preview ? 'Review transfer' : 'Send ' + assetName(selection)}</h2>
    {preview ? <>
      <dl><dt>NFT</dt><dd>{assetName(selection)} · Token {selection.tokenId}</dd><dt>Network</dt><dd>{passkeyChainName(wallet.chainId)}</dd>
        <dt>Collection</dt><dd className="passkey-collection">{collection}</dd>
        <dt>Send to</dt><dd className="passkey-address">{preview}</dd><dt>Network fee</dt><dd>Paid by Mons</dd></dl>
      {outstanding && <div>
        {hasCompetingApproval && <p>At wallet nonce {outstanding.nonce}, the new transfer and the listed approvals for that nonce compete. Only one can succeed.</p>}
        {hasFutureApproval && <p>This transfer uses wallet nonce {outstanding.nonce}. If it succeeds, the wallet advances to nonce {String(BigInt(outstanding.nonce) + 1n)}.
          Earlier approvals for higher nonces remain valid and can send the listed NFTs when their nonce is reached. Both this transfer and a later transfer may succeed.</p>}
        <ul>{outstanding.approvals.map(item => <li key={item.hash}>
          {assetName({ kind: item.tokenId > TAROT_RECEIPT_OFFSET ? 'receipt' : 'card', tokenId: item.tokenId })}
          <span className="passkey-collection">Wallet nonce {item.nonce} · Collection {item.collection}</span>
          <span className="passkey-address">To {item.recipient}</span>
        </li>)}</ul>
      </div>}
      <button type="button" disabled={busy} onClick={() => void send(undefined, outstanding ?? undefined)}>
        {busy ? 'Waiting for passkey…' : hasFutureApproval ? 'Acknowledge and advance wallet nonce' : outstanding ? 'Acknowledge and confirm with passkey' : 'Confirm with passkey'}</button>
      <button type="button" disabled={busy} onClick={() => setPreview(null)}>Edit address</button>
    </> : <form onSubmit={review}>
      <label>Recipient’s Ethereum address<input value={address} onChange={event => setAddress(event.target.value)}
        autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="0x…" required /></label>
      <button type="submit">Review transfer</button></form>}
    <button type="button" disabled={busy} onClick={props.onClose}>Cancel</button>
  </section>}
  {completed && <section aria-label="Completed transfer"><p role="status">{assetName(completed.asset)} sent to <span className="passkey-address">{completed.recipient}</span>.</p>
    {completed.asset.collection && <p className="passkey-collection">Collection {completed.asset.collection}</p>}
    <a href={passkeyTransactionUrl(wallet.chainId, completed.hash)} target="_blank" rel="noreferrer">View transaction</a></section>}
    {readErrors[''] && <p role="alert">{readErrors['']}</p>}
    {error && <p role="alert">{error}</p>}</>;
}
