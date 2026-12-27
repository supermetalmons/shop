import type { ComponentType, ReactNode } from 'react';
import { deferredModule } from '../hooks/deferredModule';
import type { ClaimFormProps } from './ClaimForm';
import type { DeliveryFormProps } from './DeliveryForm';
import { FormError } from './FormError';
import type { ReceiptTransferFormProps } from './ReceiptTransferForm';

function deferredForm<Props extends object>(
  label: string,
  importForm: () => Promise<ComponentType<Props>>,
  pendingActions?: (props: Props) => ReactNode,
) {
  const { preload, useModule } = deferredModule(importForm);

  function DeferredForm(props: Props) {
    const { module: Form, error, retry } = useModule();
    if (Form) return <Form {...props} />;
    return <>
      {!error ? <div className="muted small" role="status">Loading {label} form…</div> : <>
        <FormError message={`Couldn’t load the ${label} form. Try again or refresh the page.`} />
        <button type="button" onClick={event => {
          event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
          retry();
        }}>Retry</button>
      </>}
      {pendingActions?.(props)}
    </>;
  }

  return { Form: DeferredForm, preload: () => preload().catch(() => null) };
}

export const { Form: ShipmentForm, preload: loadShipmentForm } = deferredForm<DeliveryFormProps>(
  'shipping',
  async () => (await import('./DeliveryForm')).DeliveryForm,
);

export const { Form: ClaimForm, preload: loadClaimForm } = deferredForm<ClaimFormProps>(
  'claim',
  async () => (await import('./ClaimForm')).ClaimForm,
);

export const { Form: ReceiptTransferForm, preload: loadTransferForm } = deferredForm<ReceiptTransferFormProps>(
  'receipt transfer',
  async () => (await import('./ReceiptTransferForm')).ReceiptTransferForm,
  props => <button type="button" onClick={props.onCancel}>Cancel</button>,
);
