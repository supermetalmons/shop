import {
  CARD_NFT_2_PACK_BASE_URL,
  CARD_NFT_2_PACK_RECEIPT_MEDIA,
  CARD_NFT_BINDER_CLEAN_IMAGE_URL,
  CARD_NFT_BINDER_PREVIEW_ASPECT_RATIO,
  CARD_NFT_BINDER_RECEIPT_IMAGE_URL,
  CLEAR_CARDS_CARD_CLEAN_BASE_URL,
  CLEAR_CARDS_CARD_CLEAN_DARK_BASE_URL,
  CLEAR_CARDS_PACK_CLEAN_IMAGE_URL,
  CLEAR_CARDS_PACK_PREVIEW_ASPECT_RATIO,
  CLEAR_CARDS_RECEIPT_IMAGE_BASE_URL,
  DRIFELLA_SHIRT_CLEAN_IMAGE_ASPECT_RATIO,
  DRIFELLA_SHIRT_CLEAN_IMAGE_URL,
  DRIFELLA_SHIRT_RECEIPT_IMAGE_BASE_URL,
  HOODIE_CLEAN_IMAGE_ASPECT_RATIO,
  LITTLE_SWAG_BOXES_BOX_PREVIEW_IMAGE_URL,
  LITTLE_SWAG_BOXES_BOX_RECEIPT_IMAGE_URL,
  LITTLE_SWAG_BOXES_CDN_BASE_URL,
  LITTLE_SWAG_BOXES_FIGURE_CLEAN_BASE_URL,
  LITTLE_SWAG_BOXES_PREVIEW_ASPECT_RATIO,
  LITTLE_SWAG_BOXES_RECEIPT_BASE_URL,
  LITTLE_SWAG_HOODIE_CLEAN_IMAGE_URL,
  LITTLE_SWAG_HOODIE_RECEIPT_IMAGE_BASE_URL,
  LITTLE_SWAG_HOODIE_RECEIPT_MEDIA,
  MI_NOTE_CARDS_BOX_MEDIA,
  MI_NOTE_CARDS_PACK_IMAGE_BASE_URL,
  MI_NOTE_CARDS_PACK_PLACEHOLDER_IMAGE_URL,
  MI_NOTE_CARDS_PACK_PREVIEW_ASPECT_RATIO,
  MI_NOTE_CARDS_PACK_PREVIEW_IMAGE_URL,
  MI_NOTE_CARDS_PACK_RECEIPT_IMAGE_BASE_URL,
  MI_NOTE_CARDS_RECEIPT_IMAGE_BASE_URL,
  PONCHO_DRIFELLA_CLEAN_ITEMS_BASE_URL,
  PONCHO_DRIFELLA_PACK_INITIAL_IMAGE_URL,
  PONCHO_DRIFELLA_PACK_PREVIEW_ASPECT_RATIO,
  PONCHO_DRIFELLA_PACK_RECEIPT_IMAGE_URL,
  PONCHO_DRIFELLA_PACK_TIGHT_IMAGE_URL,
  PONCHO_DRIFELLA_RECEIPT_BASE_URL,
} from './dropMediaDefaults.ts';
import { dropFamilyForDrop, type DropFamily, type DropReference, type MediaMapConfig } from './deployment.ts';

export type DropRevealMode = 'animated' | 'static';
export type DropRevealRenderer = RevealPolicy['renderer'];
export type DropBoxInventoryImagePathMode = 'file' | 'folder_initial';
export type DropCertificateBoxInventoryImagePathMode = 'file' | 'receipt_file' | 'receipt_pack_file';
export type DropFigureRevealPresentation = 'videos' | 'metadata_stills';
export type DropFigureFulfillmentPreviewMode = 'media_map_folder' | 'metadata_stills';

export type DropRevealFrameTiming = {
  frameCount: number;
  clickMax: number;
  autoplayStart: number;
  mediaStart: number;
};

export type DropRevealFrameSourceSequence = DropRevealFrameTiming & (
  | { frames: string[]; baseUrl?: string; ext?: string }
  | { baseUrl: string; ext: string; frames?: string[] }
);

export type DropRevealSoundProfile = {
  clickVolume: number;
  revealVolume: number;
};

export function usesInteractiveCardPackRevealFlow(renderer: DropRevealRenderer | undefined): boolean {
  return renderer === 'interactive_card_pack' || renderer === 'poncho_drifella';
}

export function usesClearCard3dRevealFlow(renderer: DropRevealRenderer | undefined): boolean {
  return renderer === 'clear_card_3d';
}

export function usesMiNotePack3dRevealFlow(renderer: DropRevealRenderer | undefined): boolean {
  return renderer === 'mi_note_pack_3d';
}

export function usesAssetGatedRevealFlow(renderer: DropRevealRenderer | undefined): boolean {
  return usesInteractiveCardPackRevealFlow(renderer) || usesClearCard3dRevealFlow(renderer) || usesMiNotePack3dRevealFlow(renderer);
}

type RevealPolicy = { sound?: Partial<DropRevealSoundProfile> } & (
  | { renderer: 'default'; frameSequence: DropRevealFrameSourceSequence; packFrames?: never; cards?: never }
  | {
      renderer: 'interactive_card_pack' | 'poncho_drifella';
      frameSequence?: never;
      packFrames: 'shared' | 'by_media_id';
      cards: 'single' | 'stack';
    }
  | { renderer: 'clear_card_3d' | 'mi_note_pack_3d'; frameSequence?: never; packFrames?: never; cards?: never }
);

export type DropFamilyPolicy = {
  inventoryOrder?: 'packs_first' | 'last';
  box?: {
    selection?: 'exclusive';
    mintMatch?: 'asset';
    fulfillmentPreview?: 'style' | 'always';
    openable?: boolean;
    previewImageUrl?: string;
    inventoryImageBaseUrl?: string;
    inventoryImagePathMode?: DropBoxInventoryImagePathMode;
    aspectRatio?: number;
  };
  mintPanel?: {
    preview?: 'single' | 'pack_video' | 'mi_note_showcase';
    previewClass?: string;
    previewImageUrl?: string;
    aspectRatio?: number;
  };
  reveal?: RevealPolicy;
  figures?: {
    directImage?: 'supply' | 'card_nft_2' | 'mi_note';
    fulfillmentLabel?: 'figure_id';
    inventoryClass?: string;
    darkImageBaseUrl?: string;
    inventoryImageBaseUrl?: string;
    inventoryImageUrl?: string;
    revealPresentation?: DropFigureRevealPresentation;
    fulfillmentPreviewMode?: DropFigureFulfillmentPreviewMode;
    fulfillmentAspectRatio?: number;
    revealVideoBaseUrl?: string;
    fulfillmentMediaBaseUrl?: string;
  };
  certificates?: {
    inventoryClass?: string;
    inventoryAspectRatio?: number;
    inventoryImageBaseUrl?: string;
    inventoryImageUrl?: string;
    boxInventoryImageBaseUrl?: string;
    boxInventoryImagePathMode?: DropCertificateBoxInventoryImagePathMode;
    boxInventoryImageUrl?: string;
    boxInventoryMedia?: MediaMapConfig;
  };
};

const defaultPolicy: DropFamilyPolicy = {};
const familyPolicies: Partial<Record<DropFamily, DropFamilyPolicy>> = {
  drifella_shirt: {
    box: {
      previewImageUrl: DRIFELLA_SHIRT_CLEAN_IMAGE_URL,
      aspectRatio: DRIFELLA_SHIRT_CLEAN_IMAGE_ASPECT_RATIO,
    },
    figures: {
      fulfillmentAspectRatio: DRIFELLA_SHIRT_CLEAN_IMAGE_ASPECT_RATIO,
    },
    certificates: {
      inventoryClass: 'inventory__item--receipt-drifella-shirt',
      inventoryAspectRatio: 932 / 1006,
      boxInventoryImageBaseUrl: DRIFELLA_SHIRT_RECEIPT_IMAGE_BASE_URL,
      boxInventoryMedia: { strategy: 'direct' },
    },
  },
  poncho_drifella: {
    box: {
      previewImageUrl: PONCHO_DRIFELLA_PACK_INITIAL_IMAGE_URL,
      aspectRatio: 1,
    },
    mintPanel: {
      previewImageUrl: PONCHO_DRIFELLA_PACK_TIGHT_IMAGE_URL,
      aspectRatio: PONCHO_DRIFELLA_PACK_PREVIEW_ASPECT_RATIO,
    },
    reveal: {
      renderer: 'interactive_card_pack',
      packFrames: 'shared',
      cards: 'single',
      sound: {
        revealVolume: 0.3,
      },
    },
    figures: {
      inventoryImageBaseUrl: PONCHO_DRIFELLA_CLEAN_ITEMS_BASE_URL,
      fulfillmentPreviewMode: 'media_map_folder',
      fulfillmentAspectRatio: 5 / 7,
      fulfillmentMediaBaseUrl: PONCHO_DRIFELLA_CLEAN_ITEMS_BASE_URL,
    },
    certificates: {
      inventoryImageBaseUrl: PONCHO_DRIFELLA_RECEIPT_BASE_URL,
      boxInventoryImageUrl: PONCHO_DRIFELLA_PACK_RECEIPT_IMAGE_URL,
    },
  },
  little_swag_hoodies: {
    box: {
      openable: false,
      previewImageUrl: LITTLE_SWAG_HOODIE_CLEAN_IMAGE_URL,
      aspectRatio: HOODIE_CLEAN_IMAGE_ASPECT_RATIO,
    },
    figures: {
      inventoryImageUrl: LITTLE_SWAG_HOODIE_CLEAN_IMAGE_URL,
      fulfillmentAspectRatio: HOODIE_CLEAN_IMAGE_ASPECT_RATIO,
    },
    certificates: {
      boxInventoryImageBaseUrl: LITTLE_SWAG_HOODIE_RECEIPT_IMAGE_BASE_URL,
      boxInventoryImagePathMode: 'receipt_file',
      boxInventoryMedia: LITTLE_SWAG_HOODIE_RECEIPT_MEDIA,
    },
  },
  little_swag_boxes: {
    inventoryOrder: 'last',
    box: {
      previewImageUrl: LITTLE_SWAG_BOXES_BOX_PREVIEW_IMAGE_URL,
      aspectRatio: LITTLE_SWAG_BOXES_PREVIEW_ASPECT_RATIO,
    },
    reveal: {
      renderer: 'default',
      frameSequence: {
        baseUrl: `${LITTLE_SWAG_BOXES_CDN_BASE_URL}/box/`,
        ext: 'webp',
        frameCount: 21,
        clickMax: 8,
        autoplayStart: 9,
        mediaStart: 10,
      },
    },
    figures: {
      directImage: 'supply',
      inventoryImageBaseUrl: LITTLE_SWAG_BOXES_FIGURE_CLEAN_BASE_URL,
      revealPresentation: 'videos',
      revealVideoBaseUrl: `${LITTLE_SWAG_BOXES_CDN_BASE_URL}/figures/small-rotating/`,
      fulfillmentPreviewMode: 'media_map_folder',
      fulfillmentMediaBaseUrl: LITTLE_SWAG_BOXES_FIGURE_CLEAN_BASE_URL,
      fulfillmentAspectRatio: 2 / 3,
    },
    certificates: {
      inventoryImageBaseUrl: LITTLE_SWAG_BOXES_RECEIPT_BASE_URL,
      boxInventoryImageUrl: LITTLE_SWAG_BOXES_BOX_RECEIPT_IMAGE_URL,
    },
  },
  card_nft_2: {
    box: {
      mintMatch: 'asset',
      fulfillmentPreview: 'style',
      inventoryImageBaseUrl: CARD_NFT_2_PACK_BASE_URL,
      inventoryImagePathMode: 'folder_initial',
      aspectRatio: 1,
    },
    mintPanel: { preview: 'pack_video' },
    reveal: {
      renderer: 'interactive_card_pack',
      packFrames: 'by_media_id',
      cards: 'stack',
    },
    figures: {
      directImage: 'card_nft_2',
      fulfillmentLabel: 'figure_id',
      inventoryClass: 'inventory__item--interactive-card-figure',
      fulfillmentAspectRatio: 5 / 7,
    },
    certificates: {
      boxInventoryImageBaseUrl: CARD_NFT_2_PACK_BASE_URL,
      boxInventoryImagePathMode: 'receipt_pack_file',
      boxInventoryMedia: CARD_NFT_2_PACK_RECEIPT_MEDIA,
    },
  },
  mi_note_cards: {
    inventoryOrder: 'packs_first',
    box: {
      fulfillmentPreview: 'always',
      previewImageUrl: MI_NOTE_CARDS_PACK_PLACEHOLDER_IMAGE_URL,
      inventoryImageBaseUrl: MI_NOTE_CARDS_PACK_IMAGE_BASE_URL,
      inventoryImagePathMode: 'file',
      aspectRatio: MI_NOTE_CARDS_PACK_PREVIEW_ASPECT_RATIO,
    },
    mintPanel: {
      preview: 'mi_note_showcase',
      previewClass: 'mint-panel__preview--mi-note-cards',
      previewImageUrl: MI_NOTE_CARDS_PACK_PREVIEW_IMAGE_URL,
      aspectRatio: MI_NOTE_CARDS_PACK_PREVIEW_ASPECT_RATIO,
    },
    reveal: {
      renderer: 'mi_note_pack_3d',
    },
    figures: {
      directImage: 'mi_note',
      fulfillmentAspectRatio: 5 / 7,
    },
    certificates: {
      inventoryImageBaseUrl: MI_NOTE_CARDS_RECEIPT_IMAGE_BASE_URL,
      boxInventoryImageBaseUrl: MI_NOTE_CARDS_PACK_RECEIPT_IMAGE_BASE_URL,
      boxInventoryImagePathMode: 'file',
      boxInventoryMedia: MI_NOTE_CARDS_BOX_MEDIA,
    },
  },
  card_nft_binder: {
    box: {
      previewImageUrl: CARD_NFT_BINDER_CLEAN_IMAGE_URL,
      aspectRatio: CARD_NFT_BINDER_PREVIEW_ASPECT_RATIO,
    },
    figures: {
      fulfillmentAspectRatio: CARD_NFT_BINDER_PREVIEW_ASPECT_RATIO,
    },
    certificates: {
      inventoryImageUrl: CARD_NFT_BINDER_RECEIPT_IMAGE_URL,
    },
  },
  clear_cards: {
    box: {
      selection: 'exclusive',
      previewImageUrl: CLEAR_CARDS_PACK_CLEAN_IMAGE_URL,
      aspectRatio: CLEAR_CARDS_PACK_PREVIEW_ASPECT_RATIO,
    },
    mintPanel: { preview: 'single' },
    reveal: {
      renderer: 'clear_card_3d',
    },
    figures: {
      directImage: 'supply',
      darkImageBaseUrl: CLEAR_CARDS_CARD_CLEAN_DARK_BASE_URL,
      inventoryImageBaseUrl: CLEAR_CARDS_CARD_CLEAN_BASE_URL,
      fulfillmentPreviewMode: 'media_map_folder',
      fulfillmentAspectRatio: 963 / 1400,
      fulfillmentMediaBaseUrl: CLEAR_CARDS_CARD_CLEAN_BASE_URL,
    },
    certificates: {
      inventoryImageBaseUrl: CLEAR_CARDS_RECEIPT_IMAGE_BASE_URL,
    },
  },
  doge_day_2026: {
    mintPanel: { previewClass: 'mint-panel__preview--doge-day-2026' },
  },
};

export function dropPolicy(drop?: DropReference): DropFamilyPolicy {
  return familyPolicies[dropFamilyForDrop(drop)] ?? defaultPolicy;
}

export function mintPanelPreview({ mintPanel, box }: DropFamilyPolicy) {
  return {
    previewImageUrl: mintPanel?.previewImageUrl ?? box?.previewImageUrl,
    aspectRatio: mintPanel?.aspectRatio ?? box?.aspectRatio ?? 1,
  };
}
