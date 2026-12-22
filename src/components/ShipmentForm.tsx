import { type ComponentProps, useEffect, useState } from 'react';
import { routeLoader } from '../lib/routeLoading';
import { FormError } from './FormError';

const importDeliveryForm = () => import('./DeliveryForm');
type DeliveryModule = Awaited<ReturnType<typeof importDeliveryForm>>;
let loaded: DeliveryModule | undefined;
let deliveryRequest: Promise<DeliveryModule | null> | undefined;

function loadForm() {
  return deliveryRequest ??= routeLoader(importDeliveryForm)().then(module => {
    loaded = module;
    return module;
  }, () => {
    deliveryRequest = undefined;
    return null;
  });
}

export function ShipmentForm(props: ComponentProps<DeliveryModule['DeliveryForm']>) {
  const [form, setForm] = useState<DeliveryModule | null | undefined>(loaded);
  useEffect(() => {
    if (form === undefined) void loadForm().then(setForm);
  }, [form]);

  if (form === undefined) return <div className="muted small" role="status">Loading shipping form…</div>;
  if (form === null) return <>
    <FormError message="Couldn’t load the shipping form. Try again or refresh the page." />
    <button type="button" onClick={event => {
      event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
      setForm(undefined);
    }}>Retry</button>
  </>;
  const { DeliveryForm } = form;
  return <DeliveryForm {...props} />;
}
