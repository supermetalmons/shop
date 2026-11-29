export type ReceiptCollection = {
  chainId: 1;
  deploymentId: 'mainnet-v1';
  contractAddress: '0x08cded8258730bda384ff198001e47a1b50f7f9d';
  metadataBaseUri: 'https://cdn.mons.shop/111k/';
  catalogRevision?: number;
};

export type ReceiptPresetIdentity = {
  id: '111k-receipt-v1';
  sha256: string;
  templateSha256: string;
};

export type ReceiptPlacement = { left: number; top: number; width: number; height: number };

export type ReceiptRenderImage = {
  tokenId: string;
  receiptTokenId: string;
  assetId: number;
  metadataUrl: string;
  metadataSha256: string;
  sourceUrl: string;
  sourceSha256: string;
  sourcePath?: string;
  imageUrl: string;
  outputPath: string;
  outputSha256: string;
  width: 2000;
  height: 2000;
  placement: ReceiptPlacement;
};

export type ReceiptRenderManifest = {
  version: 1;
  collection: ReceiptCollection;
  preset: ReceiptPresetIdentity;
  renderedAt: string;
  images: ReceiptRenderImage[];
};

export const MAINNET_COLLECTION: Readonly<ReceiptCollection>;
export function normalizeTokenIds(values: unknown): string[];
export function derivePaintingSource(image: unknown): { assetId: number; sourceUrl: string };
export function placementFor(width: number, height: number): ReceiptPlacement;
export function visibleBounds(alpha: Uint8Array, width: number, height: number): ReceiptPlacement;
export function approvedPreset(): { definition: Record<string, unknown>; identity: ReceiptPresetIdentity };
export function validateRenderManifest(value: unknown): ReceiptRenderManifest;
export function readRenderManifestBytes(filename: string, maximumBytes?: number): Buffer;
export function readRenderManifest(filename: string): ReceiptRenderManifest;
export function decodedPixelSha256(filename: string): string;
export function validateAltSource(bytes: Uint8Array, expectedSha256?: string): string;
export function checkOutput(output: string, tokenIds: string[], overwrite?: boolean): string;
export function publishReceiptBatch(staging: string, output: string, tokenIds: string[], overwrite?: boolean): void;
export function resolveTokenMetadata(tokenIds: string[], options?: { fetcher?: typeof fetch }): Promise<{
  collection: ReceiptCollection;
  images: Omit<ReceiptRenderImage, 'sourceSha256' | 'sourcePath' | 'outputPath' | 'outputSha256' | 'width' | 'height' | 'placement'>[];
}>;
export function renderReceipts(options: { tokenIds?: string[]; manifest?: string; output: string; overwrite?: boolean }): Promise<ReceiptRenderManifest>;
export function verifyApprovedReceipt(): {
  verified: true;
  preset: ReceiptPresetIdentity;
  runtime: string;
  images: { tokenId: string; placement: ReceiptPlacement; pixelSha256: string }[];
};
