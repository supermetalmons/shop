import { pickDudeIdsForAssignment, type DudeAssignmentBucket } from '../../../../shared/assignDudesPicker.js';
import { unavailableCommerceData } from './commerceRepositorySupport.js';

export type InventoryWord = {
  start: number;
  available: number;
  rare: number;
  common: number;
};

function countBits(mask: number): number {
  const pairs = mask - ((mask >>> 1) & 0x55555555);
  const nibbles = (pairs & 0x33333333) + ((pairs >>> 2) & 0x33333333);
  return Math.imul((nibbles + (nibbles >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

function bucketMask(word: InventoryWord, bucket: DudeAssignmentBucket): number {
  switch (bucket) {
    case 'any': return word.available;
    case 'as_good_as_super_rare': return word.rare;
    case 'common': return word.common;
    case 'neither': return word.available & ~(word.rare | word.common);
  }
}

export function createInventoryPicker(words: InventoryWord[]) {
  const counts = { any: 0, as_good_as_super_rare: 0, common: 0, neither: 0 };
  for (const word of words) {
    counts.any += countBits(word.available);
    counts.as_good_as_super_rare += countBits(word.rare);
    counts.common += countBits(word.common);
  }
  counts.neither = counts.any - counts.as_good_as_super_rare - counts.common;

  const rankedPool = {
    get length() { return counts.any; },
    take(bucket: DudeAssignmentBucket, randomIndex: (count: number) => number) {
      if (!counts[bucket]) return null;
      let rank = randomIndex(counts[bucket]);
      for (const word of words) {
        let mask = bucketMask(word, bucket);
        const size = countBits(mask);
        if (rank >= size) {
          rank -= size;
          continue;
        }
        while (rank-- > 0) mask &= mask - 1;
        const bit = mask & -mask;
        counts.any--;
        if (word.rare & bit) counts.as_good_as_super_rare--;
        else if (word.common & bit) counts.common--;
        else counts.neither--;
        word.available = (word.available & ~bit) >>> 0;
        word.rare = (word.rare & ~bit) >>> 0;
        word.common = (word.common & ~bit) >>> 0;
        return word.start + (31 - Math.clz32(bit));
      }
      throw unavailableCommerceData();
    },
  };

  return {
    get remaining() { return rankedPool.length; },
    async pick(dropFamily: string, itemsPerBox: number, randomInt: (max: number) => number): Promise<number[]> {
      const result = await pickDudeIdsForAssignment({ rankedPool, dropFamily, itemsPerBox, randomInt, isAssigned: () => false });
      return result.chosen;
    },
  };
}
