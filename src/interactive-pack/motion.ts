import type { CSSProperties } from 'react';

const DISCARD_DELAY_MS = 420;
const DISCARD_DURATION_MS = 380;
export const CARD_UNLOCK_MS = DISCARD_DELAY_MS + DISCARD_DURATION_MS;
export const DISCARD_FALLBACK_MS = CARD_UNLOCK_MS + 120;
export const CARD_IMAGE_SETTLE_MS = 96;
export const CARD_READY_FALLBACK_MS = 600;

const CYCLE_MS = 560;
const SPREAD_MS = 560;
export const CYCLE_OUT_MS = Math.round(CYCLE_MS * 0.43);
export const CYCLE_SETTLE_MS = 120;
export const CYCLE_FALLBACK_MS = CYCLE_MS + 80;
export const SPREAD_FALLBACK_MS = SPREAD_MS + 140;

export function packMotionStyle(overlayStyle?: CSSProperties) {
  return {
    '--poncho-pack-discard-delay': `${DISCARD_DELAY_MS}ms`,
    '--poncho-pack-discard-duration': `${DISCARD_DURATION_MS}ms`,
    ...overlayStyle,
    '--poncho-card-stack-cycle-duration': `${CYCLE_MS}ms`,
    '--poncho-card-stack-cycle-out-duration': `${CYCLE_OUT_MS}ms`,
    '--poncho-card-stack-cycle-in-duration': `${CYCLE_MS - CYCLE_OUT_MS}ms`,
    '--poncho-card-row-duration': `${SPREAD_MS}ms`,
  } as CSSProperties;
}
