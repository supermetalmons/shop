import { useCallback, useRef, useState, type RefObject } from 'react';
import { useNfcCardImagesReady } from '../hooks/useNfcCardImagesReady';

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

type HeroRef = RefObject<HTMLImageElement | null>;

function TarotLayers({ layers, heroReady }: { layers: ReturnType<typeof selectLayers>; heroReady: boolean }) {
  const imagesRef = useRef<Array<HTMLImageElement | null>>([]);
  const getImages = useCallback(() => imagesRef.current, []);
  const ready = useNfcCardImagesReady(getImages);

  return (
    <div className="nfc-tarot-layers" data-ready={heroReady && ready} aria-hidden="true">
      {layers.map(({ category, id }, index) => (
        <img key={category} ref={image => { imagesRef.current[index] = image; }}
          data-layer={category} src={`https://cdn.lil.org/nft/dmx/layers/${id}.webp`}
          alt="" loading="eager" decoding="async" draggable={false} referrerPolicy="no-referrer" />
      ))}
    </div>
  );
}

export function NfcTarotCard({ tokenId, heroRef, animate }: { tokenId: number; heroRef: HeroRef; animate: boolean }) {
  const [layers] = useState(selectLayers);
  const getHeroImage = useCallback(() => [heroRef.current], [heroRef]);
  const ready = useNfcCardImagesReady(getHeroImage, { allowLoadedFallback: true });
  return (
    <div className="nfc-tarot-card-stack" data-ready={ready}>
      {animate && <TarotLayers layers={layers} heroReady={ready} />}
      <img ref={heroRef} className="nfc-tarot-card" src={`https://cdn.lil.org/nft/dmx/clean/${tokenId}.webp`}
        alt="Mutating Card" width={1008} height={1600} loading="eager" fetchPriority="high"
        decoding="async" draggable={false} referrerPolicy="no-referrer" />
    </div>
  );
}
