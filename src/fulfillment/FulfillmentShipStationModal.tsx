import { useMemo } from 'react';
import { FiAlertTriangle } from 'react-icons/fi';
import type {
  FulfillmentOrder,
  FulfillmentShipStationRate,
  ShipStationMoney,
  ShipStationEditableAddressField,
} from '../types';
import { useOverlayScrollLock } from '../hooks/useOverlayScrollLock';
import {
  fulfillmentShipStationDeliveryText, groupFulfillmentShipStationRates, prepareFulfillmentShipStationRates,
} from '../lib/fulfillmentShipStationRates';
import { fulfillmentShipStationAddressFieldRequired } from '../lib/fulfillmentShipStationAddress';
import { Modal } from '../components/Modal';
import { SHIPSTATION_PACKAGE_FIELDS } from './shipStationWorkflow';
import { useShipStationWorkflow, type ShipStationWorkflowOptions } from './useShipStationWorkflow';

const SHIPSTATION_AWAITING_SHIPMENT_URL = 'https://ship.shipstation.com/orders/awaiting-shipment';

const SHIPSTATION_ADDRESS_FIELDS: Record<
  ShipStationEditableAddressField,
  { label: string; autoComplete: string }
> = {
  name: { label: 'Recipient name', autoComplete: 'name' },
  address_line1: { label: 'Address line 1', autoComplete: 'address-line1' },
  address_line2: { label: 'Address line 2', autoComplete: 'address-line2' },
  address_line3: { label: 'Address line 3', autoComplete: 'address-line3' },
  city_locality: { label: 'City', autoComplete: 'address-level2' },
  state_province: { label: 'State / province', autoComplete: 'address-level1' },
  postal_code: { label: 'Postal code', autoComplete: 'postal-code' },
  country_code: { label: 'Country code', autoComplete: 'country' },
};

function formatShipStationMoney(money: ShipStationMoney | undefined): string {
  if (!money) return '—';
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: money.currency.toUpperCase(),
    }).format(money.amount);
  } catch {
    return `${money.amount.toFixed(2)} ${money.currency.toUpperCase()}`;
  }
}

function ShipStationRateOption({
  rate,
  detail,
  selected,
  onSelect,
}: {
  rate: FulfillmentShipStationRate;
  detail?: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <label className={`shipstation-rate-option${selected ? ' shipstation-rate-option--selected' : ''}`}>
      <input
        type="radio"
        name="shipstation-rate"
        value={rate.rateId}
        checked={selected}
        onChange={onSelect}
      />
      <span className="shipstation-rate-option__body">
        <span className="shipstation-rate-option__main">
          <span>
            <strong>{rate.carrierName}</strong>
            <span className="muted"> · {rate.serviceName}</span>
          </span>
          <strong>{formatShipStationMoney(rate.totalAmount)}</strong>
        </span>
        {detail ? <span className="muted small">{detail}</span> : null}
        <span className="muted small">
          {fulfillmentShipStationDeliveryText(rate)}
          {rate.guaranteedService ? ' · Guaranteed' : ''}
        </span>
        {rate.warningMessages.map((warning, warningIndex) => (
          <span key={`${rate.rateId}:${warningIndex}`} className="shipstation-rate-option__warning small">
            {warning}
          </span>
        ))}
      </span>
    </label>
  );
}

type FulfillmentShipStationModalProps = ShipStationWorkflowOptions & {
  suspended: boolean;
  api?: Parameters<typeof useShipStationWorkflow>[1];
};

type Workflow = ReturnType<typeof useShipStationWorkflow>;
type Step = Workflow['step'];
type Phase<P extends Step['phase']> = Extract<Step, { phase: P }>;

function LabelSummary({ label, phase, checkedError }: {
  label: FulfillmentOrder['shipstationLabel'];
  phase: Step['phase'];
  checkedError: Workflow['checkedError'];
}) {
  if (!label) return null;
  if (phase === 'void-review') return (
    <div className="shipstation-review shipstation-review--void" role="alert">
      <div className="shipstation-review__title">Void this label?</div>
      <div className="small">
        This cannot be undone. ShipStation will request a carrier refund when applicable, but approval and timing depend on the carrier.
      </div>
      {label.trackingNumber ? (
        <div className="muted small">Tracking {label.trackingNumber}</div>
      ) : null}
    </div>
  );
  if (label.status === 'error') return (
    <div className="shipstation-label-summary shipstation-label-summary--error" role="alert">
      <strong className="shipstation-label-warning">
        <FiAlertTriangle aria-hidden="true" /> ShipStation label error
      </strong>
      <div className="small">
        {checkedError?.canRetry
          ? 'ShipStation now shows this shipment as pending. Confirm the package hasn’t shipped before buying another label.'
          : checkedError
            ? 'The error is still present. Review the shipment and any postage charges in ShipStation, then check again.'
            : 'ShipStation may have charged for this label. Check its status before buying another label.'}
      </div>
      <div className="shipstation-label-summary__details">
        <span>Shipment {label.shipmentId}</span>
        <span>Label {label.labelId}</span>
        {label.trackingNumber ? <span>Tracking {label.trackingNumber}</span> : null}
      </div>
    </div>
  );
  return (
    <div className="shipstation-label-summary" aria-live="polite">
      <div className="shipstation-label-summary__heading">
        {label.status === 'processing'
          ? 'Label purchase is processing'
          : label.status === 'completed'
            ? 'Label purchased'
            : 'Previous label was voided'}
      </div>
      {label.status !== 'voided' ? (
        <div className="shipstation-label-summary__details">
          <span>
            {[label.carrierName || label.carrierCode,
              label.serviceName || label.serviceCode]
              .filter(Boolean)
              .join(' · ') || 'Carrier details pending'}
          </span>
          {label.totalCost ? (
            <span>{formatShipStationMoney(label.totalCost)}</span>
          ) : null}
          {label.trackingNumber ? (
            <span>Tracking {label.trackingNumber}</span>
          ) : null}
        </div>
      ) : phase === 'rates' ? (
        <div className="muted small">Get fresh rates to purchase another label.</div>
      ) : null}
    </div>
  );
}

function ConfirmationForm({ confirmation }: { confirmation: NonNullable<Phase<'unknown'>['confirmation']> }) {
  const invalid = Boolean(confirmation.labelId.trim() && !confirmation.valid);
  return (
    <div className="shipstation-review">
      <div className="shipstation-review__title">Confirm the purchased label</div>
      <div className="small" role="status">
        Verify the postage charge and label for shipment <strong>{confirmation.shipmentId}</strong> in
        ShipStation, then paste the exact label ID. Confirming links that label without buying postage.
      </div>
      <label className="shipstation-review__label-id">
        <span className="muted small">ShipStation label ID</span>
        <input
          type="text"
          placeholder="Paste the label ID"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={invalid}
          value={confirmation.labelId}
          onChange={event => confirmation.edit?.(event.target.value)}
          disabled={!confirmation.edit}
        />
      </label>
      {invalid ? (
        <div className="error" role="alert">Enter up to 64 letters, numbers, hyphens or underscores.</div>
      ) : null}
      <button type="button" disabled={!confirmation.confirm} onClick={confirmation.confirm}>
        Confirm existing label
      </button>
    </div>
  );
}

function PackageFields({ draft, edit }: Phase<'rates'>['parcel']) {
  if (!draft) return <div className="muted small">Package details will be loaded from ShipStation when you get rates.</div>;
  return (
    <div className="shipstation-package">
      {SHIPSTATION_PACKAGE_FIELDS.map((field) => (
        <label key={field.key} className="shipstation-package-field">
          <span className="muted small">{field.label}</span>
          <input
            type="text"
            inputMode="decimal"
            value={draft[field.key]}
            onChange={(evt) => edit?.(field.key, evt.target.value)}
            disabled={!edit}
            aria-label={field.ariaLabel}
            autoComplete="off"
          />
        </label>
      ))}
    </div>
  );
}

function PurchaseReview({ rates, selected }: Phase<'review'>['quote']) {
  const { detailByRateId } = useMemo(() => prepareFulfillmentShipStationRates(rates), [rates]);
  const detail = detailByRateId.get(selected.rateId);
  return (
    <div className="shipstation-review">
      <div className="shipstation-review__title">Review label purchase</div>
      <div className="shipstation-review__row">
        <span>Carrier</span>
        <strong>{selected.carrierName}</strong>
      </div>
      <div className="shipstation-review__row">
        <span>Service</span>
        <strong>{selected.serviceName}</strong>
      </div>
      <div className="shipstation-review__row shipstation-review__row--total">
        <span>Total charge</span>
        <strong>{formatShipStationMoney(selected.totalAmount)}</strong>
      </div>
      {detail ? (
        <div className="muted small">{detail}</div>
      ) : null}
      <div className="muted small">The charge is made through your ShipStation account.</div>
    </div>
  );
}

function RatePicker({ quote }: { quote: Phase<'quoted'> }) {
  const { rates, detailByRateId } = useMemo(() => prepareFulfillmentShipStationRates(quote.rates), [quote.rates]);
  const { recommendedRates, otherRates, selectedOtherRate } = groupFulfillmentShipStationRates(rates, quote.selected.rateId);
  const option = (rate: FulfillmentShipStationRate) => (
    <ShipStationRateOption key={rate.rateId} rate={rate} detail={detailByRateId.get(rate.rateId)}
      selected={rate.rateId === quote.selected.rateId} onSelect={() => quote.select(rate.rateId)} />
  );
  return (
    <div className="shipstation-rate-picker">
      <div className="shipstation-rate-picker__head">
        <div id="shipstation-lowest-prices-label" className="shipstation-rate-section__label">Lowest prices</div>
        {otherRates.length ? (
          <button type="button" className="link small shipstation-rate-toggle"
            aria-expanded={quote.expanded} aria-controls="shipstation-rate-options" onClick={quote.toggle}>
            {quote.expanded ? 'Show fewer' : `Show all ${rates.length} rates`}
          </button>
        ) : null}
      </div>
      <div id="shipstation-rate-options" className="shipstation-rate-groups" role="radiogroup" aria-label="Shipping rates">
        <div className="shipstation-rate-section" role="group" aria-labelledby="shipstation-lowest-prices-label">
          <div className="shipstation-rate-list">{recommendedRates.map(option)}</div>
        </div>
        {quote.expanded ? (
          <div className="shipstation-rate-section" role="group" aria-labelledby="shipstation-other-rates-label">
            <div id="shipstation-other-rates-label" className="shipstation-rate-section__label">Other rates</div>
            <div className="shipstation-rate-list">{otherRates.map(option)}</div>
          </div>
        ) : selectedOtherRate ? (
          <div className="shipstation-rate-section" role="group" aria-labelledby="shipstation-selected-rate-label">
            <div id="shipstation-selected-rate-label" className="shipstation-rate-section__label">Selected rate</div>
            <div className="shipstation-rate-list">{option(selectedOtherRate)}</div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function InvalidRates({ step }: { step: Phase<'rates' | 'quoted' | 'review'> }) {
  if (!step.invalidRates.length) return null;
  return (
    <div className="error shipstation-invalid-rates" role="status">
      <strong>
        {step.phase !== 'rates'
          ? 'Some ShipStation rates couldn’t be processed'
          : 'ShipStation couldn’t quote these services'}
      </strong>
      {step.invalidRates.map((rate, rateIndex) => (
        <div
          key={`${rate.carrierId}:${rate.serviceCode}:${rateIndex}`}
          className="shipstation-invalid-rate"
        >
          <span>
            {[rate.carrierName, rate.serviceName].filter(Boolean).join(' · ')}
          </span>
          {rate.errorMessages.map((message, messageIndex) => (
            <span key={`${rateIndex}:${messageIndex}`}>{message}</span>
          ))}
        </div>
      ))}
    </div>
  );
}

function AddressCorrection({ correction }: { correction: NonNullable<Phase<'add'>['correction']> }) {
  return (
    <div className="shipstation-address-correction" role="group" aria-label="Temporary ShipStation address corrections">
      <div className="shipstation-address-correction__heading">Correct the ShipStation address</div>
      <div className="muted small">
        {correction.baseline
          ? 'These changes apply only to the ShipStation shipment and do not update the saved fulfillment address.'
          : 'The saved address is hidden for this account. Enter the requested values for this ShipStation shipment only.'}
      </div>
      <div className="shipstation-address-correction__fields">
        {correction.visibleFields.map((field) => {
          const config = SHIPSTATION_ADDRESS_FIELDS[field];
          const required = fulfillmentShipStationAddressFieldRequired(field, correction.draft.country_code);
          return (
            <label key={field} className="shipstation-address-correction__field">
              <span className="muted small">
                {config.label}{required ? '' : ' (optional)'}
              </span>
              <input
                type="text"
                value={correction.draft[field]}
                onChange={(evt) => correction.edit?.(field, evt.target.value)}
                maxLength={field === 'country_code' ? 2 : 50}
                required={required}
                disabled={!correction.edit}
                autoComplete={config.autoComplete}
                aria-label={config.label}
              />
            </label>
          );
        })}
      </div>
    </div>
  );
}

function StepDetails({ step }: { step: Step }) {
  switch (step.phase) {
    case 'unlinked':
    case 'unknown':
      if (step.phase === 'unknown' && step.confirmation) return <ConfirmationForm confirmation={step.confirmation} />;
      return (
        <div className="shipstation-notice" role="status">
          {step.phase === 'unknown'
            ? 'ShipStation may already have charged for this label. Check its status before taking any other action.'
            : 'This order has no linked shipment. Check the label in ShipStation before continuing.'}
        </div>
      );
    case 'multi-package':
      return (
        <div className="shipstation-notice">
          {step.count
            ? `This shipment has ${step.count} packages.`
            : 'This shipment does not have a single package.'}{' '}
          Buy its label in ShipStation. The in-app flow supports one package only.
        </div>
      );
    case 'review':
    case 'purchasing':
      if (!step.quote) return (
        <div className="shipstation-notice" role="status">
          The package changed after submission. Waiting for ShipStation to confirm the label purchase.
        </div>
      );
      return <>
        <PackageFields draft={step.quote.draft} />
        <PurchaseReview {...step.quote} />
        {step.phase === 'review' && <InvalidRates step={step} />}
      </>;
    case 'rates':
    case 'quoted':
    case 'add':
      return <>
        <PackageFields {...step.parcel} />
        {step.phase === 'quoted' && <RatePicker quote={step} />}
        {step.phase !== 'add' && <InvalidRates step={step} />}
      </>;
    default:
      return null;
  }
}

function StepActions({ step, busy, labelError }: { step: Step; busy: boolean; labelError: boolean }) {
  switch (step.phase) {
    case 'inactive':
    case 'unlinked':
    case 'multi-package':
      return null;
    case 'add':
      return <button type="button" disabled={!step.add} onClick={step.add}>{busy ? 'Adding…' : 'Add to ShipStation'}</button>;
    case 'rates':
      return <button type="button" disabled={!step.getRates} onClick={step.getRates}>
        {busy ? 'Getting rates…' : step.refresh ? 'Refresh rates' : 'Get rates'}
      </button>;
    case 'quoted':
      return <button type="button" onClick={step.review}>Review purchase</button>;
    case 'review':
      return <>
        <button type="button" className="secondary-light" onClick={step.back}>Back</button>
        <button type="button" onClick={step.confirm}>Confirm purchase · {formatShipStationMoney(step.quote.selected.totalAmount)}</button>
      </>;
    case 'purchasing':
      return <>
        {step.quote && <button type="button" className="secondary-light" disabled>Back</button>}
        <button type="button" disabled>Purchasing…</button>
      </>;
    case 'check':
    case 'unknown':
      return <button type="button" onClick={step.check} disabled={!step.check}>
        {busy ? 'Checking…' : labelError ? 'Check label status' : 'Check purchase status'}
      </button>;
    case 'label':
      return <>
        <button type="button" className="secondary-light shipstation-void-button" onClick={step.reviewVoid} disabled={!step.reviewVoid}>
          Void label
        </button>
        <button type="button" onClick={step.download} disabled={!step.download}>{busy ? 'Preparing PDF…' : 'Download PDF'}</button>
      </>;
    case 'void-review':
      return <>
        <button type="button" className="secondary-light" onClick={step.back} disabled={!step.back}>Back</button>
        <button type="button" className="shipstation-void-confirm" onClick={step.confirm} disabled={!step.confirm}>
          {busy ? 'Voiding…' : 'Confirm void'}
        </button>
      </>;
  }
}

export function FulfillmentShipStationModal({ suspended, api, ...props }: FulfillmentShipStationModalProps) {
  const { order } = props;
  useOverlayScrollLock({ active: order !== null && !suspended });
  const { step, busy, error, checkedError, close } = useShipStationWorkflow(props, api);
  const label = order?.shipstationLabel;
  const labelError = label?.status === 'error';
  return (
    <Modal
      open={order !== null}
      title={order ? `Print label · Order ${order.deliveryId}` : 'Print label'}
      onClose={close}
      showCloseButton={false}
      closeOnEscape={!busy}
      suspended={suspended}
    >
      <div className="modal-form">
        {order && step.phase !== 'inactive' && (
          <div className="fulfillment-shipstation">
            {order.shipstationShipmentId ? (
              <div className="shipstation-header-actions">
                <a
                  className="link small no-focus-style"
                  href={labelError || step.phase === 'unknown' ? 'https://ship.shipstation.com/' : SHIPSTATION_AWAITING_SHIPMENT_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View on ShipStation
                </a>
              </div>
            ) : null}
            <LabelSummary label={label} phase={step.phase} checkedError={checkedError} />
            <StepDetails step={step} />
          </div>
        )}
        {error && <div className="error">{error}</div>}
        {step.phase === 'add' && step.correction && <AddressCorrection correction={step.correction} />}
        <div className="row row--end">
          <button type="button" className="secondary-light" onClick={close} disabled={busy}>Cancel</button>
          <StepActions step={step} busy={busy} labelError={labelError} />
        </div>
      </div>
    </Modal>
  );
}
