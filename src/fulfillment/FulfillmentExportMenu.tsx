import { useState, type KeyboardEvent, type RefObject } from 'react';
import { FiDownload } from 'react-icons/fi';
import type { useFulfillmentExports } from './useFulfillmentExports';

type ExportMenuProps = {
  model: Pick<ReturnType<typeof useFulfillmentExports>, 'busy' | 'displayedSecretCodeCount' | 'download'>;
  loadedCount: number;
  showCodes: boolean;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
};

export function FulfillmentExportMenu({ model, loadedCount, showCodes, returnFocusRef, onClose }: ExportMenuProps) {
  const [scope, setScope] = useState<'all' | 'loaded'>('all');
  const disabled = model.busy || (scope === 'loaded' && !loadedCount);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' || event.key === 'Tab') {
      returnFocusRef.current?.focus({ preventScroll: true });
      onClose();
      return;
    }
    const horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
    if (!horizontal && !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(
      horizontal ? '[role="menuitemradio"]' : 'button:enabled',
    ));
    const index = items.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const step = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + step + items.length) % items.length;
    items[next].focus();
    if (horizontal) items[next].click();
  }

  return (
    <div className="fulfillment-export-menu" role="menu" aria-label="Fulfillment exports" onKeyDown={navigate}>
      <div className="fulfillment-export-menu__scope" role="group" aria-label="Export scope">
        <button type="button" role="menuitemradio" autoFocus tabIndex={-1} aria-checked={scope === 'all'} onClick={() => setScope('all')}>
          All matching
        </button>
        <button type="button" role="menuitemradio" tabIndex={-1} aria-checked={scope === 'loaded'} onClick={() => setScope('loaded')}>
          Loaded ({loadedCount})
        </button>
      </div>
      <button type="button" className="fulfillment-export-menu__item" role="menuitem" tabIndex={-1}
        disabled={disabled} onClick={() => void model.download('orders', scope)}>
        <FiDownload aria-hidden="true" />
        <span>Download Orders</span>
      </button>
      {showCodes ? <button type="button" className="fulfillment-export-menu__item" role="menuitem" tabIndex={-1}
        disabled={disabled || (scope === 'loaded' && !model.displayedSecretCodeCount)}
        onClick={() => void model.download('secret-codes', scope)}>
        <FiDownload aria-hidden="true" />
        <span>Download Secret Codes ZIP</span>
      </button> : null}
      <button type="button" className="fulfillment-export-menu__item" role="menuitem" tabIndex={-1}
        disabled={disabled} onClick={() => void model.download('addresses-sensitive', scope)}>
        <FiDownload aria-hidden="true" />
        <span>Download Addresses [SENSITIVE]</span>
      </button>
    </div>
  );
}
