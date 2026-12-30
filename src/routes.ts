import type { SolanaCluster } from './config/deployment';
import { LEGACY_DROP_ROUTE_ALIASES } from './lib/dropConfig';
import { storefrontProducts, type StorefrontProduct } from './shop/products';
import { normalizePathname } from './navigation';
import { isMainnetOnlyStaffWallet } from '../shared/fulfillmentAccess';
import { isEthereumCrateReceiptTokenId } from '../shared/ethereum/protocol';
import { resolveNfcLink, type NfcLink } from './ethereum/tarotLink';

const NEUTRAL_WALLET_CLUSTER: SolanaCluster = 'mainnet-beta';

type PackWipExperience = 'card_nft_2' | 'little_swag_boxes' | 'poncho_drifella';
export type ShopWipExperience = PackWipExperience | 'doge_day_2026' | 'clear_cards' | 'mi_note_cards' | 'mi_note_cards_demo';

type WipRouteDefinition = {
  path: string;
  experience: ShopWipExperience;
  dropId?: string;
};

export const WIP_ROUTES: readonly WipRouteDefinition[] = [
  { path: '/card_nft_2/wip', experience: 'card_nft_2', dropId: 'card_nft_2' },
  {
    path: '/little_swag_boxes/wip',
    experience: 'little_swag_boxes',
    dropId: 'little_swag_boxes',
  },
  {
    path: '/poncho_drifella/wip',
    experience: 'poncho_drifella',
    dropId: 'poncho_drifella',
  },
  { path: '/doge_day_2026/wip', experience: 'doge_day_2026' },
  { path: '/clear_cards/wip', experience: 'clear_cards' },
  { path: '/mi_note_cards/wip', experience: 'mi_note_cards' },
  { path: '/mi_note_cards_devnet/wip', experience: 'mi_note_cards_demo' },
];

type RouteAlias = {
  targetPath: string;
  replaceUrl: boolean;
};

const APP_ROUTE_ALIASES: Readonly<Record<string, RouteAlias>> = {
  '/111111': { targetPath: '/111k/relics', replaceUrl: true },
  '/ff': { targetPath: '/fulfillment', replaceUrl: true },
  '/fullfillment': { targetPath: '/fulfillment', replaceUrl: true },
  '/notify-me': { targetPath: '/notify_me', replaceUrl: true },
  ...LEGACY_DROP_ROUTE_ALIASES,
};

type StandaloneRouteKind =
  | 'home'
  | 'checkout'
  | 'claim'
  | 'nfc'
  | 'passkey-wallet'
  | 'fulfillment'
  | 'notify'
  | 'direct-payment'
  | 'wip';

type RouteState = {
  shopPath: string;
  replacementHref: string | null;
  claimDeepLinkCode: string | null;
  nfcLink: NfcLink | null;
  wipExperience: ShopWipExperience | null;
  walletCluster: SolanaCluster;
  ethereumClaimReceiptId?: string;
  ethereumClaimCode?: string;
  checkoutId?: string;
  checkoutSearch?: string;
  expectedPasskeyWallet?: string;
  passkeyWalletChainId?: 1 | 11155111 | null;
  ethereumCheckoutReturnId?: string;
};

type StandaloneRoute = {
  kind: StandaloneRouteKind;
  path: string;
  drop: null;
  upcoming: null;
  ethereum?: never;
  testnet?: never;
  title?: never;
  dropFamily?: never;
};

export type ResolvedAppRoute = RouteState & (StorefrontProduct | StandaloneRoute);

type AppRouteLocation = {
  pathname: string;
  search?: string;
  hash?: string;
};

const WIP_ROUTE_BY_PATH = new Map(WIP_ROUTES.map((route) => [route.path, route]));

function routeState(path: string, replacementHref: string | null): RouteState {
  return {
    shopPath: path,
    replacementHref,
    claimDeepLinkCode: null,
    nfcLink: null,
    wipExperience: null,
    walletCluster: NEUTRAL_WALLET_CLUSTER,
  };
}

function createRoute(
  kind: StandaloneRouteKind,
  path: string,
  replacementHref: string | null,
  overrides: Partial<RouteState> = {},
): ResolvedAppRoute {
  return { ...routeState(path, replacementHref), kind, path, drop: null, upcoming: null, ...overrides };
}

function ethereumReturnParams(search: string) {
  const params = new URLSearchParams(search);
  const receiptId = params.get('receiptId') ?? '';
  const claimCode = params.get('claim') ?? '';
  const validClaim = isEthereumCrateReceiptTokenId(receiptId) && /^[0-9a-fA-F]{12}$/.test(claimCode);
  return {
    ethereumCheckoutReturnId: params.get('checkout_id') ?? undefined,
    ...(validClaim ? { ethereumClaimReceiptId: receiptId, ethereumClaimCode: claimCode.toUpperCase() } : {}),
  };
}

export function resolveAppRoute(location: AppRouteLocation, savedNfcCode?: (tokenId: number, testnet: boolean) => string | null): ResolvedAppRoute {
  const requestedPath = normalizePathname(location.pathname);
  const search = location.search || '';
  const hash = location.hash || '';

  if (requestedPath === '/claim') {
    return createRoute('claim', '/', null, {
      claimDeepLinkCode: new URLSearchParams(search).get('code') ?? '',
    });
  }

  if (requestedPath === '/wallet') {
    const expectedWallet = new URLSearchParams(hash.slice(1)).get('wallet');
    const networks = new URLSearchParams(search).getAll('network');
    const chainId = networks.length === 0 || networks.length === 1 && networks[0] === 'sepolia'
      ? undefined : networks.length === 1 && networks[0] === 'mainnet' ? 1 : null;
    return createRoute('passkey-wallet', requestedPath, null, {
      ...(expectedWallet === null ? {} : { expectedPasskeyWallet: expectedWallet }),
      ...(chainId === undefined ? {} : { passkeyWalletChainId: chainId }),
    });
  }

  if (requestedPath === '/nfc') {
    return createRoute('nfc', requestedPath, null, {
      nfcLink: resolveNfcLink(search, savedNfcCode),
    });
  }

  const alias = APP_ROUTE_ALIASES[requestedPath];
  const path = alias?.targetPath || requestedPath;
  const replacementHref = alias?.replaceUrl ? `${path}${search}${hash}` : null;

  if (path === '/') return createRoute('home', path, replacementHref);
  if (path === '/fulfillment') return createRoute('fulfillment', path, replacementHref);
  if (path === '/notify_me') return createRoute('notify', path, replacementHref);
  if (path === '/111k/relics' || path === '/111k/relics_devnet') {
    return createRoute('direct-payment', path, replacementHref);
  }
  if (path === '/checkout' || path.startsWith('/checkout/')) {
    return createRoute('checkout', path, replacementHref, {
      checkoutId: path === '/checkout' ? undefined : path.slice('/checkout/'.length),
      checkoutSearch: search,
    });
  }
  const wipRoute = WIP_ROUTE_BY_PATH.get(path);
  if (wipRoute) {
    return createRoute('wip', path, replacementHref, {
      shopPath: '/',
      wipExperience: wipRoute.experience,
    });
  }

  const product = storefrontProducts.get(path);
  if (product) {
    return {
      ...routeState(path, replacementHref),
      ...product,
      walletCluster: product.drop?.solanaCluster ?? product.upcoming?.solanaCluster ?? NEUTRAL_WALLET_CLUSTER,
      ...(product.ethereum?.page === '111k' ? ethereumReturnParams(search) : {}),
    };
  }

  return createRoute('home', '/', `/${search}${hash}`);
}

export function walletVisibleShopRoute(
  route: ResolvedAppRoute,
  connectedWallet: string | null | undefined,
  staffWallet: string | null | undefined,
): ResolvedAppRoute {
  if (
    (isMainnetOnlyStaffWallet(connectedWallet) || isMainnetOnlyStaffWallet(staffWallet)) &&
    (route.testnet || route.nfcLink?.kind === 'tarot' && route.nfcLink.request.testnet ||
      route.wipExperience === 'mi_note_cards_demo')
  ) return resolveAppRoute({ pathname: '/' });
  return route;
}
