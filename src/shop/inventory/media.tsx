import { useFigureImage } from '../../hooks/useFigureImage';
import { ColorSchemeImage } from '../../components/ColorSchemeImage';
import { dropPolicy } from '../../config/dropsExtraContent';
import { normalizeBoxDisplayImage } from '../../lib/dropContent';
import type { InventoryItem } from '../../types';

export function orderInventoryGroups(...groups: (readonly InventoryItem[])[]): InventoryItem[] {
  const packs: InventoryItem[] = [];
  const figures: InventoryItem[] = [];
  const receipts: InventoryItem[] = [];
  const remaining: InventoryItem[] = [];
  for (const group of groups) {
    const trailing: InventoryItem[] = [];
    for (const item of group) {
      const order = dropPolicy(item.dropId).inventoryOrder;
      if (order === 'packs_first' && item.kind === 'box') packs.push(item);
      else if (order === 'packs_first' && item.kind === 'dude') figures.push(item);
      else if (order === 'packs_first' && item.kind === 'certificate') receipts.push(item);
      else if (order === 'last' && item.kind !== 'preorder') trailing.push(item);
      else remaining.push(item);
    }
    for (const item of trailing) remaining.push(item);
  }
  return packs.concat(figures, receipts, remaining);
}

export function FigureTileImage(props: {
  dropId: string;
  figureId: number;
  alt: string;
  primarySrc?: string;
  fallbackSrc?: string;
}) {
  const { dropId, alt } = props;
  const { activeSrc, handleError } = useFigureImage(props);

  if (!activeSrc) {
    return <div className="figure-image figure-image--placeholder" aria-hidden="true" />;
  }

  return (
    <ColorSchemeImage
      dropId={dropId}
      src={activeSrc}
      alt={alt}
      loading="lazy"
      className="figure-image"
      draggable={false}
      onDragStart={(evt) => evt.preventDefault()}
      onError={handleError}
    />
  );
}

export function boxDisplayImageForInventoryItem(item: Pick<InventoryItem, 'dropId' | 'image' | 'boxId'>): string | undefined {
  return normalizeBoxDisplayImage({ dropId: item.dropId, imageRaw: item.image, boxId: item.boxId });
}
