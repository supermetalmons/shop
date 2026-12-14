import { useLayoutEffect, useRef, useState } from 'react';
import type { DmxSaleChainId } from '../../shared/ethereum/dmxSale';
import { formatEtherAmount } from '../../shared/ethereum/protocol';
import type { EIP1193Provider } from '../wallet/injectedEthereumProviders';
import { dmxSavedUnitPrice } from './dmxSale';
import type { DmxRecoveryAction, DmxRecoveryConfirmation, dmxRecoveryRequest } from './dmxPurchaseRecovery';
import { paymentRef } from './dmxPurchaseJournal';
import { validHash as txHash } from './dmxSubmissionAnchor';
import { ethereumChainId, ethereumWalletError } from './wallet';

type RecoveryRequest = ReturnType<typeof dmxRecoveryRequest>;
type Mode = Exclude<DmxRecoveryAction['kind'], 'remove' | 'resume'>;
type Review = { action: DmxRecoveryAction; confirmation: DmxRecoveryConfirmation; controller: AbortController };

function reviewMessage(confirmation: DmxRecoveryConfirmation) {
  if (confirmation.kind === 'unsent') return 'Check your wallet activity first. Only clear this request if your wallet never submitted it. Buying again after a payment could charge you twice.';
  if (confirmation.kind === 'failed') return 'This transaction is final. No separate card delivery was found for this request. Check your wallet before confirming.';
  return confirmation.verifiedOriginal
    ? 'The cancellation used the same nonce as the original purchase. Confirm that both transactions match your wallet history.'
    : 'The cancellation is final, but its link to this purchase could not be verified. If it canceled a different transaction, buying again could charge you twice. Confirm only after checking your wallet history.';
}

const actionLabels: Record<Mode, string> = {
  payment: 'Check payment', failed: 'Check delivery', cancelled: 'Verify cancellation',
  earlier: 'Save earlier payment', unsent: 'Review request',
};

function savedAmount(intent: RecoveryRequest['intent']) {
  if (!intent.transaction && !intent.unitPriceWei) return null;
  try { return formatEtherAmount(BigInt(dmxSavedUnitPrice(intent)) * BigInt(intent.quantity), 18); }
  catch { return null; }
}

export function DmxRecoveryForm({ request, chainId, buyer, provider, suspended, verify }: {
  request: RecoveryRequest;
  chainId: DmxSaleChainId;
  buyer: string;
  provider: EIP1193Provider | null;
  suspended: boolean;
  verify: (action: DmxRecoveryAction, confirmation: DmxRecoveryConfirmation | undefined, controller: AbortController) => Promise<DmxRecoveryConfirmation | void>;
}) {
  const {intent, earlier} = request;
  const amount = savedAmount(intent);
  const [choice, setChoice] = useState<Mode>('payment');
  const [targetHash, setTargetHash] = useState(earlier[0]?.hash);
  const mode = choice === 'unsent' && intent.walletHash ? 'payment' : choice;
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const reviewRef = useRef<HTMLDivElement>(null);
  const choiceRef = useRef<HTMLSelectElement>(null);
  const previous = mode === 'earlier' ? earlier.find(order => order.hash === targetHash) : undefined;
  const canSubmit = mode !== 'earlier' || !!previous?.quantity;
  const selected = previous?.selection ? paymentRef(previous.selection) : null;
  const hash = previous ? selected?.hash : mode === 'cancelled' ? '' : intent.walletHash;
  const inputKey = [mode, previous?.hash, previous?.selection, intent.walletHash].join(':');
  const batch = mode === 'payment' || mode === 'earlier';

  useLayoutEffect(() => {
    if (!suspended && review) reviewRef.current?.focus();
  }, [review, suspended]);

  useLayoutEffect(() => {
    if (!review || !provider?.on || !provider.removeListener) return;
    const changed = (chain: unknown) => {
      if (ethereumChainId(chain) === chainId) return;
      const message = 'Your wallet network changed. Review the request again.';
      review.controller.abort(new Error(message));
      setReview(null);
      setError(message);
    };
    provider.on('chainChanged', changed);
    return () => { provider.removeListener?.('chainChanged', changed); };
  }, [review, provider, chainId]);

  async function run(action: DmxRecoveryAction, confirmation?: DmxRecoveryConfirmation) {
    if (pending.current || suspended) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const controller = review?.controller ?? new AbortController();
      const next = await verify(action, confirmation, controller);
      if (next) setReview({action, confirmation: next, controller});
    } catch (error) {
      setError(ethereumWalletError(error));
      setReview(null);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function submit(form: HTMLFormElement) {
    if (busy || suspended || review || !canSubmit) return;
    setError('');
    if (mode === 'unsent') return run({kind: 'unsent'});
    const fields = new window.FormData(form);
    const hash = String(fields.get('hash') ?? '').trim();
    const ordinal = String(fields.get('ordinal') ?? '').trim();
    const original = String(fields.get('original') ?? '').trim();
    if (!txHash(hash) || original && !txHash(original)) return setError('Enter a transaction hash starting with 0x followed by 64 hexadecimal characters.');
    if (ordinal && !/^[1-9][0-9]{0,5}$/.test(ordinal)) return setError('Enter a whole purchase number starting at 1.');
    const payment = {hash, ordinal: ordinal ? Number(ordinal) : undefined};
    if (mode === 'earlier') void run({kind: mode, original: targetHash, ...payment});
    else if (mode === 'cancelled') void run({kind: mode, hash, original: original || undefined});
    else if (mode === 'failed') void run({kind: mode, hash});
    else void run({kind: mode, ...payment});
  }

  if (request.tracked) return <>
    <div>A payment is already recorded for this mint. Resume tracking without sending another payment.</div>
    <code className="small">{request.tracked.hash}</code>
    {error && <div className="error small" role="alert">{error}</div>}
    <button type="button" disabled={busy || suspended} onClick={() => void run({kind: 'resume'})}>Resume tracking</button>
  </>;
  return <>
    <div className="small">
      {chainId === 1 ? 'Ethereum mainnet' : 'Sepolia'} · {intent.quantity} {intent.quantity === 1 ? 'card' : 'cards'}
      {amount && ` · ${amount} ETH`}<br />
      <code>{buyer.slice(0, 22)}<wbr />{buyer.slice(22)}</code>
      <div className="muted">{new Date(intent.submittedAt).toLocaleString()}. Checking won’t send a new payment.</div>
    </div>
    <form hidden={!!review} onSubmit={event => { event.preventDefault(); submit(event.currentTarget); }}>
      <fieldset className="modal-form" disabled={busy || suspended}>
        <label>What happened?
          <select ref={choiceRef} value={mode} onChange={event => { setChoice(event.target.value as Mode); setError(''); }}>
            <option value="payment">I submitted a payment</option>
            <option value="failed">My mint failed or delivered no cards</option>
            <option value="cancelled">I cancelled in my wallet</option>
            {(earlier.length > 0 || mode === 'earlier') && <option value="earlier">Earlier purchase</option>}
            {!intent.walletHash && <option value="unsent">My wallet never submitted it</option>}
          </select>
        </label>
        {mode === 'earlier' && <>
          <label>Earlier order
            <select value={previous?.hash ?? ''} disabled={!earlier.length} onChange={event => {
              setTargetHash(event.target.value);
              setError('');
            }}>
              {!previous && <option value="" disabled>{earlier.length ? 'Choose another order' : 'No editable orders'}</option>}
              {earlier.map(order => <option key={order.hash} value={order.hash}>
                {order.quantity ? order.quantity + (order.quantity === 1 ? ' card' : ' cards') : 'Missing order'} · {order.hash.slice(0, 8)}…{order.hash.slice(-6)}
              </option>)}
            </select>
          </label>
          {previous && <div className="small muted">Original transaction<br /><code>{previous.hash}</code></div>}
          {!canSubmit && previous?.selection && <div className="small">Selected payment<br /><code>{previous.selection}</code></div>}
        </>}
        {mode !== 'unsent' && canSubmit && <>
          <label>{mode === 'cancelled' ? 'Cancellation hash' : 'Transaction hash'}
            <input key={inputKey} name="hash" required autoComplete="off" spellCheck={false} placeholder="0x…" defaultValue={hash} />
          </label>
          {mode === 'cancelled' && <label>Original purchase hash{!intent.walletHash && ' (optional)'}
            <input key={inputKey} name="original" readOnly={!!intent.walletHash} autoComplete="off" spellCheck={false} defaultValue={intent.walletHash} placeholder="0x…" />
          </label>}
          {batch && <label>Purchase number in batch (optional)
            <input key={inputKey} name="ordinal" inputMode="numeric" autoComplete="off"
              defaultValue={selected ? selected.ordinal : undefined} placeholder="1, 2, …" />
            <span className="small muted">For combined payments, count only your purchases in receipt order, starting at 1.</span>
          </label>}
        </>}
        {error && <div className="error small" role="alert">{error}</div>}
        {canSubmit && <button type="submit">{busy ? 'Checking…' : actionLabels[mode]}</button>}
        {previous?.selection && <button className="soft" type="button"
          onClick={() => void run({kind: 'remove', original: previous.hash})}>Remove earlier selection</button>}
      </fieldset>
    </form>
    {review && <div className="modal-form">
      <div tabIndex={-1} ref={reviewRef} role="alert">{reviewMessage(review.confirmation)}</div>
      {review.confirmation.kind !== 'unsent' && <code className="small">{review.confirmation.hash}</code>}
      {review.confirmation.kind === 'cancelled' && review.confirmation.verifiedOriginal &&
        <div className="small muted">Original purchase<br /><code>{review.confirmation.verifiedOriginal}</code></div>}
      <button type="button" className="soft" disabled={busy} onClick={() => {
        setReview(null);
        queueMicrotask(() => choiceRef.current?.focus());
      }}>Back</button>
      <button type="button" disabled={busy || suspended} onClick={() => void run(review.action, review.confirmation)}>
        {busy ? 'Checking…' : review.action.kind === 'unsent' ? 'Clear unsent request' : 'Confirm and close request'}
      </button>
    </div>}
  </>;
}
