import { BackgroundBlurPortal } from '../../components/BackgroundBlurLayer';
import { rendererViews, type RendererProps } from './renderers/views';
import type { ShopRevealController } from './useShopReveal';

export function ShopRevealLayer({ reveal, suspended, receiptControls }: {
  reveal: ShopRevealController;
  suspended: boolean;
  receiptControls?: RendererProps['receiptControls'];
}) {
  const { plan, revealOverlay: overlay, revealOverlayActive: active, revealOverlayClosing: closing } = reveal;
  if (!plan || !overlay || reveal.suspended) return null;
  const View = rendererViews[plan.renderer.view];
  return (
    <BackgroundBlurPortal open active={active && !closing}>
      <View
        key={reveal.presentationKey}
        overlay={overlay}
        plan={plan}
        reveal={reveal}
        receiptControls={receiptControls}
        shared={{
          active, closing, suspended, overlayStyle: reveal.overlayStyle,
          onDismiss: reveal.handleRevealOverlayDismiss,
          onTransitionEnd: reveal.handleRevealOverlayTransitionEnd,
        }}
      />
    </BackgroundBlurPortal>
  );
}
