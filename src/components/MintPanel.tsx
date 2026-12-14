import { type ComponentProps, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { FaCircleQuestion } from 'react-icons/fa6';
import { LuInfo } from 'react-icons/lu';
import type { PackStatusBreakdown, PackStatusDisplayLabels } from '../types';
import { resolveDropSizeGuide } from '../lib/dropSizeGuide';
import { resolveDropXProfile } from '../lib/dropSocialLinks';
import { formatRemainingCount } from '../lib/formatRemainingCount';
import { getFrontendDrop, secondaryMarketplaceLinksForDropId } from '../config/deployment';
import { useMintPanelForm, type MintPanelFormOptions } from '../shop/purchase/useMintPanelForm';
import { useDismissibleLayer } from '../hooks/useDismissibleLayer';
import { MintPanelActions } from './MintPanelActions';
import { MintPreview, type MintPanelBoxMedia, type MintPreviewPrimaryRenderer } from './MintPreview';
import { dropAssetCount } from '../../shared/dropLabels.ts';

export type { MintPanelBoxMedia } from './MintPreview';

type MintPanelTerminalButton = {
  key?: string;
  buttonText: string;
  href?: string;
  onClick?: () => void;
};

type MintPanelTerminalAction = {
  statusText: string;
  buttonText?: string;
  href?: string;
  onClick?: () => void;
  buttons?: MintPanelTerminalButton[];
};

type MintPanelPresentationProps = {
  title?: string;
  boxMedia?: MintPanelBoxMedia;
  renderPreviewPrimary?: MintPreviewPrimaryRenderer;
  previewPrimaryKey?: string;
  dropId?: string;
  boxNamePrefix?: string;
  showPackStatusInfo?: boolean;
  packStatusBreakdown?: PackStatusBreakdown;
  packStatusDisplayLabels?: PackStatusDisplayLabels;
};

type PurchaseMintPanelProps = MintPanelPresentationProps & MintPanelFormOptions & {
  mode: 'purchase';
  discountChecking?: boolean;
  retryDiscount?: () => void;
  walletActionBusy?: boolean;
  revealActionBusy?: boolean;
  receiptPoolId?: string;
  onNotifyNextDrops?: () => void;
};

type AnnouncementMintPanelProps = MintPanelPresentationProps & {
  mode: 'announcement';
  terminalAction: MintPanelTerminalAction;
};

type MintPanelProps = PurchaseMintPanelProps | AnnouncementMintPanelProps;

const MONS_SHOP_RECEIPTS_POOL_ID = 'mons_shop_receipts';
const PACK_STATUS_NUMBER_FORMATTER = new Intl.NumberFormat('en-US', { useGrouping: false });

function XProfileLogo() {
  return (
    <svg viewBox="26.8 48 460.2 416" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M389.2 48h70.6L305.6 224.2 487 464H345L233.7 318.6 106.5 464H35.8L200.7 275.5 26.8 48H172.4L272.9 180.9 389.2 48zM364.4 421.8h39.1L151.1 88h-42L364.4 421.8z"
      />
    </svg>
  );
}

function formatPackStatusAmount(amount: number): string {
  return PACK_STATUS_NUMBER_FORMATTER.format(Math.max(0, Math.floor(Number(amount) || 0)));
}

const DEFAULT_PACK_STATUS_DISPLAY_LABELS: PackStatusDisplayLabels = {
  itemColumnLabel: 'Cards',
  ariaLabel: 'Card status',
};

function MintPanelPackStatusPopover({
  breakdown,
  displayLabels = DEFAULT_PACK_STATUS_DISPLAY_LABELS,
}: {
  breakdown?: PackStatusBreakdown;
  displayLabels?: PackStatusDisplayLabels;
}) {
  return (
    <div className="mint-panel__pack-status-popover" role="dialog" aria-label={displayLabels.ariaLabel} aria-busy={!breakdown}>
      {breakdown ? (
        <table className="mint-panel__pack-status-table">
          <thead>
            <tr>
              <th scope="col" aria-label="Status" />
              <th scope="col">{displayLabels.itemColumnLabel}</th>
            </tr>
          </thead>
          <tbody>
            {breakdown.items.map((item) => (
              <tr key={item.key} className={item.key === 'total' ? 'mint-panel__pack-status-row--total' : undefined}>
                <th scope="row">{item.label}</th>
                <td>{formatPackStatusAmount(item.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="mint-panel__pack-status-loading">LOADING</div>
      )}
    </div>
  );
}

export function MintPanelFrame({
  children, ariaLabel, previewContent, ...preview
}: ComponentProps<typeof MintPreview> & { children: ReactNode; ariaLabel?: string; previewContent?: ReactNode }) {
  return (
    <section className="mint-panel" aria-label={ariaLabel}>
      {previewContent ?? <MintPreview {...preview} />}
      {children}
    </section>
  );
}

function MintPanelTitleHelp({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();
  useDismissibleLayer({ open, rootRef, setOpen, touchStart: false, escapeBehavior: 'consume-unhandled' });

  return (
    <div className="mint-panel__title-info-wrap" ref={rootRef}>
      <button
        type="button"
        className="mint-panel__title-info"
        aria-label={`${title} info`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen(prev => !prev)}
      >
        <FaCircleQuestion aria-hidden="true" focusable="false" size={16} />
      </button>
      {open ? (
        <div id={popoverId} className="mint-panel__title-popover" role="dialog" aria-label={`${title} info`}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

export function MintPanelTitle({ title, dropId, helpContent }: Pick<MintPanelPresentationProps, 'title' | 'dropId'> & { helpContent?: ReactNode }) {
  const mintTitle = title || 'Little Swag Boxes';
  const dropXProfile = resolveDropXProfile(dropId);
  const dropXProfileLink = dropXProfile ? (
    <a
      className="mint-panel__social-link"
      href={dropXProfile.href}
      target="_blank"
      rel="noreferrer"
      aria-label={`Open ${dropXProfile.handle} on X`}
    >
      <XProfileLogo />
    </a>
  ) : null;
  return (
    <div className="mint-panel__price">
      <span className="mint-panel__drop-name">{mintTitle}</span>
      {dropXProfileLink}
      {helpContent ? <MintPanelTitleHelp title={mintTitle}>{helpContent}</MintPanelTitleHelp> : null}
    </div>
  );
}

export function MintPanelPurchaseFooter({ info, controls, actions, hasControls }: {
  info: ReactNode;
  controls: ReactNode;
  actions: ReactNode;
  hasControls: boolean;
}) {
  return (
    <div className={hasControls ? 'mint-panel__footer' : 'mint-panel__footer mint-panel__footer--no-slider'}>
      <div className="mint-panel__info">{info}</div>
      {controls}
      {actions}
    </div>
  );
}

export function MintPanelAvailability({ remaining, total, showTotal = true }: {
  remaining?: number;
  total: number;
  showTotal?: boolean;
}) {
  const digits = String(total).length;
  return (
    <div className="mint-panel__remaining mint-panel__availability">
      <span className="mint-panel__remaining-count" style={{ minWidth: `${digits}ch` }}>
        {remaining === undefined ? (
          <span role="status" aria-label="Loading availability">
            {Array.from({ length: digits }, (_, index) => (
              <span key={index} className="mint-panel__digit-placeholder" aria-hidden="true" />
            ))}
          </span>
        ) : formatRemainingCount(remaining, total)}
      </span>
      {showTotal ? ` / ${total} left` : ' left'}
    </div>
  );
}

export function MintQuantityControl({
  quantity, max, quantityLabel, cardQuantityLabel, disabled, onChange,
}: {
  quantity: number;
  max: number;
  quantityLabel: string;
  cardQuantityLabel?: string;
  disabled: boolean;
  onChange: (quantity: number) => void;
}) {
  return (
    <label className="mint-panel__label">
      <span className="mint-panel__label-text muted small">
        {quantityLabel}
        {cardQuantityLabel ? <span className="mint-panel__card-quantity"> ({cardQuantityLabel})</span> : null}
      </span>
      <input
        type="range"
        aria-label="Mint quantity"
        min={1}
        max={max}
        value={quantity}
        onChange={(event) => onChange(parseInt(event.target.value, 10))}
        disabled={disabled}
      />
    </label>
  );
}

function MintPanelTerminalFooter({
  title, dropId, terminalAction, marketplaces = false, showPackStatusInfo, packStatusBreakdown,
  packStatusDisplayLabels = DEFAULT_PACK_STATUS_DISPLAY_LABELS,
}: MintPanelPresentationProps & { terminalAction: MintPanelTerminalAction; marketplaces?: boolean }) {
  const showPackStatusControl = Boolean(showPackStatusInfo || packStatusBreakdown);
  const [packStatusInfoOpen, setPackStatusInfoOpen] = useState(false);
  const packStatusInfoRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showPackStatusControl && packStatusInfoOpen) setPackStatusInfoOpen(false);
  }, [showPackStatusControl, packStatusInfoOpen]);

  useDismissibleLayer({
    open: packStatusInfoOpen, rootRef: packStatusInfoRef, setOpen: setPackStatusInfoOpen,
    touchStart: false, escapeBehavior: 'consume-unhandled',
  });

  const terminalButtons = (
    terminalAction.buttons ||
    (terminalAction.buttonText && (terminalAction.href || terminalAction.onClick)
      ? [{ key: 'primary', buttonText: terminalAction.buttonText, href: terminalAction.href, onClick: terminalAction.onClick }]
      : [])
  ).filter((button) => button.href || button.onClick);
  const terminalFooterClassName = marketplaces
    ? 'mint-panel__footer mint-panel__footer--soldout mint-panel__footer--marketplaces'
    : 'mint-panel__footer mint-panel__footer--soldout';
  const splitTerminalButtons = terminalButtons.length > 1;
  const terminalButtonsClassName = splitTerminalButtons
    ? terminalButtons.length > 2
      ? 'mint-panel__terminal-buttons mint-panel__terminal-buttons--split mint-panel__terminal-buttons--triple'
      : 'mint-panel__terminal-buttons mint-panel__terminal-buttons--split'
    : 'mint-panel__terminal-buttons';

  return (
    <div className={terminalFooterClassName}>
      <div className="mint-panel__info">
        <MintPanelTitle title={title} dropId={dropId} />
        <div className="mint-panel__remaining mint-panel__remaining--with-info">
          <span>{terminalAction.statusText}</span>
          {showPackStatusControl ? (
            <span className="mint-panel__pack-status-info-wrap" ref={packStatusInfoRef}>
              <button
                type="button"
                className="mint-panel__pack-status-info"
                aria-label={packStatusDisplayLabels.ariaLabel}
                aria-expanded={packStatusInfoOpen}
                aria-haspopup="dialog"
                onClick={() => setPackStatusInfoOpen((prev) => !prev)}
              >
                <LuInfo aria-hidden="true" focusable="false" size={16} strokeWidth={2} />
              </button>
              {packStatusInfoOpen ? (
                <MintPanelPackStatusPopover breakdown={packStatusBreakdown} displayLabels={packStatusDisplayLabels} />
              ) : null}
            </span>
          ) : null}
        </div>
      </div>
      {terminalButtons.length ? (
        <div className="mint-panel__cta">
          <div
            className={terminalButtonsClassName}
          >
            {terminalButtons.map((button, index) => {
              const key = button.key || `${button.buttonText}-${index}`;
              if (button.href) {
                return (
                  <a key={key} className="mint-panel__secondary" href={button.href} target="_blank" rel="noreferrer">
                    <span className="mint-panel__secondary-text">{button.buttonText}</span>
                  </a>
                );
              }
              if (!button.onClick) return null;
              return (
                <button key={key} type="button" className="mint-panel__secondary" onClick={button.onClick}>
                  <span className="mint-panel__secondary-text">{button.buttonText}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function PurchaseMintPanel({
  title, boxMedia, renderPreviewPrimary, previewPrimaryKey, dropId, receiptPoolId, onNotifyNextDrops,
  showPackStatusInfo, packStatusBreakdown, walletActionBusy = false, packStatusDisplayLabels,
  revealActionBusy = false, discountChecking: checking = false, retryDiscount: retry,
  ...formOptions
}: PurchaseMintPanelProps) {
  const form = useMintPanelForm(formOptions);
  const discountChecking = !form.exceedsDiscountAllowance && checking;
  const retryDiscount = !form.exceedsDiscountAllowance && retry;
  const discountLabel = discountChecking ? 'Checking discount…' : retryDiscount ? 'Retry discount' : undefined;
  const {
    total, remaining, remainingReady, soldOut, quantity, setQuantity, quantityLabel,
    maxSelectable, sizeOptions, sizeAvailability, selectedSize, toggleSize,
    sizeBlinkToken, isBlinking, showSizeSelector, showQuantitySlider, showFormControls,
    controlsBusy,
  } = form;
  const drop = getFrontendDrop(dropId || '');
  const cardQuantityLabel = drop?.figureNamePrefix === 'card' && drop.itemsPerBox > 0
    ? dropAssetCount(drop, 'figure', quantity * drop.itemsPerBox)
    : undefined;
  const formId = 'mint-form';
  const sizeGuide = showSizeSelector ? resolveDropSizeGuide(dropId) : null;
  const [sizeInfoOpen, setSizeInfoOpen] = useState(false);
  const sizeInfoRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showSizeSelector && sizeInfoOpen) setSizeInfoOpen(false);
  }, [showSizeSelector, sizeInfoOpen]);

  useDismissibleLayer({
    open: sizeInfoOpen, rootRef: sizeInfoRef, setOpen: setSizeInfoOpen,
    touchStart: false, escapeBehavior: 'consume-unhandled',
  });

  const soldOutButtons = useMemo<MintPanelTerminalButton[]>(() => {
    return secondaryMarketplaceLinksForDropId(dropId || '').map((link) => ({
      key: link.key,
      buttonText: link.label,
      href: link.href,
    }));
  }, [dropId]);
  const isSharedReceiptPoolSoldOut = soldOut && receiptPoolId === MONS_SHOP_RECEIPTS_POOL_ID;
  const terminalAction = soldOut
    ? isSharedReceiptPoolSoldOut
      ? { statusText: 'Sold Out', buttonText: 'Notify me', onClick: onNotifyNextDrops }
      : { statusText: 'Minted Out', buttons: soldOutButtons }
    : null;

  return (
    <MintPanelFrame
      boxMedia={boxMedia}
      dropId={dropId}
      quantity={quantity}
      quantityLabel={quantityLabel}
      renderPreviewPrimary={renderPreviewPrimary}
      previewPrimaryKey={previewPrimaryKey}
    >
      {terminalAction ? (
        <MintPanelTerminalFooter
          title={title}
          dropId={dropId}
          terminalAction={terminalAction}
          marketplaces={!isSharedReceiptPoolSoldOut}
          showPackStatusInfo={showPackStatusInfo}
          packStatusBreakdown={packStatusBreakdown}
          packStatusDisplayLabels={packStatusDisplayLabels}
        />
      ) : (
        <MintPanelPurchaseFooter
          hasControls={showFormControls}
          info={<>
            <MintPanelTitle title={title} dropId={dropId} />
            <MintPanelAvailability remaining={remainingReady ? remaining : undefined} total={total} />
          </>}
          controls={<form
            id={formId}
            className={showFormControls ? 'mint-panel__slider' : 'mint-panel__slider mint-panel__slider--hidden'}
            onSubmit={(event) => {
              event.preventDefault();
              if (discountChecking || form.actionsDisabled) return;
              if (retryDiscount) retryDiscount();
              else void form.handleMint();
            }}
          >
            {showSizeSelector ? (
              <div className="mint-panel__sizes-row">
                <div
                  key={sizeBlinkToken}
                  className={
                    isBlinking
                      ? 'mint-panel__sizes mint-panel__sizes--blink'
                      : 'mint-panel__sizes'
                  }
                  role="radiogroup"
                  aria-label={sizeGuide?.selectionAriaLabel ?? 'Size'}
                >
                  {sizeOptions.map((size) => {
                    const selected = selectedSize === size.key;
                    const unavailable = (sizeAvailability[size.key] ?? 0) <= 0;
                    const classes = ['mint-panel__size'];
                    if (selected) classes.push('mint-panel__size--selected');
                    if (unavailable) classes.push('mint-panel__size--unavailable');
                    return (
                      <button
                        key={size.key}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-disabled={unavailable || undefined}
                        title={unavailable ? 'Currently unavailable' : `${sizeAvailability[size.key] ?? 0} left`}
                        className={classes.join(' ')}
                        onClick={() => toggleSize(size.key)}
                        disabled={controlsBusy || unavailable}
                      >
                        {size.label}
                      </button>
                    );
                  })}
                </div>
                {sizeGuide ? (
                  <div className="mint-panel__size-info-wrap" ref={sizeInfoRef}>
                    <button
                      type="button"
                      className="mint-panel__size-info"
                      aria-label="Size info"
                      aria-expanded={sizeInfoOpen}
                      aria-haspopup="dialog"
                      onClick={() => setSizeInfoOpen((prev) => !prev)}
                    >
                      <FaCircleQuestion aria-hidden="true" focusable="false" size={16} />
                    </button>
                    {sizeInfoOpen ? (
                      <div
                        className="mint-panel__size-popover"
                        role="dialog"
                        aria-label={sizeGuide.dialogAriaLabel}
                      >
                        <table className="mint-panel__size-table">
                          <thead>
                            <tr>
                              <th scope="col" aria-label="Size" />
                              <th scope="col">Body Length</th>
                              <th scope="col">Chest Width</th>
                              <th scope="col">Sleeve Length</th>
                            </tr>
                          </thead>
                          <tbody>
                            {sizeGuide.rows.map((row) => (
                              <tr key={row.size}>
                                <th scope="row">{row.size}</th>
                                <td>{row.bodyLength}</td>
                                <td>{row.chestWidth}</td>
                                <td>{row.sleeveLength}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        <p className="mint-panel__size-quote">
                          No returns; please choose your size carefully.
                        </p>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : showQuantitySlider ? (
              <MintQuantityControl
                quantity={quantity}
                max={maxSelectable}
                quantityLabel={quantityLabel}
                cardQuantityLabel={cardQuantityLabel}
                disabled={controlsBusy}
                onChange={setQuantity}
              />
            ) : null}
          </form>}
          actions={<MintPanelActions
            formId={formId}
            showStripePaymentButton={form.showStripePaymentButton}
            showMintButton={form.showSolanaMintButton}
            stripePaymentPending={form.stripePaymentPending}
            submitBusy={form.submitBusy}
            disabled={form.actionsDisabled || discountChecking}
            stripePaymentDisabled={form.actionsDisabled}
            actionLabel={discountLabel}
            showPrice={!discountLabel}
            walletActionBusy={walletActionBusy}
            revealActionBusy={revealActionBusy}
            useDiscountMint={form.useDiscountMint && !discountLabel}
            showQuantitySlider={showQuantitySlider && !discountLabel}
            quantityLabel={quantityLabel}
            cardQuantityLabel={cardQuantityLabel}
            stripePaymentDisplayPriceLabel={form.stripePaymentDisplayPriceLabel}
            totalPriceLabel={form.totalPriceLabel}
            totalDiscountPriceLabel={form.totalDiscountPriceLabel}
            onStripePayment={form.handleStripePaymentClick}
          />}
        />
      )}
    </MintPanelFrame>
  );
}

function AnnouncementMintPanel(props: AnnouncementMintPanelProps) {
  const quantityLabel = dropAssetCount({ namePrefix: props.boxNamePrefix, figureNamePrefix: undefined }, 'box', 1);
  return (
    <MintPanelFrame
      boxMedia={props.boxMedia}
      dropId={props.dropId}
      quantity={1}
      quantityLabel={quantityLabel}
      renderPreviewPrimary={props.renderPreviewPrimary}
      previewPrimaryKey={props.previewPrimaryKey}
    >
      <MintPanelTerminalFooter {...props} />
    </MintPanelFrame>
  );
}

export function MintPanel(props: MintPanelProps) {
  return props.mode === 'announcement' ? <AnnouncementMintPanel {...props} /> : <PurchaseMintPanel {...props} />;
}
