import { dropFamilyForDrop, type DropFamily } from '../config/deployment';

export type DropXProfile = {
  handle: string;
  href: string;
};

const DROP_X_PROFILES: Partial<Record<DropFamily, DropXProfile>> = {
  little_swag_boxes: { handle: '@supermetalx', href: 'https://x.com/supermetalx/status/2004991803301548393' },
  little_swag_hoodies: { handle: '@supermetalx', href: 'https://x.com/supermetalx/status/2046959410287669381' },
  card_nft_2: { handle: '@bis__cut', href: 'https://x.com/bis__cut/status/2065174935983595934' },
  poncho_drifella: { handle: '@bis__cut', href: 'https://x.com/bis__cut/status/2039338450969641143' },
  drifella_shirt: { handle: '@bis__cut', href: 'https://x.com/bis__cut/status/2080020123058876494' },
  card_nft_binder: { handle: '@bis__cut', href: 'https://x.com/bis__cut/status/2082471519683326394' },
  clear_cards: { handle: '@gucci4mycat', href: 'https://x.com/gucci4mycat' },
  mi_note_cards: { handle: '@bis__cut', href: 'https://x.com/bis__cut/status/2108671889459867891' },
};

export function resolveDropXProfile(dropId?: string): DropXProfile | null {
  return DROP_X_PROFILES[dropFamilyForDrop(dropId)] ?? null;
}
