import { useEffect, useId, useLayoutEffect, useRef } from 'react';
import { FaWallet } from 'react-icons/fa6';
import { canRestoreFocus } from '../../lib/focusTrap';
import type { HeaderWallet } from '../account/useHeaderWallet';

type ShopWalletControlProps = {
  interactive: boolean;
  model: HeaderWallet;
};

const BALANCE_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const FOCUSABLE_TARGET = 'a[href], button, input, select, textarea, label, [tabindex], [contenteditable="true"]';

function formatBalance(lamports: number): string {
  const sol = lamports / 1_000_000_000;
  return `${sol > 0 && sol < 0.0001 ? '<0.0001' : BALANCE_FORMAT.format(sol)} SOL`;
}

export function ShopWalletControl({ interactive, model }: ShopWalletControlProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const focusedPopupElement = useRef<HTMLElement | null>(null);
  const restoreAfterDisconnect = useRef(false);
  const popupId = useId();
  const open = interactive && model.open;
  const close = model.close;

  useEffect(() => {
    if (!interactive) return;
    const onFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement)) return;
      focusedPopupElement.current = popupRef.current?.contains(event.target) ? event.target : null;
      if (!rootRef.current?.contains(event.target)) {
        restoreAfterDisconnect.current = false;
      }
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, [interactive]);

  useLayoutEffect(() => {
    if (!focusedPopupElement.current || focusedPopupElement.current.isConnected) return;
    if (!interactive || document.activeElement !== document.body) {
      focusedPopupElement.current = null;
      return;
    }
    const target = open ? popupRef.current : buttonRef.current;
    if (target && canRestoreFocus(target)) {
      focusedPopupElement.current = null;
      target.focus({ preventScroll: true });
    }
  });

  useEffect(() => {
    if (!restoreAfterDisconnect.current) return;
    if (!interactive || (!open && model.address)) {
      restoreAfterDisconnect.current = false;
      return;
    }
    if (model.disconnecting || (open ? !model.disconnectError && !model.ethereum : model.buttonDisabled)) return;
    restoreAfterDisconnect.current = false;
    const target = open ? popupRef.current : buttonRef.current;
    if (document.activeElement === document.body && target && canRestoreFocus(target)) {
      target.focus({ preventScroll: true });
    }
  }, [interactive, model.address, model.buttonDisabled, model.disconnectError, model.disconnecting, model.ethereum, open]);

  useEffect(() => {
    if (!open) return;
    popupRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !rootRef.current?.contains(document.activeElement)) return;
      event.preventDefault();
      event.stopPropagation();
      restoreAfterDisconnect.current = false;
      close();
      buttonRef.current?.focus({ preventScroll: true });
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || rootRef.current?.contains(target)) return;
      restoreAfterDisconnect.current = false;
      focusedPopupElement.current = null;
      const popup = popupRef.current;
      const hadFocus = popup?.contains(document.activeElement);
      const claimsFocus = target instanceof Element && target.closest(FOCUSABLE_TARGET);
      close();
      if (hadFocus && !claimsFocus) {
        window.requestAnimationFrame(() => {
          if (document.activeElement === document.body || popup?.contains(document.activeElement)) {
            buttonRef.current?.focus({ preventScroll: true });
          }
        });
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [close, open]);

  return (
    <div className="top__wallet-control" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className={`top__settings top__wallet-button${open ? ' top__settings--active' : ''}`}
        onClick={interactive ? () => { void model.activate(); } : undefined}
        disabled={!interactive || model.buttonDisabled}
        tabIndex={interactive ? undefined : -1}
        aria-label={interactive ? 'Wallet' : undefined}
        aria-haspopup={interactive ? 'dialog' : undefined}
        aria-controls={open ? popupId : undefined}
        aria-expanded={interactive ? open : undefined}
        data-background-blur-focus-fallback={interactive ? '' : undefined}
      >
        <FaWallet
          size={16}
          fill="none"
          stroke="currentColor"
          strokeWidth={48}
          strokeLinejoin="round"
          viewBox="-24 8 560 496"
          aria-hidden
        />
      </button>
      {open ? (
        <div ref={popupRef} id={popupId} className="top__wallet-popup" role="dialog" aria-label="Wallet" tabIndex={-1}>
          <section className="top__wallet-section" aria-label={model.ethereum ? 'Solana' : undefined}>
            {model.ethereum ? <div className="top__wallet-caption">Solana</div> : null}
            {model.status === 'error' || model.status === 'account' && model.loadingError ? (
              <>
                <div className="top__wallet-error" role="alert">{model.loadingError || 'Unable to load wallet.'}</div>
                <button
                  type="button"
                  className="top__wallet-retry"
                  aria-label="Retry loading wallet"
                  disabled={model.loadingRetryPending}
                  onClick={() => {
                    popupRef.current?.focus({ preventScroll: true });
                    model.retryLoading();
                  }}
                >
                  {model.loadingRetryPending ? 'Retrying…' : 'Retry'}
                </button>
              </>
            ) : null}
            {model.status === 'account' ? (
              <>
                {model.address ? (
                  <div className="top__wallet-address" title={model.address} aria-label={`Solana wallet ${model.address}`}>
                    {model.address.slice(0, 6)}…{model.address.slice(-4)}
                  </div>
                ) : null}
                <div className="top__wallet-balance" aria-busy={model.balanceLoading}>
                  <div className="top__wallet-caption">Mainnet balance</div>
                  <div className="top__wallet-balance-value" aria-live="polite">
                    {model.balanceError ? (
                      <>
                        <span className="top__wallet-caption">Balance unavailable</span>
                        <button type="button" className="top__wallet-retry" onClick={model.retryBalance} aria-label="Retry balance">Retry</button>
                      </>
                    ) : model.balanceLamports !== undefined ? formatBalance(model.balanceLamports) : model.balanceLoading ? 'Loading balance…' : '—'}
                  </div>
                </div>
                {model.ethereum && model.needsSignIn ? (
                  <button type="button" className="top__wallet-disconnect" onClick={model.connect}
                    disabled={model.connectDisabled} aria-label="Sign in with Solana">Sign in</button>
                ) : null}
                {model.disconnectError ? <div className="top__wallet-error" role="alert">{model.disconnectError}</div> : null}
                <button
                  type="button"
                  className="top__wallet-disconnect"
                  aria-label={model.ethereum ? 'Disconnect Solana' : undefined}
                  disabled={model.disconnectDisabled || model.disconnecting}
                  onClick={() => {
                    restoreAfterDisconnect.current = Boolean(popupRef.current?.contains(document.activeElement));
                    void model.disconnect();
                  }}
                >
                  {model.disconnecting ? 'Disconnecting…' : model.disconnectError ? 'Retry disconnect' : 'Disconnect'}
                </button>
              </>
            ) : model.status === 'disconnected' ? (
              <button type="button" className="top__wallet-disconnect" onClick={model.connect}
                disabled={model.connectDisabled} aria-label="Connect Solana">Connect</button>
            ) : model.status === 'error' ? null : (
              <div className="top__wallet-status" role="status" aria-live="polite">
                {model.status === 'connecting' ? 'Connecting wallet…' : model.status === 'signing-in' ? 'Signing in…' : 'Loading wallet…'}
              </div>
            )}
          </section>
          {model.ethereum ? (
            <section className="top__wallet-section" aria-label="Ethereum">
              <div className="top__wallet-caption">Ethereum</div>
              {model.ethereum.address ? <div className="top__wallet-address" title={model.ethereum.address}
                aria-label={`Ethereum wallet ${model.ethereum.address}`}>
                {model.ethereum.address.slice(0, 6)}…{model.ethereum.address.slice(-4)}
              </div> : null}
              {model.ethereum.error ? <div className="top__wallet-error" role="alert">{model.ethereum.error}</div> : null}
              {model.ethereum.status === 'restoring' || model.ethereum.status === 'connecting' ? (
                <div className="top__wallet-status" role="status" aria-live="polite">
                  {model.ethereum.status === 'restoring' ? 'Loading wallet…' : 'Connecting wallet…'}
                </div>
              ) : null}
              {model.ethereum.address ? (
                <button type="button" className="top__wallet-disconnect" aria-label="Disconnect Ethereum"
                  onClick={model.ethereum.disconnect} disabled={model.ethereum.disconnectDisabled}>Disconnect</button>
              ) : (
                <button type="button" className="top__wallet-disconnect" aria-label="Connect Ethereum"
                  onClick={model.ethereum.connect} disabled={model.ethereum.connectDisabled}>Connect</button>
              )}
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
