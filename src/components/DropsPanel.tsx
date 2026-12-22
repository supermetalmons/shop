import type { MouseEvent } from 'react';
import { navigate } from '../navigation';
import { CARD_NFT_2_PACK_IMAGES, type CardNft2PackImage } from '../lib/cardNft2Packs';
import type { DropFamily } from '../config/deployment';
import { dropPath } from '../lib/dropConfig';
import { storefrontProducts, type StorefrontProduct } from '../shop/products';

type DropPanelImageDimensions = {
  width: number;
  height: number;
};

const CARD_NFT_BINDER_FLAT_IMAGE_URL = 'https://cdn.lil.org/nft/card_nft_binder/flat.webp';
const CARD_NFT_BINDER_FLAT_IMAGE_DIMENSIONS = { width: 1298, height: 1242 };
const showsTbaOnMain = false;
const miNoteDimensions = { width: 1050, height: 1400 };
const miNotePreviews = [
  {
    name: 'Cobalt Blue with Blush Star',
    image: 'https://cdn.lil.org/nft/mi_note_cards/packs/clean/1.webp',
  },
  {
    name: 'Emerald with Supermetal Star',
    image: 'https://cdn.lil.org/nft/mi_note_cards/packs/clean/9.webp',
  },
  {
    name: 'Marigold with Zombie Star',
    image: 'https://cdn.lil.org/nft/mi_note_cards/packs/clean/5.webp',
  },
];

function imageDimensionsForAspectRatio(aspectRatio: number, height = 1000): DropPanelImageDimensions | undefined {
  if (!Number.isFinite(aspectRatio) || aspectRatio <= 0) return undefined;

  return {
    width: Math.round(aspectRatio * height),
    height,
  };
}

type DropPanelTileSize = 'full' | 'half';

type DropPanelItem = {
  key: DropFamily;
  size: DropPanelTileSize;
  image?: string;
  imageDimensions?: DropPanelImageDimensions;
  images?: readonly CardNft2PackImage[];
};

function frameStyle({ width, height }: DropPanelImageDimensions) {
  return { aspectRatio: `${width} / ${height}` };
}

function handleDropPanelClick(evt: MouseEvent<HTMLAnchorElement>) {
  if (evt.defaultPrevented || evt.button !== 0 || evt.metaKey || evt.altKey || evt.ctrlKey || evt.shiftKey) {
    return;
  }

  evt.preventDefault();
  const { pathname, href } = evt.currentTarget;
  navigate(pathname, { catalogScroll: { href, y: window.scrollY } });
}

function TileMedia({ item, product }: { item: DropPanelItem; product: StorefrontProduct }) {
  if (item.key === 'mi_note_cards') {
    return (
      <span className="drops-panel__mi-note-images">
        {miNotePreviews.map(preview => (
          <span key={preview.image} className="drops-panel__mi-note-frame" style={frameStyle(miNoteDimensions)}>
            <img
              {...miNoteDimensions}
              src={preview.image}
              alt={`${preview.name}, ${product.title} pack`}
              decoding="async"
              draggable={false}
            />
          </span>
        ))}
      </span>
    );
  }

  const src = item.image ?? product.cover?.previewImageUrl;
  const dimensions = item.imageDimensions ?? imageDimensionsForAspectRatio(product.cover?.previewAspectRatio ?? 0);
  const cover = src && (
    <img
      {...dimensions}
      className="drops-panel__image"
      src={src}
      alt={product.title}
      draggable={false}
      loading={item.key === 'divination_machina_x' ? 'eager' : 'lazy'}
      decoding="async"
    />
  );
  return (
    <span className="drops-panel__image-stage">
      {item.images ? (
        <span className="drops-panel__image-pack" aria-hidden="true">
          {item.images.map(image => (
            <span key={image.src} className="drops-panel__pack-frame" style={frameStyle(image)}>
              <img {...image} className="drops-panel__image drops-panel__image--pack" alt="" draggable={false} decoding="async" />
            </span>
          ))}
        </span>
      ) : !cover ? (
        <span className="drops-panel__image-placeholder" aria-hidden="true" />
      ) : dimensions ? (
        <span className="drops-panel__image-frame" style={frameStyle(dimensions)}>{cover}</span>
      ) : cover}
    </span>
  );
}

function DropPanelTile({ item }: { item: DropPanelItem }) {
  const product = storefrontProducts.get(dropPath(item.key));
  if (!product || product.testnet) return null;
  return (
    <a
      className={`drops-panel__tile drops-panel__tile--${item.size} drops-panel__tile--${item.key}`}
      href={product.drop ? dropPath(product.drop.dropId) : product.path}
      aria-label={product.title}
      draggable={false}
      onClick={handleDropPanelClick}
      onDragStart={evt => evt.preventDefault()}
    >
      <span className="drops-panel__title">{product.title}</span>
      <TileMedia item={item} product={product} />
    </a>
  );
}

const items: DropPanelItem[] = [
  { key: 'divination_machina_x', size: 'full' },
  { key: 'mi_note_cards', size: 'full' },
  { key: 'card_nft_2', size: 'full', images: CARD_NFT_2_PACK_IMAGES },
  ...(showsTbaOnMain ? [{ key: 'tbd', size: 'half' } as const] : []),
  { key: 'clear_cards', size: showsTbaOnMain ? 'half' : 'full' },
  { key: 'little_swag_boxes', size: 'half' },
  { key: 'poncho_drifella', size: 'half' },
  { key: 'little_swag_hoodies', size: 'full' },
  {
    key: 'card_nft_binder',
    size: 'half',
    image: CARD_NFT_BINDER_FLAT_IMAGE_URL,
    imageDimensions: CARD_NFT_BINDER_FLAT_IMAGE_DIMENSIONS,
  },
  { key: 'drifella_shirt', size: 'half' },
];

export function DropsPanel() {
  return (
    <section className="drops-panel">
      <div
        className={`drops-panel__grid drops-panel__grid--with-drifella-items${showsTbaOnMain ? '' : ' drops-panel__grid--without-tba'}`}
      >
        {items.map((item) => (
          <DropPanelTile key={item.key} item={item} />
        ))}
      </div>
    </section>
  );
}
