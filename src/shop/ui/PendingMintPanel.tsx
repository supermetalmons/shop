import { ShopHeaderSpacer } from '../../components/ShopHeader';
import { DmxMintPanel } from '../../ethereum/DmxSalePage';
import type { StorefrontProduct } from '../products';
import { publicMintPreview } from '../purchase/media';
import { ShopPurchaseSection } from './ShopPurchaseSection';

export default function PendingMintPanel({ product }: { product: StorefrontProduct }) {
  const preview = publicMintPreview(product);
  if (!preview) return null;
  return <>
    <span role="status" className="shop-loading-label">Loading {product.title}…</span>
    <div className="drop-page-frame drop-page-frame--active" inert aria-hidden="true">
      <ShopHeaderSpacer showXLink />
      {preview.kind === 'dmx'
        ? <DmxMintPanel />
        : <ShopPurchaseSection pending {...preview.display} />}
    </div>
  </>;
}
