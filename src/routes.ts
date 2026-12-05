import type { FrontendDropConfig, SolanaCluster } from './config/deployment';
import {
  LEGACY_DROP_ROUTE_ALIASES,
  resolveFrontendDropByPath,
  resolveUpcomingDropRouteByPath,
  type UpcomingDropRouteConfig,
} from './lib/dropConfig';
import { normalizePathname } from './navigation';
import { isMainnetOnlyStaffWallet } from '../shared/fulfillmentAccess';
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

type AppRouteKind =
  | 'home'
  | 'drop'
  | 'ethereum-drop'
  | 'checkout'
  | 'upcoming'
  | 'claim'
  | 'nfc'
  | 'passkey-wallet'
  | 'fulfillment'
  | 'notify'
  | 'direct-payment'
  | 'wip';

export type ResolvedAppRoute = {
  kind: AppRouteKind;
  path: string;
  shopPath: string;
  replacementHref: string | null;
  claimDeepLinkCode: string | null;
  nfcLink: NfcLink | null;
  drop: FrontendDropConfig | null;
  upcoming: UpcomingDropRouteConfig | null;
  wipExperience: ShopWipExperience | null;
  walletCluster: SolanaCluster;
  ethereumDropId?: '111k_devnet' | 'divination_machina_x_testnet';
  ethereumClaimReceiptId?: string;
  ethereumClaimCode?: string;
  checkoutId?: string;
  checkoutSearch?: string;
  expectedPasskeyWallet?: string;
  passkeyWalletChainId?: 1 | 11155111 | null;
  ethereumCheckoutReturnId?: string;
};

type AppRouteLocation = {
  pathname: string;
  search?: string;
  hash?: string;
};

const WIP_ROUTE_BY_PATH = new Map(WIP_ROUTES.map((route) => [route.path, route]));

function createRoute(
  kind: AppRouteKind,
  path: string,
  replacementHref: string | null,
  overrides: Partial<ResolvedAppRoute> = {},
): ResolvedAppRoute {
  return {
    kind,
    path,
    shopPath: path,
    replacementHref,
    claimDeepLinkCode: null,
    nfcLink: null,
    drop: null,
    upcoming: null,
    wipExperience: null,
    walletCluster: NEUTRAL_WALLET_CLUSTER,
    ...overrides,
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
  if (path === '/divination_machina_x_testnet') {
    return createRoute('ethereum-drop', path, replacementHref, { ethereumDropId: 'divination_machina_x_testnet' });
  }
  if (path === '/111k_devnet') {
    const params = new URLSearchParams(search);
    const receiptId = params.get('receiptId') ?? '';
    const claimCode = params.get('claim') ?? '';
    const validClaim = /^200[0-9]{4}$/.test(receiptId) && Number(receiptId) > 2_000_000 && Number(receiptId) <= 2_005_555 && /^[0-9a-fA-F]{12}$/.test(claimCode);
    return createRoute('ethereum-drop', path, replacementHref, {
      ethereumDropId: '111k_devnet',
      ethereumCheckoutReturnId: params.get('checkout_id') ?? undefined,
      ...(validClaim ? { ethereumClaimReceiptId: receiptId, ethereumClaimCode: claimCode.toUpperCase() } : {}),
    });
  }

  const wipRoute = WIP_ROUTE_BY_PATH.get(path);
  if (wipRoute) {
    return createRoute('wip', path, replacementHref, {
      shopPath: '/',
      wipExperience: wipRoute.experience,
    });
  }

  const upcoming = resolveUpcomingDropRouteByPath(path);
  const drop = resolveFrontendDropByPath(path);
  if (drop && (path === `/${drop.dropId}` || upcoming !== null)) {
    return createRoute('drop', path, replacementHref, {
      drop,
      walletCluster: drop.solanaCluster,
    });
  }

  if (upcoming) {
    return createRoute('upcoming', path, replacementHref, {
      upcoming,
      walletCluster: upcoming.solanaCluster,
    });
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
    (route.drop?.solanaCluster === 'devnet' || route.upcoming?.solanaCluster === 'devnet' ||
      route.kind === 'ethereum-drop' || route.nfcLink?.kind === 'tarot' && route.nfcLink.request.testnet ||
      route.wipExperience === 'mi_note_cards_demo')
  ) return resolveAppRoute({ pathname: '/' });
  return route;
}
