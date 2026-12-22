import { dropPolicy } from '../config/dropsExtraContent.ts';

export type ColorSchemeImageSources = {
  lightSrc: string;
  darkSrc?: string;
};

function pathAfterBase(url: string, baseUrl: string): string | undefined {
  const prefix = `${baseUrl}/`;
  return url.startsWith(prefix) ? url.slice(prefix.length) : undefined;
}

export function resolveColorSchemeImageSources(
  dropId: string,
  src: string,
): ColorSchemeImageSources {
  const { inventoryImageBaseUrl: lightBase, darkImageBaseUrl: darkBase } = dropPolicy(dropId).figures ?? {};
  if (!lightBase || !darkBase) return { lightSrc: src };

  const lightPath = pathAfterBase(src, lightBase);
  const darkPath = pathAfterBase(src, darkBase);
  const cardPath = lightPath ?? darkPath;
  if (cardPath === undefined) return { lightSrc: src };

  return {
    lightSrc: `${lightBase}/${cardPath}`,
    darkSrc: `${darkBase}/${cardPath}`,
  };
}
