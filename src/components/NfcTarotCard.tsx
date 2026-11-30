import { useCallback, useRef, useState, type RefObject } from 'react';
import holoCardIds from '../../scripts/tarot/metadata/holo-card-ids.json' with { type: 'json' };
import { useNfcCardImagesReady } from '../hooks/useNfcCardImagesReady';

const holoCards = new Set(holoCardIds);

const layerGroups = [
  { category: 'objects', ids: [
    1, 6, 7, 10, 50, 51, 52, 56, 57, 59, 61, 64, 65, 66, 67, 68,
    69, 70, 71, 72, 73, 74, 75, 76, 78, 79, 80, 81, 82, 83, 86,
  ] },
  { category: 'full-size', ids: [
    3, 4, 5, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
    24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39,
    40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 54, 58, 62, 77, 84,
  ] },
  { category: 'particles', ids: [2, 8, 9, 53, 55, 60, 63, 85] },
];

function selectLayers() {
  return layerGroups.map(({ category, ids }) => ({
    category,
    id: ids[Math.floor(Math.random() * ids.length)],
  }));
}

function TarotLayers({ layers, artworkReady }: { layers: ReturnType<typeof selectLayers>; artworkReady: boolean }) {
  const imagesRef = useRef<Array<HTMLImageElement | null>>([]);
  const getImages = useCallback(() => imagesRef.current, []);
  const ready = useNfcCardImagesReady(getImages);

  return (
    <div className="nfc-tarot-layers" data-ready={artworkReady && ready} aria-hidden="true">
      {layers.map(({ category, id }, index) => (
        <img key={category} ref={image => { imagesRef.current[index] = image; }}
          data-layer={category} src={`https://cdn.lil.org/nft/dmx/layers/${id}.webp`}
          alt="" loading="eager" decoding="async" draggable={false} referrerPolicy="no-referrer" />
      ))}
    </div>
  );
}

export function NfcTarotCard({ tokenId, cardRef, artworkRef, animate }: {
  tokenId: number; cardRef: RefObject<HTMLDivElement | null>; artworkRef: RefObject<HTMLImageElement | null>; animate: boolean;
}) {
  const [layers] = useState(selectLayers);
  const heroRef = useRef<HTMLImageElement>(null);
  const getArtworkImage = useCallback(() => [artworkRef.current], [artworkRef]);
  const getHeroImage = useCallback(() => [heroRef.current], []);
  const ready = useNfcCardImagesReady(getArtworkImage, { allowLoadedFallback: true });
  const heroReady = useNfcCardImagesReady(getHeroImage);
  return (
    <div ref={cardRef} className="nfc-tarot-card-stack" data-ready={ready} data-holo={holoCards.has(tokenId) || undefined}>
      {animate && <TarotLayers layers={layers} artworkReady={ready && heroReady} />}
      <img ref={artworkRef} className="nfc-tarot-card" src={`https://cdn.lil.org/nft/dmx/clean/${tokenId}.webp`}
        alt="Mutating Card" width={1008} height={1600} loading="eager" fetchPriority="high"
        decoding="async" draggable={false} referrerPolicy="no-referrer" />
      <img ref={heroRef} className="nfc-tarot-hero" data-ready={heroReady} src={`https://cdn.lil.org/nft/dmx/heroes/${tokenId}.webp`}
        alt="" aria-hidden="true" width={1008} height={1600} loading="eager"
        decoding="async" draggable={false} referrerPolicy="no-referrer" />
    </div>
  );
}
