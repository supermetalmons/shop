import { assetName, type TransferState, type TransferTicket } from './client';
import type { PasskeyChainId } from '../../shared/passkeySafe';
import { passkeyNetworkName, passkeyTransactionUrl } from './network';

type Props = { ticket: TransferTicket; status?: TransferState; busy: boolean; canRetry: boolean; submissionError?: string; readError?: string;
  allowAnother: boolean; chooseAnother: () => void; retry: () => void; chainId: PasskeyChainId };

export function TransferProgress(props: Props) {
  const { ticket, status, readError, busy, canRetry, allowAnother, chooseAnother, retry } = props;
  return <section className="passkey-transfer" aria-label="Transfer status">
    <h2>Sending {assetName(ticket.asset)}</h2>
    {ticket.asset.collection && <p className="passkey-collection">Collection {ticket.asset.collection}</p>}
    <p className="passkey-address">To {ticket.recipient} on {passkeyNetworkName(props.chainId)}</p>
    <p role="status">{status?.state === 'recovery-required' ? status.error ?? 'This transfer needs recovery. Mons is monitoring it.' : status?.state === 'prepared' && !busy
      ? canRetry ? 'Your approval is ready to submit.' : 'Checking whether your approval was submitted. An unused approval will expire.'
      : 'Waiting for the transfer to confirm…'}</p>
    {status?.transactionHash && <a href={passkeyTransactionUrl(props.chainId, status.transactionHash)} target="_blank" rel="noreferrer">View transaction</a>}
    {status?.state === 'prepared' && canRetry && <button type="button" disabled={busy} onClick={retry}>Retry submission</button>}
    {status?.approvalOutstanding && <>
      <p>You can review another transfer. Check its wallet nonce to see which approvals would compete with it and which could still execute later.</p>
      {!allowAnother && <button type="button" onClick={chooseAnother}>Choose another transfer</button>}
    </>}
    {readError && <p role="alert">{readError}</p>}
    {props.submissionError && (!status || status.state === 'prepared') && <p role="alert">{props.submissionError}</p>}
  </section>;
}
