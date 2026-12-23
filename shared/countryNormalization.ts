import { ISO_COUNTRIES } from './countries.ts';

function countryKey(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase().replace(/&/g, 'AND').replace(/[^A-Z0-9]/g, '');
}

const countryCodes = new Set(ISO_COUNTRIES.map(({ code }) => code));
const countryNames = new Map(ISO_COUNTRIES.map(({ code, name }) => [countryKey(name), code]));
const countryAliases: Record<string, string> = {
  USA: 'US',
  UNITEDSTATESOFAMERICA: 'US',
  UK: 'GB',
  GREATBRITAIN: 'GB',
  UNITEDKINGDOMOFGREATBRITAINANDNORTHERNIRELAND: 'GB',
  UAE: 'AE',
  TURKIYE: 'TR',
  CZECHREPUBLIC: 'CZ',
  REPUBLICOFKOREA: 'KR',
  KOREAREPUBLICOF: 'KR',
  KOREASOUTH: 'KR',
  DEMOCRATICPEOPLESREPUBLICOFKOREA: 'KP',
  KOREANORTH: 'KP',
  RUSSIANFEDERATION: 'RU',
  VIETNAM: 'VN',
  REPUBLICOFIRELAND: 'IE',
  HONGKONGSARCHINA: 'HK',
  HONGKONGSAR: 'HK',
  MACAU: 'MO',
  MACAO: 'MO',
  PALESTINE: 'PS',
  STATEOFPALESTINE: 'PS',
  TAIWANPROVINCEOFCHINA: 'TW',
  IRANISLAMICREPUBLICOF: 'IR',
  SYRIANARABREPUBLIC: 'SY',
  LAOPEOPLESDEMOCRATICREPUBLIC: 'LA',
  LAOPDR: 'LA',
  BRUNEIDARUSSALAM: 'BN',
  BOLIVIAPLURINATIONALSTATEOF: 'BO',
  VENEZUELABOLIVARIANREPUBLICOF: 'VE',
  MOLDOVAREPUBLICOF: 'MD',
  TANZANIAUNITEDREPUBLICOF: 'TZ',
  CAPEVERDE: 'CV',
  SWAZILAND: 'SZ',
  EASTTIMOR: 'TL',
  IVORYCOAST: 'CI',
  MYANMAR: 'MM',
  BURMA: 'MM',
  MACEDONIA: 'MK',
  DEMOCRATICREPUBLICOFTHECONGO: 'CD',
  DEMOCRATICREPUBLICOFCONGO: 'CD',
  CONGODEMOCRATICREPUBLICOFTHE: 'CD',
  REPUBLICOFTHECONGO: 'CG',
  REPUBLICOFCONGO: 'CG',
  HOLYSEE: 'VA',
};

export function normalizeCountryCode(country?: string): string {
  const normalized = (country || '').trim().toUpperCase();
  if (countryCodes.has(normalized)) return normalized;
  const key = countryKey(normalized);
  if (countryCodes.has(key)) return key;
  return countryAliases[key] ?? countryNames.get(key) ?? '';
}
