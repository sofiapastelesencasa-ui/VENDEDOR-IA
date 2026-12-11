import type { ProductPriceRecord } from './types.ts';

export interface CountryCatalogEntry {
  code: string;
  name: string;
  defaultCurrency: string;
  currencyWords: string;
  aliases?: string[];
}

export const COUNTRY_CATALOG: CountryCatalogEntry[] = [
  { code: 'MX', name: 'México', defaultCurrency: 'MXN', currencyWords: 'pesos mexicanos', aliases: ['mexico', 'méjico', 'mejico'] },
  { code: 'CO', name: 'Colombia', defaultCurrency: 'COP', currencyWords: 'pesos colombianos' },
  { code: 'PE', name: 'Perú', defaultCurrency: 'PEN', currencyWords: 'soles peruanos', aliases: ['peru'] },
  { code: 'AR', name: 'Argentina', defaultCurrency: 'ARS', currencyWords: 'pesos argentinos' },
  { code: 'CL', name: 'Chile', defaultCurrency: 'CLP', currencyWords: 'pesos chilenos' },
  { code: 'EC', name: 'Ecuador', defaultCurrency: 'USD', currencyWords: 'dólares' },
  { code: 'ES', name: 'España', defaultCurrency: 'EUR', currencyWords: 'euros', aliases: ['espana', 'spain'] },
  {
    code: 'US',
    name: 'Estados Unidos',
    defaultCurrency: 'USD',
    currencyWords: 'dólares',
    aliases: ['usa', 'eeuu', 'ee.uu.', 'ee. uu.', 'united states'],
  },
  { code: 'BO', name: 'Bolivia', defaultCurrency: 'BOB', currencyWords: 'bolivianos' },
  { code: 'PY', name: 'Paraguay', defaultCurrency: 'PYG', currencyWords: 'guaraníes' },
  { code: 'UY', name: 'Uruguay', defaultCurrency: 'UYU', currencyWords: 'pesos uruguayos' },
  { code: 'VE', name: 'Venezuela', defaultCurrency: 'USD', currencyWords: 'dólares' },
  { code: 'CR', name: 'Costa Rica', defaultCurrency: 'CRC', currencyWords: 'colones costarricenses' },
  { code: 'PA', name: 'Panamá', defaultCurrency: 'USD', currencyWords: 'dólares', aliases: ['panama'] },
  {
    code: 'DO',
    name: 'República Dominicana',
    defaultCurrency: 'DOP',
    currencyWords: 'pesos dominicanos',
    aliases: ['republica dominicana', 'rd', 'rep dominicana', 'rep. dominicana'],
  },
  { code: 'GT', name: 'Guatemala', defaultCurrency: 'GTQ', currencyWords: 'quetzales' },
  { code: 'HN', name: 'Honduras', defaultCurrency: 'HNL', currencyWords: 'lempiras' },
  { code: 'SV', name: 'El Salvador', defaultCurrency: 'USD', currencyWords: 'dólares' },
  { code: 'NI', name: 'Nicaragua', defaultCurrency: 'NIO', currencyWords: 'córdobas' },
  { code: 'PR', name: 'Puerto Rico', defaultCurrency: 'USD', currencyWords: 'dólares' },
  { code: 'BR', name: 'Brasil', defaultCurrency: 'BRL', currencyWords: 'reales brasileños', aliases: ['brazil'] },
  { code: 'CA', name: 'Canadá', defaultCurrency: 'CAD', currencyWords: 'dólares canadienses', aliases: ['canada'] },
  { code: 'CU', name: 'Cuba', defaultCurrency: 'CUP', currencyWords: 'pesos cubanos' },
  { code: 'GB', name: 'Reino Unido', defaultCurrency: 'GBP', currencyWords: 'libras esterlinas', aliases: ['uk', 'inglaterra'] },
];

const CURRENCY_WORDS_MAP: Record<string, string> = {
  MXN: 'pesos mexicanos',
  COP: 'pesos colombianos',
  ARS: 'pesos argentinos',
  CLP: 'pesos chilenos',
  UYU: 'pesos uruguayos',
  DOP: 'pesos dominicanos',
  CUP: 'pesos cubanos',
  PEN: 'soles',
  USD: 'dólares',
  EUR: 'euros',
  BRL: 'reales',
  BOB: 'bolivianos',
  PYG: 'guaraníes',
  GTQ: 'quetzales',
  HNL: 'lempiras',
  NIO: 'córdobas',
  CRC: 'colones',
  VES: 'bolívares',
  VED: 'bolívares',
  CAD: 'dólares canadienses',
  GBP: 'libras esterlinas',
};

function foldText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function getCountryByCodeOrName(raw?: string | null): CountryCatalogEntry | null {
  const clean = (raw || '').trim();
  if (!clean) return null;
  const upper = clean.toUpperCase();
  const byCode = COUNTRY_CATALOG.find((c) => c.code === upper);
  if (byCode) return byCode;

  const folded = foldText(clean);
  return (
    COUNTRY_CATALOG.find(
      (c) =>
        foldText(c.name) === folded ||
        (c.aliases && c.aliases.some((alias) => foldText(alias) === folded)),
    ) || null
  );
}

export function normalizeCountryValue(raw?: string | null): string {
  const clean = (raw || '').trim();
  if (!clean) return '';
  const matched = getCountryByCodeOrName(clean);
  if (matched) return matched.code;
  if (/^[a-zA-Z]{2}$/.test(clean)) return clean.toUpperCase();
  return clean.slice(0, 80);
}

export function formatCountryLabel(raw?: string | null): string {
  const clean = (raw || '').trim();
  if (!clean) return '';
  const entry = getCountryByCodeOrName(clean);
  if (entry) return `${entry.name} (${entry.code})`;
  return clean;
}

export function getCurrencyWords(currency?: string | null, countryCode?: string | null): string {
  const currUpper = (currency || '').trim().toUpperCase();
  if (currUpper && CURRENCY_WORDS_MAP[currUpper]) {
    return CURRENCY_WORDS_MAP[currUpper];
  }
  if (countryCode) {
    const entry = getCountryByCodeOrName(countryCode);
    if (entry) return entry.currencyWords;
  }
  return currUpper || 'moneda local';
}

export function formatLocalDisplayWithCurrencyName(
  lp: Pick<ProductPriceRecord, 'displayText' | 'currency' | 'countryCode'>,
): string {
  const dt = (lp.displayText || '').trim();
  if (!dt) return '';
  if ((lp.currency || '').trim().toUpperCase() === 'USD') {
    return dt;
  }
  const words = getCurrencyWords(lp.currency, lp.countryCode).trim();
  if (!words) return dt;
  const foldedDt = foldText(dt);
  const foldedWords = foldText(words);
  if (foldedDt.includes(foldedWords)) {
    return dt;
  }
  return `${dt} ${words}`;
}

export function isAmbiguousCurrencySymbol(displayText: string): boolean {
  const text = (displayText || '').trim();
  if (!text) return false;
  if (!text.includes('$')) return false;
  // Already explicitly disambiguated in display_text itself
  if (
    /(?:US\$|U\$S|USD|MXN|COP|ARS|CLP|UYU|DOP|RD\$|C\$|R\$|MX\$|COL\$|pesos|d[oó]lares)/i.test(
      text,
    )
  ) {
    return false;
  }
  return true;
}

export function findProductPricesForCountry(
  customerCountry: string | null | undefined,
  prices: ProductPriceRecord[] | undefined,
): ProductPriceRecord[] {
  const cleanCustomer = (customerCountry || '').trim();
  if (!cleanCustomer || !prices || prices.length === 0) return [];

  const customerEntry = getCountryByCodeOrName(cleanCustomer);
  const foldedCustomer = foldText(cleanCustomer);

  return prices.filter((price) => {
    const pCode = (price.countryCode || '').trim().toUpperCase();
    const pName = (price.countryName || '').trim();
    if (customerEntry) {
      if (pCode && pCode === customerEntry.code) return true;
      if (pName && foldText(pName) === foldText(customerEntry.name)) return true;
      const pEntry = getCountryByCodeOrName(pCode || pName);
      if (pEntry && pEntry.code === customerEntry.code) return true;
    }
    if (pCode && pCode.toLowerCase() === foldedCustomer) return true;
    if (pName && foldText(pName) === foldedCustomer) return true;
    return false;
  });
}

const NANP_CANADA_AREA_CODES = new Set([
  '204', '226', '236', '249', '250', '289', '306', '343', '365', '367', '368',
  '403', '416', '418', '431', '437', '438', '450', '506', '514', '519', '548',
  '579', '581', '587', '604', '613', '639', '647', '672', '705', '709', '778',
  '780', '782', '807', '819', '825', '867', '873', '902', '905',
]);

const WHATSAPP_PREFIX_TO_COUNTRY: Array<[string, string]> = [
  ['1809', 'DO'],
  ['1829', 'DO'],
  ['1849', 'DO'],
  ['1787', 'PR'],
  ['1939', 'PR'],
  ['593', 'EC'],
  ['591', 'BO'],
  ['595', 'PY'],
  ['598', 'UY'],
  ['506', 'CR'],
  ['507', 'PA'],
  ['502', 'GT'],
  ['503', 'SV'],
  ['504', 'HN'],
  ['505', 'NI'],
  ['351', 'PT'],
  ['52', 'MX'],
  ['57', 'CO'],
  ['51', 'PE'],
  ['54', 'AR'],
  ['56', 'CL'],
  ['58', 'VE'],
  ['55', 'BR'],
  ['53', 'CU'],
  ['34', 'ES'],
  ['33', 'FR'],
  ['39', 'IT'],
  ['44', 'GB'],
  ['49', 'DE'],
];

export function inferCountryCodeFromPhone(phone: string): string | null {
  const digits = (phone || '').replace(/[^\d]/g, '');
  if (!digits || digits.length < 7) return null;

  for (const [prefix, code] of WHATSAPP_PREFIX_TO_COUNTRY) {
    if (digits.startsWith(prefix)) {
      return code;
    }
  }

  if (digits.startsWith('1') && digits.length === 11) {
    const areaCode = digits.slice(1, 4);
    if (NANP_CANADA_AREA_CODES.has(areaCode)) {
      return 'CA';
    }
    return 'US';
  }

  return null;
}

export function getPriceVerificationStatus(
  verifiedAt?: string | null,
  thresholdDays = 30,
): { isStale: boolean; daysSince: number | null } {
  if (!verifiedAt || !verifiedAt.trim()) {
    return { isStale: true, daysSince: null };
  }
  const ms = Date.parse(verifiedAt);
  if (!Number.isFinite(ms)) {
    return { isStale: true, daysSince: null };
  }
  const diffDays = Math.floor((Date.now() - ms) / (24 * 60 * 60 * 1000));
  return {
    isStale: diffDays > thresholdDays,
    daysSince: Math.max(0, diffDays),
  };
}

const UNAMBIGUOUS_CITY_TO_COUNTRY: Record<string, string> = {
  // Perú
  lima: 'PE',
  arequipa: 'PE',
  trujillo: 'PE',
  cusco: 'PE',
  cuzco: 'PE',
  chiclayo: 'PE',
  piura: 'PE',
  huancayo: 'PE',
  iquitos: 'PE',
  tacna: 'PE',
  chimbote: 'PE',
  // Colombia
  bogota: 'CO',
  medellin: 'CO',
  cali: 'CO',
  barranquilla: 'CO',
  bucaramanga: 'CO',
  pereira: 'CO',
  manizales: 'CO',
  'santa marta': 'CO',
  cucuta: 'CO',
  ibague: 'CO',
  villavicencio: 'CO',
  pasto: 'CO',
  monteria: 'CO',
  neiva: 'CO',
  // México
  cdmx: 'MX',
  'ciudad de mexico': 'MX',
  guadalajara: 'MX',
  monterrey: 'MX',
  puebla: 'MX',
  tijuana: 'MX',
  cancun: 'MX',
  queretaro: 'MX',
  toluca: 'MX',
  chihuahua: 'MX',
  hermosillo: 'MX',
  culiacan: 'MX',
  saltillo: 'MX',
  morelia: 'MX',
  aguascalientes: 'MX',
  veracruz: 'MX',
  acapulco: 'MX',
  oaxaca: 'MX',
  mazatlan: 'MX',
  'playa del carmen': 'MX',
  tampico: 'MX',
  reynosa: 'MX',
  // Argentina
  'buenos aires': 'AR',
  caba: 'AR',
  rosario: 'AR',
  mendoza: 'AR',
  tucuman: 'AR',
  'san miguel de tucuman': 'AR',
  'la plata': 'AR',
  'mar del plata': 'AR',
  salta: 'AR',
  neuquen: 'AR',
  'bahia blanca': 'AR',
  bariloche: 'AR',
  // Chile
  valparaiso: 'CL',
  'vina del mar': 'CL',
  concepcion: 'CL',
  antofagasta: 'CL',
  temuco: 'CL',
  rancagua: 'CL',
  talca: 'CL',
  iquique: 'CL',
  'la serena': 'CL',
  'puerto montt': 'CL',
  // Ecuador
  quito: 'EC',
  guayaquil: 'EC',
  cuenca: 'EC',
  ambato: 'EC',
  manta: 'EC',
  portoviejo: 'EC',
  machala: 'EC',
  // España
  madrid: 'ES',
  barcelona: 'ES',
  sevilla: 'ES',
  bilbao: 'ES',
  malaga: 'ES',
  zaragoza: 'ES',
  alicante: 'ES',
  murcia: 'ES',
  // Estados Unidos
  miami: 'US',
  'nueva york': 'US',
  'new york': 'US',
  'los angeles': 'US',
  chicago: 'US',
  houston: 'US',
  dallas: 'US',
  orlando: 'US',
  atlanta: 'US',
  boston: 'US',
  seattle: 'US',
  'san francisco': 'US',
  phoenix: 'US',
  'las vegas': 'US',
  // Bolivia
  cochabamba: 'BO',
  sucre: 'BO',
  oruro: 'BO',
  tarija: 'BO',
  // Paraguay
  asuncion: 'PY',
  'ciudad del este': 'PY',
  encarnacion: 'PY',
  // Uruguay
  montevideo: 'UY',
  'punta del este': 'UY',
  // Venezuela
  caracas: 'VE',
  maracaibo: 'VE',
  barquisimeto: 'VE',
  maracay: 'VE',
  // Costa Rica
  heredia: 'CR',
  alajuela: 'CR',
  puntarenas: 'CR',
  // Panamá
  'ciudad de panama': 'PA',
  // República Dominicana
  'santo domingo': 'DO',
  'punta cana': 'DO',
  'la romana': 'DO',
  'puerto plata': 'DO',
  // Guatemala
  'ciudad de guatemala': 'GT',
  'antigua guatemala': 'GT',
  quetzaltenango: 'GT',
  // Honduras
  tegucigalpa: 'HN',
  'san pedro sula': 'HN',
  // El Salvador
  'san salvador': 'SV',
  // Nicaragua
  managua: 'NI',
  masaya: 'NI',
  // Puerto Rico
  bayamon: 'PR',
  ponce: 'PR',
  mayaguez: 'PR',
  caguas: 'PR',
  // Canadá
  toronto: 'CA',
  montreal: 'CA',
  vancouver: 'CA',
  ottawa: 'CA',
  calgary: 'CA',
  // Brasil
  'sao paulo': 'BR',
  'rio de janeiro': 'BR',
  curitiba: 'BR',
  'belo horizonte': 'BR',
  'porto alegre': 'BR',
  brasilia: 'BR',
  // Cuba
  'la habana': 'CU',
  habana: 'CU',
  // Reino Unido
  londres: 'GB',
  london: 'GB',
  manchester: 'GB',
};

function escapeRegExpCountry(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const EXPLICIT_COUNTRY_TERM_TO_CODE: Array<[string, string]> = (() => {
  const pairs: Array<[string, string]> = [];
  for (const entry of COUNTRY_CATALOG) {
    pairs.push([foldText(entry.name), entry.code]);
    for (const alias of entry.aliases || []) {
      const foldedAlias = foldText(alias);
      // Skip short or Spanish-verb-ambiguous aliases handled with stricter rules
      if (foldedAlias === 'usa' || foldedAlias === 'rd' || foldedAlias.includes('.')) {
        continue;
      }
      pairs.push([foldedAlias, entry.code]);
    }
  }
  for (const [city, code] of Object.entries(UNAMBIGUOUS_CITY_TO_COUNTRY)) {
    pairs.push([city, code]);
  }
  return pairs.sort((a, b) => b[0].length - a[0].length);
})();

const COUNTRY_MENTION_NEGATION_RX =
  /(?:(?:^|[.!?\n,;])\s*(?:antes\s+(?:viv[ií]a|estaba|era)|ya\s+no\s+(?:estoy|vivo)|no\s+(?:soy|estoy|vivo|escribo|compro|resido|me\s+encuentro|es|era))(?:\s+(?:de|en|desde|para))?\s*$|(?:\bno\s+(?:soy|estoy|vivo|escribo|compro|resido|me\s+encuentro)\s+(?:de|en|desde)\s+)$)/i;

/**
 * Extracts the latest explicitly stated (non-negated) country from customer messages.
 * Never deduces country from personal names, phone numbers, or currency words
 * (such as "dólares", "pesos", "soles", "euros"), nor from ambiguous cities
 * (such as Córdoba, Valencia, Mérida, San José, Santiago, Cartagena, León, etc.).
 */
export function extractExplicitCountryFromMessages(messages: string[]): string | null {
  let latestCode: string | null = null;

  for (const rawMsg of messages) {
    const raw = (rawMsg || '').trim();
    if (!raw) continue;

    // Normalize spaced dotted abbreviations while keeping indices simple
    const folded = raw
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\bee\.\s*uu\.?/g, 'eeuu')
      .replace(/\brep\.\s*dominicana\b/g, 'republica dominicana');

    const hits: Array<{ index: number; code: string }> = [];

    for (const [term, code] of EXPLICIT_COUNTRY_TERM_TO_CODE) {
      const rx = new RegExp(`(?<![\\p{L}\\d])${escapeRegExpCountry(term)}(?![\\p{L}\\d])`, 'gu');
      let m: RegExpExecArray | null;
      while ((m = rx.exec(folded)) !== null) {
        hits.push({ index: m.index, code });
      }
    }

    // Strict USA match only when uppercase "USA" (in raw) or preceded by country context (not Spanish verb "usa")
    const strictUsaUpperRx = /\bUSA\b/g;
    let mUsa: RegExpExecArray | null;
    while ((mUsa = strictUsaUpperRx.exec(raw)) !== null) {
      hits.push({ index: mUsa.index, code: 'US' });
    }

    // Strict RD match only when uppercase "RD" (in raw)
    const strictRdUpperRx = /\bRD\b/g;
    let mRd: RegExpExecArray | null;
    while ((mRd = strictRdUpperRx.exec(raw)) !== null) {
      hits.push({ index: mRd.index, code: 'DO' });
    }

    hits.sort((a, b) => a.index - b.index);

    for (const hit of hits) {
      const prefix = folded.slice(Math.max(0, hit.index - 80), hit.index);
      const lastClauseStart = Math.max(
        prefix.lastIndexOf(','),
        prefix.lastIndexOf('.'),
        prefix.lastIndexOf('!'),
        prefix.lastIndexOf('?'),
        prefix.lastIndexOf(';'),
        prefix.lastIndexOf('\n'),
      );
      const clauseBeforeHit =
        lastClauseStart >= 0 ? prefix.slice(lastClauseStart + 1) : prefix;
      if (COUNTRY_MENTION_NEGATION_RX.test(clauseBeforeHit)) {
        continue;
      }
      latestCode = hit.code;
    }
  }

  return latestCode;
}

const CURRENCY_ONLY_TOKEN_RX =
  /^(?:d[oó]lares|euros|soles|pesos|usd|mxn|cop|pen|ars|clp|uyu|dop|eur|brl|bob|pyg|gtq|hnl|nio|crc|ves|moneda|efectivo|tarjeta|transferencia|cuotas|plazos)$/i;

/**
 * Checks whether the customer actually provided a country or location statement
 * (rather than only a personal name, phone number, or currency word).
 */
export function hasCountryOrLocationCue(messages: string[]): boolean {
  if (extractExplicitCountryFromMessages(messages)) {
    return true;
  }

  const joined = messages.join(' ').trim();
  if (!joined) return false;

  const locationCueRx =
    /\b(?:vivo\s+en|estoy\s+en|me\s+encuentro\s+en|resido\s+en|compro\s+desde|escribo\s+desde|realizar[ií]a\s+(?:la\s+|mi\s+)?compra\s+(?:en|desde)|mi\s+pa[ií]s\s+(?:es|:)|soy\s+de|desde)\s+([a-záéíóúñ]{3,})/gi;
  let m: RegExpExecArray | null;
  while ((m = locationCueRx.exec(joined)) !== null) {
    const token = (m[1] || '').trim();
    if (!token) continue;
    if (
      CURRENCY_ONLY_TOKEN_RX.test(token) ||
      /^(?:hace|ya|ayer|hoy|aqu[ií]|entonces|luego|siempre|cero|casa|ahora|donde|d[oó]nde)$/i.test(
        token,
      )
    ) {
      continue;
    }
    return true;
  }

  return false;
}

