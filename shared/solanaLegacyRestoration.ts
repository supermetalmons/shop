export const SOLANA_SHARED_MINTER_PROGRAM = '7FGMn1z6TMi6ndyVooP9n1y3zuWhcrxfcJgcSQs6VNNU';
export const SOLANA_LEGACY_RETIREMENT_SLOT = 480226009;

export type SolanaLegacyRestorationSpec = Readonly<{
  dropId: 'little_swag_boxes' | 'poncho_drifella';
  selector: 0 | 1;
  legacyProgramId: string;
  legacyProgramData: string;
  legacyConfig: string;
  legacyConfigBytes: number;
  legacyConfigSha256: string;
  sharedConfig: string;
  dropSeed: string;
  collection: string;
  tree: string;
  treeConfig: string;
  lookupTable: string;
  metadataBase: string;
  legacyMetadataBase: string;
  historicalMetadataBase: string;
  collectionMetadataUri: string;
  treasury: string;
  maxSupply: number;
  itemsPerBox: 1 | 3;
}>;

export const SOLANA_LEGACY_RESTORATION_SPECS: readonly SolanaLegacyRestorationSpec[] = Object.freeze([
  Object.freeze({
    dropId: 'little_swag_boxes', selector: 0,
    legacyProgramId: '22NeePs5wgkzP4j5sPzfzJqXsFAu9SUMiGBznPQVaAep',
    legacyProgramData: '2u35tdkjBJkT79tdT58XeNEw216B82BPVmMeD8WoEfa6',
    legacyConfig: 'iGsmSPPYJovrb7jNFCX6BimZN5Z7dpkmCuW9SYAgcMc',
    legacyConfigBytes: 289,
    legacyConfigSha256: '8654ebab1f6870156bc412e231a16ec9ff5f54be6cf3e7dfdc2379c3c6fee613',
    sharedConfig: '3ae33cCzaTKDCzRsUS9uRNTuML7qFbR6zMpkCvXcNmL1',
    dropSeed: '8fc406032ec94459e3c06b9a1728c62c75a7136884eb82b5b68c6e7496e6d1b9',
    collection: '7c3tY7nEZ6yDuUCrsL6dX7AFcCqKbwMwS6HRvdZXeQXr',
    tree: 'Bep28XBM8LEjdCHgTzhuo5hFazpKrKgxDaEcnRg2VThV',
    treeConfig: '61nRmLFVKe7x63Frz9TM2AkGSTmuDyYAuppAwZUee5tX',
    lookupTable: 'F51Mj4JFGdVKJfdbYc4aT4de8Dbst7BmWr2P2Bwxa8Wz',
    metadataBase: 'https://cdn.lil.org/nft/little_swag_boxes/json',
    legacyMetadataBase: 'https://cdn.lil.org/nft/little_swag_boxes',
    historicalMetadataBase: 'https://assets.mons.link/drops/lsb',
    collectionMetadataUri: 'https://cdn.lil.org/nft/little_swag_boxes/collection.json',
    treasury: '8wtxG6HMg4sdYGixfEvJ9eAATheyYsAU3Y7pTmqeA5nM',
    maxSupply: 333, itemsPerBox: 3,
  }),
  Object.freeze({
    dropId: 'poncho_drifella', selector: 1,
    legacyProgramId: 'C96UF1dNPzAiRoWPDyU1BRVez5Rfqf2WeFy6gipkBS5A',
    legacyProgramData: '3rmLDxbb6AFQfAKjWMjvFF7axnXBJYBigATFdCSm9Mvv',
    legacyConfig: '2bYowarQZyoBjHmu1fzHDnWUfQRctLL4YHr7yhYjnVQq',
    legacyConfigBytes: 307,
    legacyConfigSha256: 'b94040fb4d1bf8d68b7cb17e93ebaad9cffb8bf315d729d2b7760d43ee60c068',
    sharedConfig: 'CAZ5w4UmJE4qJgaYZ6Rus1zLQQRqQ8ncb5Y1eC9iu1ew',
    dropSeed: 'c411b83a36c1836da33db375459037275682f51572651e7738230d3b73f3e72e',
    collection: 'JCTP3kK3xGtWs5mDHxJBuRro38HftaiCDdKsfkXuK2gH',
    tree: '5wCjVex6yXCms518RccxmAaVMGoPvTEQcb4UR3MYtQow',
    treeConfig: '3ZDjwqjnahBUPhprv8WXt2jAyJahQo2TEEfPAwTnTRNp',
    lookupTable: '4j1YHm1iwmYDZegY5CxJUYqBcxtpPy7UBkSUfRfz6W8c',
    metadataBase: 'https://cdn.lil.org/nft/poncho_drifella/json',
    legacyMetadataBase: 'https://cdn.lil.org/nft/poncho_drifella',
    historicalMetadataBase: 'https://assets.mons.link/drops/poncho',
    collectionMetadataUri: 'https://cdn.lil.org/nft/poncho_drifella/collection.json',
    treasury: 'AmzcjtuzXkSziYHRqmavPiTsbJveW13wiRhCTRnuheiq',
    maxSupply: 207, itemsPerBox: 1,
  }),
]);
