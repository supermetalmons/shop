import type { ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import { LazyRoute, RouteRetry } from '../../components/LazyRoute';
import { ShopHeaderSpacer, ShopHeaderXLink } from '../../components/ShopHeader';
import { nfcPage, retryNfcChildren } from '../productPages';
import type { ShopRouteProps } from './ShopLayout';

type NfcPageProps = ComponentProps<typeof import('../../components/NfcPage').default>;

function NfcContent(props: NfcPageProps) {
  const { module, error, retry } = nfcPage.useModule({ visit: props.link });
  if (error) return <RouteRetry label="the card" recoveryBlocked={props.recoveryBlocked} retry={() => {
    retryNfcChildren(props.link, 'card');
    retry();
  }} />;
  if (!module) return <div className="shop-loading" role="status">Loading…</div>;
  const NfcPage = module.default;
  return <LazyRoute recoveryBlocked={props.recoveryBlocked}>
    <NfcPage {...props} />
  </LazyRoute>;
}

export function ShopNfcPage(props: NfcPageProps) {
  return <div className="drop-page-frame">
    <ShopHeaderSpacer showXLink />
    <NfcContent key={props.link.key} {...props} />
  </div>;
}

export function ArtworkRoute({ route, headerActionsHost }: ShopRouteProps) {
  if (route.nfcLink?.kind !== 'artwork') return null;
  return <>
    {headerActionsHost && createPortal(<ShopHeaderXLink interactive />, headerActionsHost)}
    <ShopNfcPage link={route.nfcLink} />
  </>;
}
