import bs58 from 'bs58';
import { readU32LE } from '../../shared/byteCodec.ts';

export function decodePreorderAssetAccount(data: Uint8Array): {
  owner: string;
  collection: string;
  name: string;
  uri: string;
} | null {
  if (data.length < 75 || data[0] !== 1 || data[33] !== 2) return null;
  try {
    let offset = 66;
    const readString = () => {
      if (offset + 4 > data.length) throw new Error('truncated');
      const length = readU32LE(data, offset);
      offset += 4;
      if (length > 2048 || offset + length > data.length) throw new Error('truncated');
      const value = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(offset, offset + length));
      offset += length;
      return value;
    };
    const name = readString();
    const uri = readString();
    const sequence = data[offset];
    if (sequence !== 0 && sequence !== 1 || sequence === 1 && offset + 9 > data.length) return null;
    return {
      owner: bs58.encode(data.subarray(1, 33)),
      collection: bs58.encode(data.subarray(34, 66)),
      name,
      uri,
    };
  } catch {
    return null;
  }
}
