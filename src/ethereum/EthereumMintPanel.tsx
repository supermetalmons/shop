import { useEffect, useState } from 'react';
import { type EthereumContainerKind, type EthereumMetadata } from '../../shared/ethereum/protocol';
import { MintPanelFrame, MintPanelPurchaseFooter, MintPanelTitle, MintQuantityControl } from '../components/MintPanel';
import { MintPanelActions } from '../components/MintPanelActions';
import { formatRemainingCount } from '../lib/formatRemainingCount';
import type { PrimaryMediaControls } from '../components/MediaWithFallback';
import { EthereumContainerPreview } from './EthereumContainerPreview';
import { EthereumContainerIcon } from './EthereumContainerIcon';
import { ETHEREUM_CONTAINER_MEDIA } from './containerMedia';
import { RelicClaimGrid } from './RelicClaimGrid';

type EthereumMintPanelProps = {
  kind: EthereumContainerKind;
  kindDisabled: boolean;
  quantity: number;
  maxQuantity: number;
  remaining?: number;
  total: number;
  price: string;
  discountPrice: string;
  useDiscountMint: boolean;
  statusText?: string;
  disabled: boolean;
  busy: boolean;
  onKindChange: (kind: EthereumContainerKind) => void;
  onQuantityChange: (quantity: number) => void;
  onMint: () => void;
  relicMetadata?: readonly EthereumMetadata[];
  relicClaimsRemaining?: number;
  claimedRelicMask?: number;
  selectedRelicId?: number | null;
  relicSelectionDisabled?: boolean;
  onRelicSelect?: (id: number | null) => void;
};

const containerPreviews = {
  crate: (controls: PrimaryMediaControls) => <EthereumContainerPreview kind="crate" className="mint-panel__box" {...controls} />,
  warehouse: (controls: PrimaryMediaControls) => <EthereumContainerPreview kind="warehouse" className="mint-panel__box" {...controls} />,
};

export function EthereumMintPanel({
  kind, kindDisabled, quantity, maxQuantity, remaining, total, price, discountPrice, useDiscountMint, statusText, disabled, busy, onKindChange, onQuantityChange, onMint,
  relicMetadata, relicClaimsRemaining, claimedRelicMask = 0, selectedRelicId = null, relicSelectionDisabled = true, onRelicSelect,
}: EthereumMintPanelProps) {
  const relic = kind === 'relic';
  const quantityLabel = `${quantity} ${quantity === 1 ? kind : ETHEREUM_CONTAINER_MEDIA[kind].pluralLabel.toLowerCase()}`;
  const showQuantitySlider = !relic && maxQuantity > 1;
  const remainingCount = relic ? relicClaimsRemaining : remaining;
  const countDigits = String(relic ? relicClaimsRemaining ?? 0 : total).length;
  const formId = 'ethereum-mint-form';
  const [relicAttentionToken, setRelicAttentionToken] = useState(0);
  useEffect(() => { setRelicAttentionToken(0); }, [kind, selectedRelicId, disabled]);

  return <MintPanelFrame
    ariaLabel="111K mint"
    quantity={quantity}
    quantityLabel={quantityLabel}
    boxMedia={{ aspectRatio: ETHEREUM_CONTAINER_MEDIA[kind].aspectRatio }}
    renderPreviewPrimary={relic ? undefined : containerPreviews[kind]}
    repeatPreviewPrimary
    previewPrimaryKey={`111k-${kind}`}
    previewContent={relic ? <RelicClaimGrid metadata={relicMetadata} claimedMask={claimedRelicMask}
      selectedId={selectedRelicId} disabled={relicSelectionDisabled}
      attentionToken={relicAttentionToken}
      onAttentionEnd={token => setRelicAttentionToken(current => current === token ? 0 : current)}
      onSelect={id => onRelicSelect?.(id)} /> : undefined}
  >
    <MintPanelPurchaseFooter
      hasControls={showQuantitySlider}
      info={<>
        <div className="ethereum111k__mint-title">
          <MintPanelTitle title="111K" />
          <fieldset className="ethereum111k__mint-kind" aria-label="Container type" disabled={kindDisabled}>
            {(['crate', 'warehouse', 'relic'] as const).map(value => <label key={value} title={ETHEREUM_CONTAINER_MEDIA[value].label}>
              <input type="radio" name="ethereum-container" value={value} aria-label={ETHEREUM_CONTAINER_MEDIA[value].label}
                checked={kind === value} onChange={() => onKindChange(value)} />
              <span><EthereumContainerIcon kind={value} /></span>
            </label>)}
          </fieldset>
        </div>
        <div className="mint-panel__remaining mint-panel__availability">
          {statusText ? <span role="status">{statusText}</span> : <>
            <span className="mint-panel__remaining-count" style={{ minWidth: `${countDigits}ch` }}>
              {remainingCount !== undefined ? relic ? remainingCount : formatRemainingCount(remainingCount, total) : <span role="status" aria-label="Loading availability">
                {Array.from({ length: countDigits }, (_, index) => <span key={index} className="mint-panel__digit-placeholder" aria-hidden="true" />)}
              </span>}
            </span>
            <span>{relic ? ' claims left' : ` / ${total} left`}</span>
          </>}
        </div>
      </>}
      controls={<form
        id={formId}
        className={showQuantitySlider ? 'mint-panel__slider' : 'mint-panel__slider mint-panel__slider--hidden'}
        onSubmit={event => {
          event.preventDefault();
          if (disabled || busy) return;
          if (relic && selectedRelicId === null) {
            setRelicAttentionToken(token => token + 1);
            return;
          }
          onMint();
        }}
      >
        {showQuantitySlider ? <MintQuantityControl
          quantity={quantity}
          max={maxQuantity}
          quantityLabel={quantityLabel}
          disabled={kindDisabled}
          onChange={onQuantityChange}
        /> : null}
      </form>}
      actions={<MintPanelActions
        formId={formId}
        productId={kind}
        selectionId={relic ? selectedRelicId : null}
        showStripePaymentButton={false}
        showMintButton
        stripePaymentPending={false}
        submitBusy={busy}
        disabled={disabled}
        useDiscountMint={useDiscountMint}
        showQuantitySlider={showQuantitySlider}
        quantityLabel={quantityLabel}
        stripePaymentDisplayPriceLabel={undefined}
        totalPriceLabel={price}
        totalDiscountPriceLabel={discountPrice}
        currencyLabel="ETH"
        actionLabel={relic ? 'Claim' : undefined}
        busyLabel={relic ? 'Claiming…' : undefined}
        showPrice={!relic}
        onStripePayment={async () => {}}
      />}
    />
  </MintPanelFrame>;
}
