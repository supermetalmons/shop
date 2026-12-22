import { useEffect, useState } from 'react';
import { captureNfcScan, readScannedCode } from '../ethereum/nfcScan';
import { subscribeToNavigation } from '../navigation';
import { resolveAppRoute, type ResolvedAppRoute } from '../routes';

// The registry fixes the product, wallet network and layout for each route path.
const routesEqual = (a: ResolvedAppRoute, b: ResolvedAppRoute): boolean =>
  a.kind === b.kind &&
  a.path === b.path &&
  a.claimDeepLinkCode === b.claimDeepLinkCode &&
  a.nfcLink?.key === b.nfcLink?.key &&
  a.ethereumClaimReceiptId === b.ethereumClaimReceiptId &&
  a.ethereumClaimCode === b.ethereumClaimCode &&
  a.checkoutSearch === b.checkoutSearch &&
  a.expectedPasskeyWallet === b.expectedPasskeyWallet &&
  a.passkeyWalletChainId === b.passkeyWalletChainId &&
  a.ethereumCheckoutReturnId === b.ethereumCheckoutReturnId;

function resolveCurrentRoute(): ResolvedAppRoute {
  captureNfcScan(window);
  const route = resolveAppRoute(window.location, (tokenId, testnet) => readScannedCode(window, tokenId, testnet));
  if (route.replacementHref) {
    window.history.replaceState(window.history.state, '', route.replacementHref);
  }
  return route;
}

export function useAppRoute(): ResolvedAppRoute {
  const [route, setRoute] = useState(resolveCurrentRoute);

  useEffect(() => subscribeToNavigation(() => {
    const nextRoute = resolveCurrentRoute();
    setRoute(currentRoute => routesEqual(currentRoute, nextRoute) ? currentRoute : nextRoute);
  }), []);

  return route;
}
