import { DMX_PRODUCTS, type DmxProduct } from '../../shared/ethereum/dmxProducts';
import { ETHEREUM_111K_DROP_ID } from '../../shared/ethereum/protocol';
import { listFrontendDrops, type DropFamily, type FrontendDropConfig } from '../config/deployment';
import {
  LITTLE_SWAG_BOXES_BOX_PREVIEW_IMAGE_URL, LITTLE_SWAG_BOXES_PREVIEW_ASPECT_RATIO,
  PONCHO_DRIFELLA_PACK_PREVIEW_ASPECT_RATIO, PONCHO_DRIFELLA_PACK_TIGHT_IMAGE_URL,
} from '../config/dropMediaDefaults';
import { DMX_CABINET_IMAGE } from '../ethereum/dmxVendingMedia';
import {
  dropPath, listUpcomingDropRoutes, resolveFrontendDropByPath, resolveUpcomingDropRouteByPath,
  type UpcomingDropRouteConfig,
} from '../lib/dropConfig';

export const dmxCover = {
  title: 'Divination Machina X',
  previewImageUrl: 'https://cdn.lil.org/nft/dmx/vending.webp',
  previewAspectRatio: 1024 / 1536,
};

export const ethereum111k = { page: '111k', dropId: ETHEREUM_111K_DROP_ID, chainId: 11155111 } as const;

type EthereumProduct =
  | (DmxProduct & { page: 'dmx'; previewImageUrl: string })
  | typeof ethereum111k;

type Cover = Pick<UpcomingDropRouteConfig, 'previewImageUrl' | 'previewAspectRatio'>;

const packCovers: Partial<Record<DropFamily, Cover>> = {
  little_swag_boxes: {
    previewImageUrl: LITTLE_SWAG_BOXES_BOX_PREVIEW_IMAGE_URL,
    previewAspectRatio: LITTLE_SWAG_BOXES_PREVIEW_ASPECT_RATIO,
  },
  poncho_drifella: {
    previewImageUrl: PONCHO_DRIFELLA_PACK_TIGHT_IMAGE_URL,
    previewAspectRatio: PONCHO_DRIFELLA_PACK_PREVIEW_ASPECT_RATIO,
  },
};

export type StorefrontProduct = {
  path: string;
  title: string;
  dropFamily: DropFamily;
  cover?: Cover;
  testnet: boolean;
} & (
  | { kind: 'drop'; drop: FrontendDropConfig; upcoming: null; ethereum?: never }
  | { kind: 'upcoming'; drop: null; upcoming: UpcomingDropRouteConfig; ethereum?: never }
  | { kind: 'ethereum-drop'; drop: null; upcoming: null; ethereum: EthereumProduct }
);

function buildStorefront() {
  const products = new Map<string, StorefrontProduct>();
  function register(product: StorefrontProduct) {
    if (products.has(product.path)) throw new Error(`Duplicate storefront product: ${product.path}`);
    products.set(product.path, product);
  }
  const drops = listFrontendDrops();
  const paths = new Set([
    ...drops.map(drop => dropPath(drop.dropId)),
    ...listUpcomingDropRoutes().map(route => route.path),
  ]);
  for (const path of paths) {
    const drop = resolveFrontendDropByPath(path, { drops });
    const upcoming = resolveUpcomingDropRouteByPath(path);
    if (drop) {
      register({
        kind: 'drop', path, drop, upcoming: null, dropFamily: drop.dropFamily,
        title: drop.displayName || drop.collectionName, testnet: drop.solanaCluster !== 'mainnet-beta',
        cover: upcoming ?? packCovers[drop.dropFamily],
      });
    } else if (upcoming) {
      register({
        kind: 'upcoming', path, drop: null, upcoming, dropFamily: upcoming.dropFamily,
        title: upcoming.title, testnet: upcoming.solanaCluster !== undefined && upcoming.solanaCluster !== 'mainnet-beta',
        cover: upcoming,
      });
    }
  }
  for (const product of Object.values(DMX_PRODUCTS)) {
    register({
      kind: 'ethereum-drop', path: dropPath(product.dropId), drop: null, upcoming: null,
      title: dmxCover.title, dropFamily: 'divination_machina_x', testnet: product.chainId !== 1,
      cover: dmxCover, ethereum: { ...product, page: 'dmx', previewImageUrl: DMX_CABINET_IMAGE },
    });
  }
  register({
    kind: 'ethereum-drop', path: dropPath(ethereum111k.dropId), drop: null, upcoming: null,
    title: '111K', dropFamily: '111k', testnet: true, ethereum: ethereum111k,
  });
  return products;
}

export const storefrontProducts: ReadonlyMap<string, StorefrontProduct> = buildStorefront();
