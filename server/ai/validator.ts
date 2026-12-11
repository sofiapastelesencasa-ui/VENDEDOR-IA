import {
  PRICE_INVITATION_WITH_BONUS,
  buildPriceInvitationQuestion,
  hasConfiguredSpecialBonus,
  type CommercialStatus,
  type CustomerMemoryRecord,
  type PriorExperienceLevel,
  type ProductMediaRecord,
  type ProductPriceRecord,
  type ProductSheet,
  type ResolvedPriceFlow,
} from '../../shared/types.ts';
import {
  findProductPricesForCountry,
  formatCountryLabel,
  formatLocalDisplayWithCurrencyName,
  getCurrencyWords,
  normalizeCountryValue,
} from '../../shared/countries.ts';
import {
  isAskingPriorExperienceQuestion,
} from './customerMemory.ts';
import { hasAlreadySentAccessNotification } from './purchaseAccessNotification.ts';
import {
  extractDistinctiveProductTokens,
  foldProductText,
  isPostresEnVasoProduct,
} from './productResolver.ts';

export interface ValidationOutcome {
  valid: boolean;
  reasons: string[];
}

function normalizeUrl(raw: string): string {
  return raw
    .trim()
    .replace(/[.,;!?)\]]+$/, '')
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function extractUrls(text: string): string[] {
  const matches = text.match(
    /(?:https?:\/\/|www\.|go\.hotmart\.com\/|pay\.hotmart\.com\/|hotmart\.com\/)[^\s<>"']+/gi,
  );
  return matches ? matches.map((m) => m.replace(/[.,;!?)\]]+$/, '')) : [];
}

function normalizeNumericVariants(token: string): string[] {
  const cleaned = token.trim().replace(/[.,;!?]+$/, '');
  if (!cleaned) return [];
  const variants = new Set<string>([cleaned]);

  const commaAsDecimal = cleaned.replace(',', '.');
  variants.add(commaAsDecimal);
  const asFloat = Number.parseFloat(commaAsDecimal.replace(/(?<=\d)\.(?=\d{3}(?:\D|$))/g, ''));
  if (!Number.isNaN(asFloat)) {
    variants.add(String(asFloat));
    variants.add(asFloat.toFixed(2));
  }

  const digitsOnly = cleaned.replace(/[.,]/g, '');
  if (digitsOnly) variants.add(digitsOnly);

  return Array.from(variants);
}

function extractAuthorizedPriceVariants(product: ProductSheet): Set<string> {
  const allowed = new Set<string>();
  const numericSources = [product.price, product.previousPrice];

  for (const numVal of numericSources) {
    if (typeof numVal === 'number' && Number.isFinite(numVal) && numVal > 0) {
      for (const v of normalizeNumericVariants(String(numVal))) {
        allowed.add(v);
      }
    }
  }

  return allowed;
}

function extractMentionedPrices(text: string): string[] {
  const found: string[] = [];
  const patterns = [
    /(?:US\s*\$|U\$S|R\$|RD\$|C\$|S\/\.?|Bs\.?|\$|€|£|₡|₲)\s*(\d[\d.,]*)/gi,
    /(\d[\d.,]*)\s*(?:d[oó]lares(?:\s+(?:american[oa]s?|usd))?|usd|euros|eur|pesos(?:\s+(?:mexicanos|colombianos|argentinos|chilenos|uruguayos|dominicanos|cubanos))?|mxn|cop|ars|clp|uyu|dop|pen|soles(?:\s+peruanos)?|reales|brl|bolivianos|bob|guaran[ií]es|pyg|quetzales|gtq|lempiras|hnl|c[oó]rdobas|nio|colones|crc|bol[ií]vares|ves)\b/gi,
    /\b(?:usd|mxn|cop|ars|clp|uyu|dop|pen|eur|brl|bob|pyg|gtq|hnl|nio|crc|ves)\s*(\d[\d.,]*)/gi,
    /(?:cuesta|vale|costaba|val[ií]a|equivale\s+a|queda\s+en|precio(?:\s+es|\s+anterior)?(?:\s+de)?|inversi[oó]n(?:\s+es)?(?:\s+de)?|valor(?:\s+es)?(?:\s+de)?|por\s+solo|por\s+tan\s+solo)\s+(?:US\s*\$|U\$S|R\$|S\/\.?|\$|€|£)?\s*(\d[\d.,]*)/gi,
  ];

  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (match[1]) {
        found.push(match[1]);
      }
    }
  }
  return found;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasExactPreviousPriceUsdFormat(text: string, prevTwoDecimals: string): boolean {
  const rx = new RegExp(
    `US\\$\\s*${escapeRegExp(prevTwoDecimals)}(?!\\d)\\s+d[oó]lares(?![\\p{L}\\d])`,
    'u',
  );
  return rx.test(text);
}

function hasBarePreviousPriceWithoutDollars(text: string, prevTwoDecimals: string): boolean {
  const rx = new RegExp(
    `US\\s*\\$\\s*${escapeRegExp(prevTwoDecimals)}(?!\\d)(?!\\s+d[oó]lares(?![\\p{L}\\d]))`,
    'iu',
  );
  return rx.test(text);
}

function foldAccents(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function matchAndMaskVerbatimLocalPrices(
  replyText: string,
  localPrices: ProductPriceRecord[],
): { maskedText: string; matchedPrices: ProductPriceRecord[] } {
  let maskedText = replyText;
  const matchedPrices: ProductPriceRecord[] = [];

  // Longest display_text first to avoid partial masking
  const sorted = [...localPrices]
    .filter((lp) => lp.displayText.trim().length > 0)
    .sort((a, b) => b.displayText.length - a.displayText.length);

  for (const lp of sorted) {
    const dt = lp.displayText.trim();
    const startsDigit = /^\d/.test(dt);
    const endsDigit = /\d$/.test(dt);
    const pattern = `${startsDigit ? '(?<!\\d)' : ''}${escapeRegExp(dt)}${endsDigit ? '(?!\\d)' : ''}`;
    const rx = new RegExp(pattern, 'g');
    if (rx.test(maskedText)) {
      matchedPrices.push(lp);
      maskedText = maskedText.replace(rx, '__LOCAL_PRICE__');
    }
  }

  return { maskedText, matchedPrices };
}

export function customerExplicitlyAskedForLinkAgain(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ').toLowerCase();
  return /\b(enlace|link|url|env[ií]amelo|enviamelo|m[aá]ndamelo|mandamelo|p[aá]samelo|pasamelo|de\s+nuevo|otra\s+vez|no\s+(?:lo\s+)?(?:veo|encuentro|tengo))\b/i.test(
    joined,
  );
}

function customerExplicitlyAskedForLink(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ').toLowerCase();
  return /\b(enlace|link|url|página|pagina|web|inscribirme|inscripción|inscripcion|env[ií]amelo|enviamelo|m[aá]ndamelo|mandamelo|p[aá]samelo|pasamelo|checkout)\b/.test(
    joined,
  );
}

export function customerAskedAboutPriceOrPayment(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ');
  return /(?:precio|cuesta|vale|costo|valor|inversi[oó]n|cu[aá]nto\s+(?:es|sale|cuesta|vale|ser[ií]a|est[aá])|m[eé]todos?\s+de\s+pago|formas?\s+de\s+pago|medios?\s+de\s+pago|c[oó]mo\s+(?:se\s+)?paga|c[oó]mo\s+pagar|puedo\s+pagar|tarjeta|efectivo|transferencia|oxxo|paypal|cuotas?|plazos?|mensualidades?|meses\s+sin\s+intereses|financiaci[oó]n|financiamiento)/i.test(
    joined,
  );
}

export function customerAskedAboutInstallments(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ');
  return /\b(?:cuotas?|plazos?|a\s+plazos|mensualidades?|meses\s+sin\s+intereses|msi|financiaci[oó]n|financiamiento|pagar\s+en\s+partes|en\s+abonos?)\b/i.test(
    joined,
  );
}

export const PERU_CONFIRMED_INSTALLMENTS = [
  { count: 2, amountStr: '35.00', variants: ['35', '35.00'] },
  { count: 3, amountStr: '23.33', variants: ['23.33'] },
  { count: 11, amountStr: '6.36', variants: ['6.36'] },
  { count: 12, amountStr: '5.83', variants: ['5.83'] },
] as const;

const PERU_INSTALLMENT_AMOUNT_VARIANTS = new Set<string>(
  PERU_CONFIRMED_INSTALLMENTS.flatMap((item) => [...item.variants]),
);
const PERU_INSTALLMENT_PAIR_BY_COUNT = new Map<number, (typeof PERU_CONFIRMED_INSTALLMENTS)[number]>(
  PERU_CONFIRMED_INSTALLMENTS.map((item) => [item.count, item]),
);

const SINGLE_PAYMENT_ONLY_RX =
  /(?:\b(?:solo|solamente|[uú]nicamente)\s+(?:se\s+puede\s+)?(?:pagar|abonar|comprar|hacer(?:se)?)\s+(?:en\s+)?(?:una?\s+(?:sola\s+)?exhibici[oó]n|un\s+(?:solo\s+)?pago|al\s+contado|de\s+contado)\b|\b(?:solo|solamente|[uú]nicamente)\s+(?:en\s+)?una?\s+(?:sola\s+)?exhibici[oó]n\b|\bno\s+(?:se\s+puede|es\s+posible|aceptamos|ofrecemos|tenemos|hay|maneja(?:mos)?|cuenta\s+con)\s+(?:pagos?\s+)?(?:en\s+|a\s+|con\s+)?(?:cuotas|plazos|mensualidades)\b|\b(?:cuotas|plazos|mensualidades)\s+no\s+(?:est[aá]n?\s+)?disponibles?\b)/i;

const ASKING_CUSTOMER_COUNTRY_QUESTION_RX =
  /(?:[^.!?\n]*\b(?:(?:de|desde|en)\s+qu[eé]\s+pa[ií]s|cu[aá]l\s+es\s+(?:tu|su)\s+pa[ií]s|de\s+d[oó]nde\s+(?:eres|nos\s+escribes|me\s+escribes|compras|realizas)|desde\s+d[oó]nde\s+(?:nos\s+escribes|me\s+escribes|realizar[ií]as|compras|realizas))[^.!?\n]*\?|\b(?:dime|cu[eé]ntame|ind[ií]came|conf[ií]rmame|comp[aá]rteme)\s+(?:de\s+|desde\s+|en\s+)?(?:qu[eé]\s+pa[ií]s|tu\s+pa[ií]s|desde\s+d[oó]nde\s+(?:realizar[ií]as|compras|escribes))\b)/i;

export function isAskingCustomerCountryQuestion(text: string): boolean {
  return ASKING_CUSTOMER_COUNTRY_QUESTION_RX.test(text || '');
}

export function isPricePreQuestionMessage(text: string): boolean {
  const plain = (text || '').replace(/\*/g, '');
  return (
    /te\s+paso\s+los\s+precios(?:\s+y\s+(?:el\s+bono\s+especial(?:\s+de\s+esta\s+semana)?|la\s+promoci[oó]n(?:\s+vigente)?))?\s+para\s+que\s+los\s+revises\s+sin\s+compromiso/i.test(
      plain,
    ) || /quieres\s+que\s+te\s+cuente\s+cu[aá]nto\s+cuesta/i.test(plain)
  );
}

export function isEnrollmentInvitationMessage(text: string): boolean {
  const clean = (text || '').trim();
  if (!clean) return false;
  if (isPricePreQuestionMessage(clean)) return false;
  if (
    /\b(?:pudiste\s+(?:ver|revisar|abrir)|lograste\s+(?:ver|abrir)|ya\s+(?:viste|abriste)|tuviste\s+(?:alg[uú]n\s+)?(?:problema|inconveniente))\b/i.test(
      clean,
    )
  ) {
    return false;
  }

  // Extract trailing question(s) or full text if short
  const questionSegments = clean.match(/[^.!?\n]*\?/g);
  const target =
    questionSegments && questionSegments.length > 0
      ? questionSegments[questionSegments.length - 1]
      : clean;

  return (
    /(?:te\s+gustar[ií]a|quieres|deseas|te\s+parece|te\s+animas|vamos|empezamos|hacemos|iniciamos)\b[^?]{0,90}\b(?:ayud(?:arte|e)\s+con\s+(?:tu|la)\s+inscripci[oó]n|inscribirte|tu\s+inscripci[oó]n|reservar\s+tu\s+lugar|empezar\s+el\s+curso|acceder\s+al\s+curso|realizar\s+(?:tu|la)\s+(?:inscripci[oó]n|compra)|adquirir(?:lo)?|comprar(?:lo)?|el\s+enlace|el\s+link)\b/i.test(
      target,
    ) ||
    /(?:¿|\b)(?:te\s+ayudo|te\s+env[ií]o|te\s+mando|te\s+paso|te\s+comparto)\b[^?]{0,90}\b(?:inscripci[oó]n|inscribirte|reservar\s+tu\s+lugar|empezar\s+el\s+curso|enlace|link)\b/i.test(
      target,
    ) ||
    /(?:¿|\b)list[oa]\s+para\b[^?]{0,60}\b(?:inscribirte|empezar|reservar\s+tu\s+lugar)\b/i.test(
      target,
    )
  );
}

export function isEnrollmentRejectionOrHesitation(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ').trim();
  if (!joined) return false;
  return (
    /\b(?:no\s+(?:me\s+)?escrib(?:as|an)\s+m[aá]s|no\s+quiero\s+(?:recibir\s+)?m[aá]s\s+mensajes|dej(?:a|en)\s+de\s+(?:escribirme|enviarme|mandarme)|dar(?:me)?\s+de\s+baja|qu[ií]tame\s+de\s+la\s+lista|no\s+me\s+contacten)\b/i.test(
      joined,
    ) ||
    /^\s*(?:no|nel|nop|nope|para\s+nada)\s*[!.,?]*\s*$/i.test(joined) ||
    /\b(?:no\s+gracias|no\s+me\s+interesa|por\s+ahora\s+no|ahora\s+no|ahorita\s+no|todav[ií]a\s+no|a[uú]n\s+no|m[aá]s\s+(?:tarde|adelante)|otro\s+d[ií]a|despu[eé]s|luego|lo\s+(?:voy\s+a\s+)?pensar|d[eé]jame\s+pensar(?:lo)?|pensarlo|no\s+estoy\s+segur[oa]|no\s+puedo|no\s+tengo\s+(?:dinero|plata|tarjeta|como\s+pagar)|muy\s+caro|es\s+caro|costoso|prefiero\s+no|tal\s+vez\s+(?:despu[eé]s|luego)|quiz[aá]s?\s+(?:despu[eé]s|luego)|mejor\s+no|no\s+quiero)\b/i.test(
      joined,
    )
  );
}

function hasSubstantiveUnrelatedQuestion(joined: string): boolean {
  const isPureLinkQuestion =
    /^\s*(?:(?:s[ií]+|claro|dale|ok|okay|bueno|perfecto|por\s+supuesto)[,\s]*)?¿?\s*(?:me\s+(?:env[ií]as|mandas|pasas|compartes|das)|puedes\s+(?:enviarme|mandarme|pasarme)|c[oó]mo\s+(?:me\s+inscribo|es\s+la\s+inscripci[oó]n|se\s+inscribe)|d[oó]nde\s+(?:me\s+inscribo|pago|compro)|cu[aá]l\s+es)\b[^?]{0,50}\b(?:enlace|link|inscripci[oó]n|inscribo|curso)\b[?!.\s]*$/i.test(
      joined,
    );
  if (isPureLinkQuestion) return false;

  if (/[?¿]/.test(joined)) return true;
  if (
    /\b(?:pero|aunque|duda|pregunta|c[oó]mo\s+(?:son|funciona|se\s+paga)|cu[aá]nto\s+(?:cuesta|vale|es|dura)|precio|garant[ií]a|reembolso|certificado|cuotas|efectivo|transferencia|oxxo|paypal|zoom|grabadas?|horario|pa[ií]s|soy\s+de)\b/i.test(
      joined,
    )
  ) {
    return true;
  }
  return false;
}

const AFFIRMATIVE_SEGMENT_RX =
  /^(?:(?:hola|buenos?\s+d[ií]as?|buenas?\s+tardes?|buenas?\s+noches?|amig[oa]|profe|mar[ií]a|por\s+favor|porfa|favor|muchas\s+gracias|gracias)\s+)*(?:s[ií]+p*|s[ií]+|claro(?:\s+que\s+s[ií]+)?|por\s+supuesto|est[aá]\s+bien|dale(?:\s+pues)?|vamos|me\s+interesa(?:\s+mucho)?|(?:env[ií]amelo|enviamelo|m[aá]ndamelo|mandamelo|p[aá]samelo|pasamelo|env[ií]ame|m[aá]ndame|p[aá]same|dame)(?:\s+(?:el\s+)?(?:enlace|link)(?:\s+de\s+inscripci[oó]n)?)?|(?:s[ií]+\s+)?(?:quiero|deseo|me\s+gustar[ií]a|quisiera)\s+inscribirme|ay[uú]dame(?:\s+(?:a\s+inscribirme|con\s+(?:mi|la)\s+inscripci[oó]n|por\s+favor))?|perfecto|de\s+acuerdo|ok(?:ay)?|vale|bueno|genial|excelente|s[uú]per|super|listo|con\s+(?:mucho\s+)?gusto|de\s+una|adelante|hag[aá]moslo|s[ií]+\s+quiero|me\s+encantar[ií]a|yes)(?:\s+(?:por\s+favor|porfa|muchas\s+gracias|gracias|pues|por\s+fa|amig[oa]))*$/i;

const POLITE_FILLER_SEGMENT_RX =
  /^(?:hola|buenos?\s+d[ií]as?|buenas?\s+tardes?|buenas?\s+noches?|por\s+favor|porfa|por\s+fa|favor|muchas\s+gracias|gracias|amig[oa]|profe|mar[ií]a)$/i;

export function isAffirmativeEnrollmentReply(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ').trim();
  if (!joined) return false;
  if (isEnrollmentRejectionOrHesitation(latestMessages)) return false;
  if (/\bno\b/i.test(joined)) return false;
  if (hasSubstantiveUnrelatedQuestion(joined)) return false;

  const normalized = joined
    .replace(/\p{Extended_Pictographic}/gu, ' ')
    .replace(/[!¡¿?()[\]"'«»]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return false;

  if (AFFIRMATIVE_SEGMENT_RX.test(normalized)) {
    return true;
  }

  const segments = normalized
    .split(/\s*(?:,|;|\.|(?:\by\b)|(?:\be\b))\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length > 0 && segments.length <= 4) {
    const hasAffirmative = segments.some((seg) => AFFIRMATIVE_SEGMENT_RX.test(seg));
    const allAllowed = segments.every(
      (seg) => AFFIRMATIVE_SEGMENT_RX.test(seg) || POLITE_FILLER_SEGMENT_RX.test(seg),
    );
    return hasAffirmative && allAllowed;
  }

  return false;
}

export function customerExplicitlyRequestsEnrollmentLink(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ').trim();
  if (!joined) return false;
  if (isEnrollmentRejectionOrHesitation(latestMessages)) return false;
  if (/\bno\b/i.test(joined) && !/\bno\s+(?:lo\s+)?(?:veo|encuentro|abro|recib[ií])\b/i.test(joined)) {
    return false;
  }
  if (hasSubstantiveUnrelatedQuestion(joined)) return false;

  return /\b(?:(?:quiero|deseo|me\s+gustar[ií]a|quisiera|voy\s+a)\s+inscribirme|c[oó]mo\s+me\s+inscribo|d[oó]nde\s+me\s+inscribo|(?:env[ií]ame|m[aá]ndame|p[aá]same|dame|comp[aá]rteme)\s+(?:el\s+)?(?:enlace|link)|env[ií]amelo|m[aá]ndamelo|p[aá]samelo|(?:enlace|link)\s+de\s+inscripci[oó]n)\b/i.test(
    joined,
  );
}

export function countEmojis(text: string): number {
  const matches = text.match(/\p{Extended_Pictographic}/gu);
  return matches ? matches.length : 0;
}

function isCountryUsdOrMissing(
  customerCountry: string | undefined,
  productPrices: ProductPriceRecord[] | undefined,
): boolean {
  const prices = findProductPricesForCountry(customerCountry, productPrices);
  if (prices.length === 0) return true;
  return prices.every((lp) => lp.currency.trim().toUpperCase() === 'USD');
}

export function customerAskedAboutClassFormat(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ');
  return /(?:c[oó]mo\s+(?:son|funcionan|se\s+(?:ven|toman|reciben|entregan))\s+(?:las\s+clases|el\s+curso|los?\s+m[oó]dulos?|el\s+contenido)|c[oó]mo\s+se\s+(?:recibe|accede|ve|toma|entrega)\s+(?:el\s+(?:contenido|curso)|las\s+clases)|c[oó]mo\s+(?:recibo|veo|tomo|accedo\s+a)\s+(?:el\s+(?:curso|contenido)|las\s+clases)|son\s+(?:en\s+)?videos?|es\s+(?:en\s+)?video|en\s+video|videos?|son\s+grabadas?|es\s+grabado|grabadas?|pregrabadas?|son\s+en\s+vivo|es\s+en\s+vivo|por\s+zoom|formato\s+del\s+curso|en\s+qu[eé]\s+formato)/i.test(
    joined,
  );
}

function findColdTransactionalWord(replyText: string): string | null {
  const masked = replyText.replace(
    /\b(?:m[eé]todos?|formas?|medios?|opciones?)\s+de\s+pago\b/gi,
    '__PAYMENT_METHODS__',
  );
  const hit = masked.match(
    /\b(?:pagar|paga|pagarlo|pagarla|pagues|pago|comprar|compra|comprarlo|comprarla|compres)\b/i,
  );
  return hit ? hit[0] : null;
}

function findUngroundedHypeClaims(replyText: string, product: ProductSheet): string[] {
  const activePromosText = foldAccents(product.activePromotions || '');
  const activePromosAndExtra = foldAccents(`${product.activePromotions || ''} ${product.extraInfo || ''}`);
  const foldedReply = foldAccents(replyText);

  const promoSpecificChecks: Array<{ rx: RegExp; label: string }> = [
    {
      rx: /\b(ultimos?\s+cupos?|pocos?\s+cupos?|cupos?\s+limitados?|plazas?\s+limitadas?|pocos?\s+lugares?|quedan\s+\d+\s+(?:cupos?|lugares?))\b/i,
      label: 'cupos limitados no autorizados',
    },
    {
      rx: /\b((?:por\s+)?tiempo\s+limitado|oferta\s+limitada|promocion\s+limitada|fecha\s+limite|cierra\s+hoy|solo\s+por\s+hoy|hasta\s+hoy|termina\s+hoy|vence\s+hoy|se\s+acaba\s+hoy|ultimo\s+dia|ultimos?\s+dias?|ultimas?\s+horas?|quedan\s+\d+\s+horas?|oferta\s+relampago|cronometro|cuenta\s+regresiva)\b/i,
      label: 'urgencia, tiempo limitado, cronómetro o fecha límite no autorizada',
    },
    {
      rx: /\b(?:(?:solo\s+|valida?\s+|valido\s+|termina\s+|vence\s+)?hasta\s+el|(?:termina|vence|cierra|expira)\s+el)\s+\d{1,2}(?:\s+de\s+[a-z]+)?\b/i,
      label: 'fecha límite no autorizada',
    },
    {
      rx: /\b(\d+\s*%\s*de\s*descuento|mitad\s+de\s+precio)\b/i,
      label: 'porcentaje de descuento no autorizado',
    },
  ];

  const generalHypeChecks: Array<{ rx: RegExp; label: string }> = [
    {
      rx: /\b(gana\s+dinero|ganancias?\s+(?:seguras?|garantizadas?)|ingresos?\s+(?:seguros?|garantizados?)|dinero\s+f[aá]cil|te\s+garantizo\s+(?:que\s+)?(?:ganar[aá]s|ingresos|ganancias)|hazte\s+ric[oa])\b/i,
      label: 'promesa de ingresos o ganancias no autorizada',
    },
  ];

  const violations: string[] = [];
  for (const item of promoSpecificChecks) {
    const match = foldedReply.match(item.rx);
    if (match) {
      const matchedSnippet = match[0].trim();
      if (!activePromosText.includes(matchedSnippet)) {
        violations.push(item.label);
      }
    }
  }
  for (const item of generalHypeChecks) {
    const match = foldedReply.match(item.rx);
    if (match) {
      const matchedSnippet = match[0].trim();
      if (!activePromosAndExtra.includes(matchedSnippet)) {
        violations.push(item.label);
      }
    }
  }
  return violations;
}

const ALWAYS_FORBIDDEN_MEDIA_ANNOUNCEMENT_RX =
  /\b(te\s+adjunto|aqu[ií]\s+tienes\s+(?:la\s+imagen|esta\s+imagen|el\s+archivo|la\s+foto)|la\s+portada|el\s+collage|la\s+imagen\s+de(?:\s+la)?\s+\w+|esta\s+imagen|este\s+gr[aá]fico|te\s+dejo\s+(?:la\s+imagen|esta\s+foto)|(?:te\s+comparto|te\s+env[ií]o|te\s+mando)\s+(?:una?|la|esta|el)?\s*(?:imagen|foto|portada|collage|captura|archivo))\b/i;

const WITH_MEDIA_FORBIDDEN_PHRASES_RX =
  /\b(te\s+comparto|te\s+env[ií]o|te\s+adjunto|te\s+mando|aqu[ií]\s+tienes\s+(?:la\s+imagen|esta\s+imagen|el\s+archivo|la\s+foto)|la\s+portada|el\s+collage|la\s+imagen\s+de(?:\s+la)?\s+\w+|esta\s+imagen|este\s+gr[aá]fico)\b/i;

const CROSS_PRODUCT_GENERIC_STOPWORDS = new Set([
  'para', 'como', 'sobre', 'entre', 'desde', 'todo', 'toda', 'todos', 'todas',
  'nuestro', 'nuestra', 'nuestros', 'nuestras', 'este', 'esta', 'estos', 'estas',
  'curso', 'cursos', 'programa', 'online', 'digital', 'digitales', 'clase', 'clases',
  'leccion', 'lecciones', 'modulo', 'modulos', 'bono', 'bonos', 'regalo', 'regalos',
  'beneficio', 'beneficios', 'caracteristica', 'caracteristicas', 'guia', 'guias',
  'plantilla', 'plantillas', 'manual', 'manuales', 'acceso', 'vida', 'inmediato',
  'garantia', 'dias', 'hotmart', 'aprende', 'aprender', 'cero', 'paso', 'practico',
  'practica', 'practicos', 'practicas', 'profesional', 'profesionales', 'completo',
  'completa', 'emprende', 'emprender', 'casa', 'vender', 'ventas', 'venta',
  'cliente', 'clientes', 'clientas', 'negocio', 'negocios', 'tecnica', 'tecnicas',
  'incluido', 'incluida', 'incluye', 'especial', 'especiales', 'exclusivo', 'exclusiva',
  'semana', 'semanas', 'actualizado', 'actualizaciones', 'certificado', 'certificados',
  'soporte', 'comunidad', 'grupo', 'privado', 'material', 'descargable', 'descargables',
  'recurso', 'recursos', 'herramienta', 'herramientas', 'estrategia', 'estrategias',
  'metodo', 'metodos', 'sistema', 'calidad', 'alta', 'definicion', 'video', 'videos',
  'grabado', 'grabados', 'grabada', 'grabadas', 'principiante', 'principiantes',
  'avanzado', 'avanzada', 'facil', 'rapido', 'rapida', 'rentable', 'rentables',
  'exitoso', 'exitosa', 'exito', 'precio', 'precios', 'promocion', 'promociones',
  'gratis', 'gratuito', 'gratuita', 'adicional', 'adicionales', 'extra', 'extras',
  'incondicional', 'satisfaccion', 'devolucion', 'reembolso', 'dinero', 'total',
  'finalizacion', 'ritmo', 'pais', 'cualquier', 'nivel', 'tiempo', 'real', 'vivo',
  'mejor', 'mejores', 'mayor', 'mas', 'tener', 'puedes', 'tendras', 'podras',
  'dominar', 'domina', 'lograr', 'organizar', 'ahorrar', 'generar', 'ingresos',
]);

function extractGuaranteeDaysFromText(raw: string): Set<number> {
  const days = new Set<number>();
  for (const match of (raw || '').matchAll(/\b(\d+)\s*d[ií]as?\b/gi)) {
    const val = Number.parseInt(match[1], 10);
    if (Number.isFinite(val) && val > 0) days.add(val);
  }
  return days;
}

function extractClaimedGuaranteeDays(replyText: string): number[] {
  const claimed: number[] = [];
  const patterns = [
    /\b(\d+)\s*d[ií]as?\s+(?:de\s+)?(?:garant[ií]a(?:\s+incondicional)?|prueba|reembolso|devoluci[oó]n)\b/gi,
    /\bgarant[ií]a(?:\s+incondicional)?(?:\s+de)?\s*(\d+)\s*d[ií]as?\b/gi,
    /\b(?:pru[eé]ba(?:lo|la)?|prueba(?:lo|la)?)\s+(?:por|durante)\s+(\d+)\s*d[ií]as?\b/gi,
  ];
  for (const rx of patterns) {
    for (const match of (replyText || '').matchAll(rx)) {
      const val = Number.parseInt(match[1], 10);
      if (Number.isFinite(val) && val > 0 && !claimed.includes(val)) {
        claimed.push(val);
      }
    }
  }
  return claimed;
}

function cleanCatalogItemText(raw: string): string {
  return (raw || '')
    .replace(
      /^(?:bono|m[oó]dulo|beneficio|caracter[ií]stica|regalo)\s*(?:\d+|#\d+|extra|especial)?\s*[:\-–.]?\s*/i,
      '',
    )
    .trim();
}

function buildProductTextCorpus(product: ProductSheet): string {
  return foldProductText(
    [
      product.name,
      product.description,
      product.courseContent,
      product.guarantee,
      product.targetAudience,
      product.activePromotions,
      product.extraInfo,
      ...(product.benefits || []),
      ...(product.features || []),
      ...(product.modules || []),
      ...(product.bonuses || []),
      ...(product.faq || []),
      ...(product.objections || []),
    ]
      .filter(Boolean)
      .join(' '),
  );
}

function extractFoldedWords(foldedText: string, minLen = 4): string[] {
  return (foldedText.match(/\b[\p{L}\d]+\b/gu) || []).filter(
    (w) => w.length >= minLen && !/^\d+$/.test(w),
  );
}

export function validateSalesReply(params: {
  replyText: string;
  product: ProductSheet;
  linkAlreadySent: boolean;
  latestCustomerMessages: string[];
  forbidAllUrls?: boolean;
  isFollowup?: boolean;
  hasSelectedMedia?: boolean;
  linkIncluded?: boolean;
  linkUrl?: string;
  customerCountry?: string;
  customerCity?: string;
  knownExperienceLevel?: PriorExperienceLevel;
  isConsultativeDiscoveryTurn?: boolean;
  productPrices?: ProductPriceRecord[];
  bonusesAlreadyListed?: boolean;
  isPresentationTurn?: boolean;
  answeringPriceOffer?: boolean;
  answeringEnrollmentOffer?: boolean;
  followupAfterPricePreQuestion?: boolean;
  currentStatus?: CommercialStatus;
  customerMemory?: CustomerMemoryRecord | null;
  welcomeAlreadySent?: boolean;
  isReturningGreeting?: boolean;
  needsProductClarification?: boolean;
  otherProducts?: ProductSheet[];
  hasInboundImages?: boolean;
  imageIsPaymentReceipt?: boolean;
  imageIsUnclear?: boolean;
}): ValidationOutcome {
  const {
    replyText,
    product,
    linkAlreadySent,
    latestCustomerMessages,
    forbidAllUrls,
    isFollowup,
    hasSelectedMedia,
    linkIncluded,
    linkUrl,
    customerCountry,
    customerCity,
    knownExperienceLevel,
    isConsultativeDiscoveryTurn,
    productPrices,
    bonusesAlreadyListed,
    isPresentationTurn,
    answeringPriceOffer,
    answeringEnrollmentOffer,
    followupAfterPricePreQuestion,
    currentStatus,
    customerMemory,
    welcomeAlreadySent,
    isReturningGreeting,
    needsProductClarification,
    otherProducts,
    hasInboundImages,
    imageIsPaymentReceipt,
    imageIsUnclear,
  } = params;
  const reasons: string[] = [];
  const isPostres = isPostresEnVasoProduct(product);

  if (!replyText || !replyText.trim()) {
    reasons.push('La respuesta no puede estar vacía. Redacta un mensaje natural para el cliente.');
    return {
      valid: false,
      reasons,
    };
  }

  // 0a. Product naming rule (Postres en Vaso specific) & Cross-product leak guard
  if (isPostres && !needsProductClarification) {
    const customerAskedExactTitle =
      /\b(?:nombre\s+(?:completo|exacto|oficial)|c[oó]mo\s+se\s+llama|t[ií]tulo\s+(?:completo|oficial)|emprende\s+desde\s+casa)\b/i.test(
        latestCustomerMessages.join(' '),
      );
    if (!customerAskedExactTitle) {
      const longTitleHit = replyText.match(
        /postres\s+en\s+vaso\s*[:\-–]?\s*emprende\s+desde\s+casa/i,
      );
      if (longTitleHit) {
        reasons.push(
          `No uses "${longTitleHit[0]}" salvo que el cliente pregunte expresamente el título completo. Llama al producto *curso de postres en vaso*.`,
        );
      }
    }
  }

  // 0a-multi. Cross-product isolation: never include another product's affiliate link, guarantee, bonuses, benefits or features
  const otherList = Array.isArray(otherProducts) ? otherProducts : [];
  const lowerReply = replyText.toLowerCase();
  const foldedReply = foldProductText(replyText);
  const foldedActiveName = foldProductText(product.name);
  const foldedCustomerText = foldProductText(latestCustomerMessages.join(' '));
  const activeProductCorpus = buildProductTextCorpus(product);
  const activeGuaranteeDays = extractGuaranteeDaysFromText(product.guarantee || '');

  if (!needsProductClarification) {
    const claimedDays = extractClaimedGuaranteeDays(replyText);
    for (const days of claimedDays) {
      if (activeGuaranteeDays.size > 0 && !activeGuaranteeDays.has(days)) {
        reasons.push(
          `La garantía oficial de "${product.name}" según su ficha es "${product.guarantee}", no de ${days} días. No mezcles garantías de otros productos.`,
        );
      } else if (activeGuaranteeDays.size === 0) {
        const anotherUsesDays = otherList.some(
          (o) => o && o.id !== product.id && extractGuaranteeDaysFromText(o.guarantee || '').has(days),
        );
        if (!product.guarantee.trim() || anotherUsesDays) {
          reasons.push(
            `No ofrezcas ${days} días de garantía porque no corresponde a la garantía configurada para "${product.name}" ("${product.guarantee || 'sin días configurados'}").`,
          );
        }
      }
    }
  }

  for (const other of otherList) {
    if (!other || other.id === product.id) continue;
    const otherLink = (other.affiliateLink || '').trim();
    if (otherLink && lowerReply.includes(otherLink.toLowerCase())) {
      reasons.push(
        `El enlace incluido pertenece a otro producto (${other.name}). Usa ÚNICAMENTE el enlace oficial de ${product.name}.`,
      );
    }

    if (!needsProductClarification) {
      if (!isPresentationTurn) {
        const foldedOtherName = foldProductText(other.name);
        const activeTokens = new Set(extractDistinctiveProductTokens(product));
        const otherDistinctive = extractDistinctiveProductTokens(other).filter(
          (token) => !activeTokens.has(token) && !new RegExp(`\\b${escapeRegExp(token)}\\b`).test(foldedCustomerText),
        );
        const otherDistinctiveHits = otherDistinctive.filter((token) =>
          new RegExp(`\\b${escapeRegExp(token)}\\b`).test(foldedReply),
        );
        const leakedFullOtherName =
          foldedOtherName.length >= 6 &&
          !foldedActiveName.includes(foldedOtherName) &&
          foldedReply.includes(foldedOtherName) &&
          !foldedCustomerText.includes(foldedOtherName);
        const leakedPostresShortName =
          !isPostres &&
          isPostresEnVasoProduct(other) &&
          /\bpostres?\s+en\s+vaso\b/.test(foldedReply) &&
          !/\bpostres?\s+en\s+vaso\b/.test(foldedCustomerText);
        const leakedDistinctivePair =
          otherDistinctive.length >= 2 && otherDistinctiveHits.length >= 2;

        if (leakedFullOtherName || leakedPostresShortName || leakedDistinctivePair) {
          reasons.push(
            `Mencionaste otro producto del catálogo ("${other.name}") cuando la conversación actual es exclusivamente sobre "${product.name}". No mezcles productos.`,
          );
        }
      }

      // Guarantee distinctive terms check against other product
      if ((other.guarantee || '').trim()) {
        const foldedOtherGuarantee = foldProductText(other.guarantee);
        const guaranteeTokens = extractFoldedWords(foldedOtherGuarantee, 5).filter(
          (tok) =>
            !CROSS_PRODUCT_GENERIC_STOPWORDS.has(tok) &&
            !new RegExp(`\\b${escapeRegExp(tok)}\\b`).test(activeProductCorpus) &&
            !new RegExp(`\\b${escapeRegExp(tok)}\\b`).test(foldedCustomerText),
        );
        const matchedGuaranteeTokens = Array.from(new Set(guaranteeTokens)).filter((tok) =>
          new RegExp(`\\b${escapeRegExp(tok)}\\b`).test(foldedReply),
        );
        if (matchedGuaranteeTokens.length >= 2) {
          reasons.push(
            `Mencionaste términos de garantía pertenecientes a otro producto (${other.name}). Usa únicamente la garantía de "${product.name}".`,
          );
        }
      }

      // Cross-product leak check for bonuses, benefits, modules, and features
      const otherCatalogGroups: Array<{ label: string; items: string[] }> = [
        { label: 'bono', items: other.bonuses || [] },
        { label: 'beneficio', items: other.benefits || [] },
        { label: 'módulo', items: other.modules || [] },
        { label: 'característica', items: other.features || [] },
      ];

      const otherExclusiveDomainTokens = new Set<string>();
      let leakedExactItemMsg: string | null = null;

      for (const group of otherCatalogGroups) {
        for (const rawItem of group.items) {
          const cleanedItem = cleanCatalogItemText(rawItem);
          const foldedItem = foldProductText(cleanedItem);
          if (!foldedItem) continue;

          const itemWords4 = extractFoldedWords(foldedItem, 4);
          const itemExclusiveNonGeneric = itemWords4.filter(
            (w) =>
              !CROSS_PRODUCT_GENERIC_STOPWORDS.has(w) &&
              !new RegExp(`\\b${escapeRegExp(w)}\\b`).test(activeProductCorpus) &&
              !new RegExp(`\\b${escapeRegExp(w)}\\b`).test(foldedCustomerText),
          );

          for (const w of itemWords4) {
            if (
              w.length >= 5 &&
              !CROSS_PRODUCT_GENERIC_STOPWORDS.has(w) &&
              !new RegExp(`\\b${escapeRegExp(w)}\\b`).test(activeProductCorpus) &&
              !new RegExp(`\\b${escapeRegExp(w)}\\b`).test(foldedCustomerText)
            ) {
              otherExclusiveDomainTokens.add(w);
            }
          }

          if (
            !leakedExactItemMsg &&
            foldedItem.length >= 10 &&
            itemExclusiveNonGeneric.length >= 1 &&
            !activeProductCorpus.includes(foldedItem) &&
            !foldedCustomerText.includes(foldedItem) &&
            new RegExp(`(?:^|[^\\p{L}\\d])${escapeRegExp(foldedItem)}(?=$|[^\\p{L}\\d])`, 'u').test(
              foldedReply,
            )
          ) {
            leakedExactItemMsg = `Incluiste un ${group.label} perteneciente a otro producto (${other.name}: "${cleanedItem}") cuando la conversación actual es exclusivamente sobre "${product.name}". No mezcles productos.`;
          }
        }
      }

      if (leakedExactItemMsg) {
        reasons.push(leakedExactItemMsg);
      } else if (otherExclusiveDomainTokens.size >= 2) {
        const matchedOtherDomainTokens = Array.from(otherExclusiveDomainTokens).filter((tok) =>
          new RegExp(`\\b${escapeRegExp(tok)}\\b`).test(foldedReply),
        );
        if (matchedOtherDomainTokens.length >= 2) {
          reasons.push(
            `Mencionaste beneficios, módulos o bonos propios de otro producto (${other.name}: ${matchedOtherDomainTokens.slice(0, 3).join(', ')}) que no pertenecen a "${product.name}". No mezcles productos.`,
          );
        }
      }
    }
  }

  // 0a-clarify. When multiple active products exist and the desired product is not yet confirmed
  if (needsProductClarification) {
    if (linkIncluded || /https?:\/\/[^\s]+/i.test(replyText)) {
      reasons.push(
        'Hay varios productos activos y aún no está confirmado cuál le interesa al cliente. NO envíes enlaces todavía; pregunta primero qué curso o producto le interesa.',
      );
    }
    const localInReply = matchAndMaskVerbatimLocalPrices(replyText, productPrices || []).matchedPrices;
    const usdInReply = extractMentionedPrices(replyText);
    if (localInReply.length > 0 || usdInReply.length > 0) {
      reasons.push(
        'Aún no está confirmado qué producto quiere el cliente. NO des precios ni promociones todavía; pregunta primero de forma amable cuál de los cursos le interesa.',
      );
    }
    if (!/\?/.test(replyText)) {
      reasons.push(
        'Debes terminar preguntando con calidez qué curso o producto le interesa para poder orientarle mejor.',
      );
    }
  }

  // 0b. Do not repeat the full list of bonuses later in the conversation
  if (bonusesAlreadyListed && !isPresentationTurn) {
    const giftCount = (replyText.match(/🎁/g) || []).length;
    if (giftCount >= 3) {
      reasons.push(
        'La lista completa de bonos ya fue enviada antes en esta conversación. No la repitas completa: resúmela en una sola frase breve.',
      );
    }
  }

  // 0c. Course format rule: Postres-specific "video"/"Zoom" rule applies only to Postres en Vaso
  if (isPostres) {
    const customerAskedFormat = customerAskedAboutClassFormat(latestCustomerMessages);
    if (!customerAskedFormat) {
      const unpromptedVideoHit = replyText.match(/\bvideos?\b/i);
      if (unpromptedVideoHit) {
        reasons.push(
          `No uses la palabra "${unpromptedVideoHit[0]}" por iniciativa propia en la presentación ni en la lista de lo que incluye. Descríbelo como "curso 100 % online" y di "más de 40 clases paso a paso".`,
        );
      }
    } else if (!isFollowup && !linkIncluded && !isPresentationTurn) {
      const mentionsRecorded = /\b(?:grabadas?|pregrabadas?|grabado)\b/i.test(replyText);
      const mentionsWeeklyZoomLive =
        /\bzoom\b/i.test(replyText) && /\ben\s+vivo\b/i.test(replyText);
      if (!mentionsRecorded || !mentionsWeeklyZoomLive) {
        reasons.push(
          'El cliente preguntó por el formato de las clases: responde con claridad y honestidad que son clases grabadas que puede ver a su ritmo, y además hay una clase en vivo semanal por Zoom.',
        );
      }
    }
  }

  // 0. Block artificial phrases that announce or describe images/files
  const mediaAnnouncementHit = hasSelectedMedia
    ? replyText.match(WITH_MEDIA_FORBIDDEN_PHRASES_RX)
    : replyText.match(ALWAYS_FORBIDDEN_MEDIA_ANNOUNCEMENT_RX);

  if (mediaAnnouncementHit) {
    reasons.push(
      `La respuesta usa una frase prohibida que anuncia o describe la imagen ("${mediaAnnouncementHit[0]}"). Explica el mensaje de forma natural como un vendedor humano; la imagen se enviará a continuación sin anunciarla.`,
    );
  }

  // 0d. Prevent repeating the 7-day guarantee message or "probarlo con tranquilidad" multiple times
  if (hasDuplicateGuaranteeMention(replyText)) {
    reasons.push(
      'No repitas la garantía de 7 días ni "probarlo con tranquilidad": menciona los *7 días de garantía* UNA sola vez antes de enviar la imagen oficial y no añadas otro texto sobre la garantía después.',
    );
  }

  // 0e. Anti-repetition based on persistent customer memory & history
  const hasPriorWelcome = Boolean(welcomeAlreadySent || customerMemory?.welcomeSent);
  if (
    hasPriorWelcome &&
    /(?:gracias\s+por\s+comunicarte|me\s+compartes\s+tu\s+nombre\s+y\s+(?:de\s+qu[eé]|desde\s+qu[eé])\s+ciudad|cu[aá]l\s+es\s+tu\s+nombre\s+y\s+(?:tu\s+)?ciudad|para\s+poder\s+atenderte\s+mejor[^.?]{0,40}nombre)/i.test(
      replyText,
    )
  ) {
    reasons.push(
      'El cliente ya recibió la bienvenida anteriormente o ya tiene historial previo: PROHIBIDO enviar nuevamente el mensaje de bienvenida o pedirle nombre y ciudad como si fuera un cliente nuevo.',
    );
  }

  if (
    customerMemory?.name &&
    !isFollowup &&
    !isPresentationTurn &&
    /(?:cu[aá]l\s+es\s+tu\s+nombre|c[oó]mo\s+te\s+llamas|me\s+(?:compartes|das|dices)\s+tu\s+nombre)\s*\??/i.test(
      replyText,
    )
  ) {
    reasons.push(
      `Ya conoces el nombre del cliente (${customerMemory.name}): no vuelvas a preguntarle cómo se llama.`,
    );
  }

  const knownCity = (customerCity || customerMemory?.city || '').trim();
  if (
    knownCity &&
    !isFollowup &&
    !isPresentationTurn &&
    /(?:de\s+qu[eé]|desde\s+qu[eé])\s+ciudad|cu[aá]l\s+es\s+tu\s+ciudad/i.test(replyText)
  ) {
    reasons.push(
      `Ya conoces la ciudad del cliente (${knownCity}): no vuelvas a preguntar desde qué ciudad escribe.`,
    );
  }

  const effectiveExp: PriorExperienceLevel =
    knownExperienceLevel && knownExperienceLevel !== 'desconocida'
      ? knownExperienceLevel
      : customerMemory?.priorExperience || 'desconocida';
  if (
    effectiveExp !== 'desconocida' &&
    !isFollowup &&
    !isPresentationTurn &&
    isAskingPriorExperienceQuestion(replyText)
  ) {
    reasons.push(
      'Ya conoces la experiencia previa del cliente: no vuelvas a preguntarle por su experiencia.',
    );
  }

  if (isConsultativeDiscoveryTurn && !isPresentationTurn && !isFollowup && !needsProductClarification) {
    const qCount = (replyText.match(/\?/g) || []).length;
    if (qCount > 1) {
      reasons.push(
        'En esta fase consultiva haz UNA sola pregunta natural por mensaje (no envíes varias preguntas juntas).',
      );
    } else if (qCount === 0) {
      reasons.push(
        'En esta fase consultiva cierra el mensaje con UNA sola pregunta amable para seguir conociendo al cliente.',
      );
    }
    if ((replyText.match(/✅/g) || []).length >= 2 || (replyText.match(/🎁/g) || []).length >= 2) {
      reasons.push(
        'Primero completa la fase de conocimiento/experiencia del cliente con una sola pregunta antes de enviar la presentación detallada con listas de contenido o bonos.',
      );
    }
  }

  if (
    customerMemory?.receivedGuaranteeExplanation &&
    !customerAskedAboutGuaranteeTrustOrRefund(latestCustomerMessages) &&
    !answeringPriceOffer &&
    !isPresentationTurn &&
    !isFollowup &&
    !linkIncluded &&
    /\b(?:7|siete)\s*d[ií]as\s+de\s+garant[ií]a\b|\bgarant[ií]a\s+de\s+(?:7|siete)\s*d[ií]as\b/i.test(
      replyText.replace(/\*/g, ''),
    )
  ) {
    reasons.push(
      'El cliente ya recibió antes la explicación de la garantía de 7 días y no preguntó por ella ahora: no la repitas innecesariamente.',
    );
  }

  if (
    isReturningGreeting &&
    customerMemory?.introInfoSent &&
    !isPresentationTurn &&
    !isFollowup &&
    ((replyText.match(/✅/g) || []).length >= 3 || (replyText.match(/🎁/g) || []).length >= 3)
  ) {
    reasons.push(
      'El cliente está regresando a una conversación existente donde ya recibió la presentación del curso: salúdalo con calidez y retoma desde el último punto sin repetir toda la presentación ni los bonos.',
    );
  }

  // 0f. Post-purchase safety rules:
  // Rule A: Never ask the customer for password or login/access credentials (any status)
  const credentialRequestHit = replyText.match(
    /\b(?:contraseñ(?:a|as)|password|clave\s+(?:de\s+acceso|secreta|de\s+(?:tu|su)\s+cuenta)|datos\s+de\s+acceso|credenciales(?:\s+de\s+acceso)?|usuario\s+y\s+(?:clave|contraseñ)|comp[aá]rt(?:eme|anos)\s+(?:tu|tus|su|sus)\s+(?:contraseñ|clave|datos\s+de\s+acceso|credenciales)|env[ií]a(?:me|nos)\s+(?:tu|tus)\s+(?:contraseñ|clave|datos\s+de\s+acceso|credenciales)|dame\s+(?:tu|tus)\s+(?:contraseñ|clave|datos\s+de\s+acceso))\b/i,
  );
  if (credentialRequestHit) {
    reasons.push(
      `PROHIBIDO solicitar contraseñas o datos de acceso al cliente ("${credentialRequestHit[0]}").`,
    );
  }

  // Rule B: Never claim the access email was already sent/received without delivery confirmation
  const emailAlreadySentHit = replyText.match(
    /\b(?:(?:el|tu)\s+correo\s+(?:de\s+acceso\s+)?ya\s+(?:fue|ha\s+sido)\s+enviado|ya\s+(?:te|se)\s+envi[oó]\s+(?:el|tu)\s+correo(?:\s+de\s+acceso)?|ya\s+te\s+lleg[oó]\s+(?:el|tu)\s+correo(?:\s+de\s+acceso)?|el\s+acceso\s+ya\s+fue\s+enviado\s+a\s+tu\s+correo)\b/i,
  );
  if (emailAlreadySentHit) {
    reasons.push(
      `No afirmes que el correo de acceso ya fue enviado ("${emailAlreadySentHit[0]}"). Indica que el acceso llegará al correo registrado en Hotmart y recomienda revisar bandeja de entrada y spam.`,
    );
  }

  // Rule C: Never require receipts/vouchers mandatorily
  const mandatoryReceiptHit = replyText.match(
    /\b(?:(?:es\s+)?obligatorio\s+(?:que\s+)?(?:env[ií]es|mandes|compartas)\s+(?:el\s+)?comprobante|env[ií]a(?:me|nos)\s+(?:tu|el)\s+comprobante|m[aá]nda(?:me|nos)\s+(?:tu|el)\s+comprobante|comp[aá]rt(?:eme|anos)\s+(?:tu|el)\s+comprobante|sin\s+(?:el\s+)?comprobante\s+no\s+podemos|necesitamos\s+(?:tu|el)\s+comprobante)\b/i,
  );
  if (mandatoryReceiptHit) {
    reasons.push(
      `No solicites comprobantes obligatoriamente ("${mandatoryReceiptHit[0]}").`,
    );
  }

  // Rule D: Never claim external Hotmart verification or compra_confirmada when state is customer-declared
  if (currentStatus !== 'compra_confirmada') {
    const falseConfirmHit = replyText.match(
      /\b(?:tu\s+compra\s+(?:ya\s+)?(?:qued[oó]|est[aá]|fue)\s+(?:confirmada|aprobada|verificada(?:\s+por\s+hotmart)?)|tu\s+pago\s+(?:ya\s+)?(?:qued[oó]|est[aá]|fue)\s+(?:confirmado|verificado|aprobado)|compra\s+(?:ya\s+)?(?:confirmada|aprobada|verificada\s+por\s+hotmart)|hotmart\s+(?:ya\s+)?(?:verific[oó]|confirm[oó]|aprob[oó])\s+(?:tu|el)\s+(?:pago|compra|inscripci[oó]n)|verificaci[oó]n\s+(?:exitosa|confirmada)\s+(?:en|con)\s+hotmart|pago\s+(?:ya\s+)?(?:confirmado|aprobado|verificado)|ya\s+(?:tienes|qued[oó])\s+(?:tu\s+)?acceso\s+(?:confirmado|activado|habilitado)|ya\s+est[aá]s\s+inscrit[oa]\s+oficialmente)\b/i,
    );
    if (falseConfirmHit) {
      reasons.push(
        `No puedes afirmar "${falseConfirmHit[0]}" porque el estado actual no es compra_confirmada (es compra declarada por el cliente, sin verificación externa de Hotmart). Felicita su inscripción e indica que el acceso llegará al correo registrado en Hotmart.`,
      );
    }
  }

  // Rule E: Avoid repeating the congratulations/access notification for the same purchase
  const alreadyNotifiedPurchase = hasAlreadySentAccessNotification({
    productId: product.id,
    customerMemory,
  });
  if (
    alreadyNotifiedPurchase &&
    /¡felicidades\s+por\s+tu\s+inscripci[oó]n/i.test(replyText)
  ) {
    reasons.push(
      'Ya se envió el mensaje de felicitación y acceso por esta compra. NO envíes varias veces el mismo mensaje de felicitación; responde brevemente ayudando con la consulta actual del cliente.',
    );
  }

  // 1. Validate URLs / CTA enrollment link and Hotmart disclosures
  const urlsInReply = extractUrls(replyText);
  const authorizedLink = (product.affiliateLink || '').trim();
  const cleanProvidedLinkUrl = (linkUrl || '').trim();
  const isSendingEnrollmentLink =
    Boolean(linkIncluded) || urlsInReply.length > 0 || cleanProvidedLinkUrl.length > 0;

  if (answeringEnrollmentOffer && !forbidAllUrls && authorizedLink && !linkAlreadySent) {
    if (!isSendingEnrollmentLink) {
      reasons.push(
        'El cliente ya aceptó inscribirse o recibir ayuda con su inscripción: debes enviar INMEDIATAMENTE el enlace oficial de Hotmart (linkIncluded = true) sin hacer preguntas innecesarias, sin volver a convencerlo y sin retrasar el envío.',
      );
    }
    if (
      /¿[^?]*(?:quieres\s+que\s+te\s+env[ií]e|te\s+env[ií]o|te\s+paso|te\s+mando)\s+(?:el\s+)?(?:enlace|link)|¿[^?]*(?:quieres|deseas|te\s+gustar[ií]a)\s+(?:inscribirte|comprar(?:lo)?|adquirir(?:lo)?|que\s+te\s+ayude\s+con\s+(?:tu|la)\s+inscripci[oó]n)/i.test(
        replyText,
      )
    ) {
      reasons.push(
        'El cliente ya aceptó inscribirse: PROHIBIDO volver a preguntar si quiere que le envíes el enlace o si quiere comprar/inscribirse.',
      );
    }
  }

  if (isSendingEnrollmentLink) {
    if (forbidAllUrls) {
      reasons.push(
        'Este mensaje automático NO debe incluir ningún enlace ni botón de inscripción.',
      );
    } else if (!authorizedLink) {
      reasons.push(
        'La respuesta intenta enviar el enlace de inscripción, pero la ficha del producto aún no tiene affiliate_link configurado.',
      );
    } else {
      const normalizedAuthorized = normalizeUrl(authorizedLink);
      for (const url of urlsInReply) {
        if (normalizeUrl(url) !== normalizedAuthorized) {
          reasons.push(
            `La respuesta contiene un enlace (${url}) que no coincide exactamente con affiliate_link de la ficha.`,
          );
        }
      }
      if (cleanProvidedLinkUrl && normalizeUrl(cleanProvidedLinkUrl) !== normalizedAuthorized) {
        reasons.push(
          `El campo linkUrl (${cleanProvidedLinkUrl}) no coincide exactamente con affiliate_link de la ficha.`,
        );
      }
      if (linkIncluded && !cleanProvidedLinkUrl && urlsInReply.length === 0) {
        reasons.push(
          'Cuando linkIncluded = true debes indicar en linkUrl exactamente el affiliate_link de la ficha.',
        );
      }

      if (linkAlreadySent && !customerExplicitlyAskedForLink(latestCustomerMessages)) {
        reasons.push(
          'El enlace de inscripción ya fue enviado antes en esta conversación y el cliente no lo pidió de nuevo.',
        );
      }

      if (linkIncluded) {
        const nonEmptyLines = replyText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (nonEmptyLines.length > 10 || replyText.trim().length > 850) {
          reasons.push(
            'El mensaje de cierre con el enlace de inscripción debe ser claro y directo (máximo 10 líneas).',
          );
        }
      }

      const mentionsEnrollment = /\b(?:inscripci[oó]n|inscribirte)\b/i.test(replyText);
      const mentionsPaymentMethods = /\b(?:m[eé]todos?|formas?|medios?)\s+de\s+pago\b/i.test(
        replyText,
      );
      const mentionsCountry = /pa[ií]s/i.test(replyText);

      if (!mentionsEnrollment || !mentionsPaymentMethods || !mentionsCountry) {
        reasons.push(
          'En el mensaje de cierre con el enlace debes mencionar la "inscripción" y aclarar que ahí podrá consultar los métodos de pago disponibles en su país.',
        );
      }

      const coldLinkLabel = replyText.match(/\b(?:enlace|link)\s+de\s+(?:pago|compra)\b/i);
      if (coldLinkLabel) {
        reasons.push(
          `En lugar de "${coldLinkLabel[0]}", llama "inscripción" al proceso o usa "enlace de inscripción".`,
        );
      }

      if (!customerAskedAboutPriceOrPayment(latestCustomerMessages)) {
        const coldWord = findColdTransactionalWord(replyText);
        if (coldWord) {
          reasons.push(
            `En mensajes de cierre prefiere un vocabulario cálido ("inscribirte", "inscripción", "empezar el curso", "reservar tu lugar") en lugar de "${coldWord}".`,
          );
        }
      }
    }
  }

  // 2. Validate prices / currency amounts (previous_price in USD, product_prices verbatim display_text, USD sheet price)
  const hasPreviousPrice =
    typeof product.previousPrice === 'number' &&
    Number.isFinite(product.previousPrice) &&
    product.previousPrice > 0;
  const hasActivePromotion = Boolean((product.activePromotions || '').trim());

  const customerCountryPrices = findProductPricesForCountry(customerCountry, productPrices);
  const { maskedText, matchedPrices: matchedLocalPrices } = matchAndMaskVerbatimLocalPrices(
    replyText,
    customerCountryPrices,
  );

  if (matchedLocalPrices.length > 0) {
    const foldedReply = foldAccents(replyText);
    for (const lp of matchedLocalPrices) {
      if ((lp.currency || '').trim().toUpperCase() === 'USD') {
        continue;
      }
      const fullLocal = formatLocalDisplayWithCurrencyName(lp);
      const foldedFull = foldAccents(fullLocal);
      const startsDigit = /^\d/.test(foldedFull);
      const endsWordOrDigit = /[\p{L}\d]$/u.test(foldedFull);
      const fullLocalRx = new RegExp(
        `${startsDigit ? '(?<!\\d)' : ''}${escapeRegExp(foldedFull)}${endsWordOrDigit ? '(?![\\p{L}\\d])' : ''}`,
        'iu',
      );
      if (!fullLocalRx.test(foldedReply)) {
        reasons.push(
          `Debes mostrar siempre el nombre completo de la moneda local junto al precio: "*${fullLocal}*${hasPreviousPrice && hasActivePromotion && product.price ? ` (equivale a ${product.price} dólares)` : ''}".`,
        );
      }
    }
  }

  const remainingPrices = extractMentionedPrices(maskedText);

  if (customerCountryPrices.length > 0 && (matchedLocalPrices.length > 0 || remainingPrices.length > 0)) {
    const roboticLocalPhrase = replyText.match(
      /\b(?:el\s+(?:precio|valor)\s+para\s+[a-záéíóúñ\s]{2,25}\s+es(?:\s+de)?|(?:el\s+)?(?:precio|valor)\s+que\s+ver[aá]s\s+al\s+abrir\s+el\s+enlace|al\s+(?:ingresar|entrar)\s+al\s+checkout)\b/i,
    );
    if (roboticLocalPhrase) {
      const exampleLocal = formatLocalDisplayWithCurrencyName(customerCountryPrices[0]);
      reasons.push(
        `Cuando el país está en product_prices no uses frases como "${roboticLocalPhrase[0]}". Habla directo, por ejemplo: "queda en *${exampleLocal}*".`,
      );
    }
  }

  const normalizedCustomerCountry = normalizeCountryValue(customerCountry);
  const isPeruCustomer = normalizedCustomerCountry === 'PE';
  const replyMentionsInstallments = /\b(?:cuotas?|plazos?|mensualidades?|financiaci[oó]n|financiamiento)\b/i.test(
    replyText,
  );

  if (remainingPrices.length > 0) {
    const authorizedUsdVariants = extractAuthorizedPriceVariants(product);

    for (const priceToken of remainingPrices) {
      const variants = normalizeNumericVariants(priceToken);
      const matchesUsdSheet = variants.some((v) => authorizedUsdVariants.has(v));
      const matchesConfirmedPeruInstallment =
        isPeruCustomer &&
        replyMentionsInstallments &&
        variants.some((v) => PERU_INSTALLMENT_AMOUNT_VARIANTS.has(v));

      if (!matchesUsdSheet && !matchesConfirmedPeruInstallment) {
        const isPeruInstallmentLeakedElsewhere =
          !isPeruCustomer && variants.some((v) => PERU_INSTALLMENT_AMOUNT_VARIANTS.has(v));
        const reformattedLocal = customerCountryPrices.find(
          (lp) =>
            lp.amount !== null &&
            normalizeNumericVariants(String(lp.amount)).some((v) => variants.includes(v)),
        );
        if (isPeruInstallmentLeakedElsewhere) {
          reasons.push(
            'Las opciones de cuotas de Perú (2 cuotas de S/ 35.00, 3 cuotas de S/ 23.33, 11 cuotas de S/ 6.36, 12 cuotas de S/ 5.83) son exclusivas del checkout de Perú y NO deben usarse para otros países ni cuando aún no confirmas el país.',
          );
        } else if (reformattedLocal) {
          reasons.push(
            `Debes citar el precio local usando EXACTAMENTE "${reformattedLocal.displayText}" tal cual aparece en product_prices, sin reformatear ni redondear.`,
          );
        } else {
          reasons.push(
            `La respuesta menciona una cifra (${priceToken}) no autorizada. Solo se acepta previous_price en dólares, el display_text exacto de product_prices del país del cliente${isPeruCustomer ? ', las cuotas confirmadas de Perú (2x S/ 35.00, 3x S/ 23.33, 11x S/ 6.36, 12x S/ 5.83)' : ''} y el precio en dólares de la ficha.`,
          );
        }
      }
    }

    // Ensure previous_price is ALWAYS expressed as "US$ <two_decimals> dólares" (e.g. "US$ 49.90 dólares") and never bare "US$ 49.90" or local currency
    if (hasPreviousPrice) {
      const prevTwoDecimals = product.previousPrice!.toFixed(2);
      const prevVariants = new Set(normalizeNumericVariants(String(product.previousPrice)));
      let prevFormatErrorAdded = false;
      const pushPrevFormatError = () => {
        if (prevFormatErrorAdded) return;
        prevFormatErrorAdded = true;
        reasons.push(
          `Cuando menciones el precio anterior, escribe siempre "US$ ${prevTwoDecimals} dólares" (ej. "Antes costaba US$ ${prevTwoDecimals} dólares"), nunca solamente "US$ ${prevTwoDecimals}" ni convertido a moneda local.`,
        );
      };

      const prevClauseMatches =
        maskedText.match(
          /(?:antes\s+(?:costaba|val[ií]a|estaba|era|ten[ií]a\s+un\s+precio(?:\s+de)?)|precio\s+(?:anterior|normal|regular|original))(?:[^.!?\n]|\.(?=\d))*/gi,
        ) || [];
      for (const clause of prevClauseMatches) {
        const clauseNums = extractMentionedPrices(clause);
        const citesPrevNum = clauseNums.some((t) =>
          normalizeNumericVariants(t).some((v) => prevVariants.has(v)),
        );
        if (citesPrevNum) {
          const hasLocalCurrencyMarker =
            /\b(?:pesos|soles|cop|mxn|pen|ars|clp|uyu|dop|brl|bob|pyg|gtq|hnl|nio|crc|ves|reales|bolivianos|guaran[ií]es|quetzales|lempiras|colones)\b/i.test(
              clause,
            );
          if (
            hasLocalCurrencyMarker ||
            !hasExactPreviousPriceUsdFormat(clause, prevTwoDecimals) ||
            hasBarePreviousPriceWithoutDollars(clause, prevTwoDecimals)
          ) {
            pushPrevFormatError();
          }
        }
      }

      if (hasBarePreviousPriceWithoutDollars(maskedText, prevTwoDecimals)) {
        pushPrevFormatError();
      } else if (product.previousPrice !== product.price) {
        const citesPrevInMasked = remainingPrices.some((token) =>
          normalizeNumericVariants(token).some((v) => prevVariants.has(v)),
        );
        if (citesPrevInMasked && !hasExactPreviousPriceUsdFormat(maskedText, prevTwoDecimals)) {
          pushPrevFormatError();
        }
      }
    }

    // If current USD sheet price was cited without local display_text, enforce local price when country IS in product_prices
    const currentUsdVariants =
      typeof product.price === 'number' && Number.isFinite(product.price) && product.price > 0
        ? new Set(normalizeNumericVariants(String(product.price)))
        : new Set<string>();
    const citedCurrentUsd = remainingPrices.some((token) =>
      normalizeNumericVariants(token).some((v) => currentUsdVariants.has(v)),
    );

    const isNonUsdConfiguredCountry = !isCountryUsdOrMissing(customerCountry, productPrices);
    if (
      citedCurrentUsd &&
      matchedLocalPrices.length === 0 &&
      customerCountryPrices.length > 0 &&
      isNonUsdConfiguredCountry
    ) {
      reasons.push(
        `El país del cliente tiene precio configurado en product_prices ("${customerCountryPrices[0].displayText}"). Cita ese display_text directo (y añade su equivalencia en dólares si hay promoción).`,
      );
    }
  }

  const usdOrMissingCountry = isCountryUsdOrMissing(customerCountry, productPrices);
  const mentionsPriceOrPromo =
    matchedLocalPrices.length > 0 ||
    remainingPrices.length > 0 ||
    /\bpromoci[oó]n\b/i.test(replyText) ||
    isPricePreQuestionMessage(replyText);

  if (mentionsPriceOrPromo && /\bhoy\b/i.test(replyText)) {
    reasons.push(
      'Usa "ahora" y no "hoy" al hablar del precio o la promoción (por ejemplo: "🔥 Ahora está en promoción..." o "la promoción que tenemos ahora").',
    );
  }

  if (usdOrMissingCountry && mentionsPriceOrPromo && /\bequivale\s+a\b/i.test(replyText)) {
    reasons.push(
      `Si el país no está en product_prices o su moneda es el dólar, NO añadas "equivale a": di directamente "por solo *${product.price ?? ''} dólares*".`,
    );
  }

  if (answeringPriceOffer) {
    if (isPricePreQuestionMessage(replyText)) {
      reasons.push(
        'El cliente ya respondió a tu invitación para ver los precios: NO repitas la pregunta previa. Envía el precio, la promoción, la garantía de 7 días y la invitación a inscribirse.',
      );
    }
    if (product.price !== null && product.price > 0 && matchedLocalPrices.length === 0 && remainingPrices.length === 0) {
      reasons.push(
        'Debes incluir el precio del curso y la promoción usando el formato configurado.',
      );
    }
    if (hasPreviousPrice && hasActivePromotion) {
      const expectedPrev = product.previousPrice!.toFixed(2);
      if (!hasExactPreviousPriceUsdFormat(replyText, expectedPrev)) {
        reasons.push(
          `Debes incluir el precio anterior en dólares exactamente así: "US$ ${expectedPrev} dólares".`,
        );
      }
      if (!/promoci[oó]n/i.test(replyText)) {
        reasons.push('Debes mencionar que está en promoción.');
      }
      if (!/\bahora\b/i.test(replyText)) {
        reasons.push('Usa "ahora" al presentar el precio promocional.');
      }
      if (!usdOrMissingCountry && product.price !== null && product.price > 0 && !/\bequivale\s+a\b/i.test(replyText)) {
        reasons.push(`Incluye la equivalencia en dólares: "(equivale a ${product.price} dólares)".`);
      }
    }
    if (product.guarantee.trim() && !/\b(?:garant[ií]a|7\s*d[ií]as)\b/i.test(replyText)) {
      reasons.push('Debes incluir los *7 días de garantía* en este bloque de precio.');
    }
    if (countEmojis(replyText) > 5) {
      reasons.push('Usa máximo 5 emojis en este bloque de precio y promoción.');
    }
    if ((replyText.match(/\?/g) || []).length !== 1) {
      reasons.push('Termina con UNA sola pregunta invitando a inscribirse (exactamente 1 signo "?").');
    }
  } else if (
    !isPresentationTurn &&
    !isFollowup &&
    !linkIncluded &&
    !customerAskedAboutInstallments(latestCustomerMessages) &&
    customerAskedAboutPriceOrPayment(latestCustomerMessages) &&
    (matchedLocalPrices.length > 0 || remainingPrices.length > 0) &&
    hasPreviousPrice &&
    hasActivePromotion
  ) {
    const expectedPrev = product.previousPrice!.toFixed(2);
    if (
      !hasExactPreviousPriceUsdFormat(replyText, expectedPrev) ||
      !/\bahora\b/i.test(replyText) ||
      !/promoci[oó]n/i.test(replyText)
    ) {
      reasons.push(
        `En pregunta suelta por el precio responde en 2 líneas: "🔥 Ahora está en promoción: *{precio} {nombre de la moneda local}*${usdOrMissingCountry ? '' : ` (equivale a ${product.price} dólares)`}. Antes costaba US$ ${expectedPrev} dólares 😍" y una pregunta corta.`,
      );
    }
    if (!usdOrMissingCountry && product.price !== null && product.price > 0 && !/\bequivale\s+a\b/i.test(replyText)) {
      reasons.push(`Incluye la equivalencia en dólares: "(equivale a ${product.price} dólares)".`);
    }
    if (
      !customerAskedAboutClassFormat(latestCustomerMessages) &&
      !customerAskedAboutGuaranteeTrustOrRefund(latestCustomerMessages)
    ) {
      const nonEmptyLines = replyText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (nonEmptyLines.length > 2) {
        reasons.push(
          'En una pregunta suelta por el precio, responde en 2 líneas: el precio/promoción con "ahora" y una pregunta corta.',
        );
      }
    }
  }

  // 2b. Validate installment (cuotas) rules per country
  if (SINGLE_PAYMENT_ONLY_RX.test(replyText)) {
    reasons.push(
      'Nunca digas que el curso solo se puede pagar en una exhibición o que no existen cuotas. El curso sí puede pagarse en cuotas según las opciones habilitadas por Hotmart en cada país.',
    );
  }

  const askedAboutInstallments = customerAskedAboutInstallments(latestCustomerMessages);
  if (askedAboutInstallments || replyMentionsInstallments) {
    const interestClaimHit = replyText.match(
      /\b(?:sin\s+intereses|con\s+(?:un\s+)?inter[eé]s(?:\s+del)?|tasa\s+de\s+inter[eé]s|\d+\s*%\s*(?:de\s+)?inter[eé]s|msi)\b/i,
    );
    if (interestClaimHit) {
      reasons.push(
        `No inventes ni asegures condiciones de intereses ("${interestClaimHit[0]}"), ya que las opciones y condiciones dependen de Hotmart y del país del cliente.`,
      );
    }

    if (
      !isPeruCustomer &&
      /\bS\/\s*(?:35(?:\.00)?|23\.33|6\.36|5\.83)\b/i.test(replyText)
    ) {
      reasons.push(
        'Las opciones de cuotas en soles (S/ 35.00, S/ 23.33, S/ 6.36, S/ 5.83) son EXCLUSIVAS de Perú y no deben extrapolarse a otros países.',
      );
    }

    const quotaCountMatches = Array.from(
      replyText.matchAll(
        /\b(\d+)\s*(?:cuotas?|mensualidades?|plazos|pagos\s+mensuales)(?:\s+(?:de|por)\s*(?:S\/\.?|US\s*\$|\$|€)?\s*(\d[\d.,]*))?/gi,
      ),
    );
    for (const match of quotaCountMatches) {
      const count = Number.parseInt(match[1], 10);
      const amountToken = match[2];
      if (!isPeruCustomer) {
        reasons.push(
          `No hay cuotas confirmadas para este país: NO indiques "${match[0]}". Explica que las opciones de cuotas dependen del país y dirige al cliente al enlace de inscripción para consultar las alternativas de Hotmart.`,
        );
        break;
      }
      const confirmedPeruOption = PERU_INSTALLMENT_PAIR_BY_COUNT.get(count);
      if (!confirmedPeruOption) {
        reasons.push(
          `En Perú solo están confirmadas estas opciones del checkout: 2 cuotas de S/ 35.00, 3 cuotas de S/ 23.33, 11 cuotas de S/ 6.36 y 12 cuotas de S/ 5.83. No inventes "${match[0]}".`,
        );
        break;
      }
      if (amountToken) {
        const normalizedAmountVariants = normalizeNumericVariants(amountToken);
        const matchesExactAmount = confirmedPeruOption.variants.some((v) =>
          normalizedAmountVariants.includes(v),
        );
        if (!matchesExactAmount) {
          reasons.push(
            `El importe de ${count} cuotas en Perú es S/ ${confirmedPeruOption.amountStr}, no "${amountToken}".`,
          );
          break;
        }
      }
    }

    if (askedAboutInstallments && !isPresentationTurn && !isFollowup && !linkIncluded && !forbidAllUrls) {
      if (!normalizedCustomerCountry) {
        const asksCountry =
          /(?:pa[ií]s|de\s+d[oó]nde|d[oó]nde\s+(?:eres|nos\s+escribes|te\s+encuentras|realizar[ií]as|compras))/i.test(
            replyText,
          ) && /\?/.test(replyText);
        if (!asksCountry) {
          reasons.push(
            'El cliente preguntó si puede pagar en cuotas y aún no conocemos su país: primero pregúntale amablemente desde qué país realiza la compra.',
          );
        }
      } else if (isPeruCustomer) {
        const citesConfirmedPeruInstallment =
          /(?:35\.00|23\.33|6\.36|5\.83)/.test(replyText) && replyMentionsInstallments;
        if (!citesConfirmedPeruInstallment) {
          reasons.push(
            'Para Perú ya tenemos las opciones confirmadas del checkout (2 cuotas de S/ 35.00, 3 cuotas de S/ 23.33, 11 cuotas de S/ 6.36 y 12 cuotas de S/ 5.83; total *S/ 70.00 soles*). Indícaselas al cliente.',
          );
        }
      } else {
        const mentionsCountryOrHotmart = /(?:pa[ií]s|ubicaci[oó]n|hotmart)/i.test(replyText);
        const directsToLink = /\b(?:enlace|link)\b/i.test(replyText);
        if (!mentionsCountryOrHotmart || !directsToLink) {
          reasons.push(
            linkAlreadySent
              ? 'Explica que las opciones de cuotas dependen de su país/Hotmart e indícale que puede revisar los métodos de pago disponibles en el enlace que ya recibió.'
              : 'Explica que las opciones de cuotas dependen de su país/Hotmart y dirige al cliente al enlace de inscripción para consultar las alternativas disponibles.',
          );
        }
      }
    }
  }

  // 2c. Country confirmation memory: never re-ask an already confirmed country, and ask naturally when missing on payment method questions
  if (normalizedCustomerCountry && !isFollowup && isAskingCustomerCountryQuestion(replyText)) {
    reasons.push(
      `El país del cliente (${formatCountryLabel(normalizedCustomerCountry)}) ya está confirmado en la conversación. No vuelvas a preguntar desde qué país escribe o realiza su compra; reutiliza ese país directamente.`,
    );
  }

  const askedAboutPaymentMethods =
    /\b(?:m[eé]todos?|formas?|medios?)\s+de\s+pago\b|\b(?:c[oó]mo\s+(?:se\s+)?paga|c[oó]mo\s+pagar|puedo\s+pagar)\b/i.test(
      latestCustomerMessages.join(' '),
    );
  if (
    !normalizedCustomerCountry &&
    askedAboutPaymentMethods &&
    !askedAboutInstallments &&
    !isPresentationTurn &&
    !isFollowup &&
    !linkIncluded &&
    !forbidAllUrls &&
    !isAskingCustomerCountryQuestion(replyText)
  ) {
    reasons.push(
      'El cliente preguntó por los métodos de pago y aún no conocemos su país: pregúntale de forma natural desde qué país realizaría su compra ("¡Claro! 😊 ¿Desde qué país realizarías tu compra? Así puedo orientarte mejor sobre las opciones de pago disponibles").',
    );
  }

  // 3. Block invented promotion/previous_price mentions and invented urgency, discounts, or earnings claims
  if (!hasPreviousPrice) {
    const inventedPrevHit = replyText.match(
      /\b(?:antes\s+(?:costaba|val[ií]a|estaba|era)|precio\s+(?:anterior|normal|regular|original|sin\s+descuento))\b/i,
    );
    if (inventedPrevHit) {
      reasons.push(
        `La ficha no tiene previous_price configurado: no menciones precio anterior ("${inventedPrevHit[0]}"). Da solo el precio actual.`,
      );
    }
  }

  if (!hasActivePromotion) {
    const withoutNegatedPromo = replyText.replace(
      /\b(?:no\s+(?:hay|tenemos|tiene|existe|aplica)|sin)\s+(?:ninguna?\s+)?(?:promoci[oó]n|descuento|oferta)s?\b/gi,
      '',
    );
    const inventedPromoHit = withoutNegatedPromo.match(
      /\b(?:en\s+promoci[oó]n|precio\s+promocional|promoci[oó]n\s+(?:vigente|especial|actual|de\s+hoy)|en\s+oferta|oferta\s+especial|con\s+descuento)\b/i,
    );
    if (inventedPromoHit) {
      reasons.push(
        `La ficha no tiene ninguna promoción vigente en active_promotions: no menciones promociones ("${inventedPromoHit[0]}"). Da solo el precio actual.`,
      );
    }
  }

  if (!hasConfiguredSpecialBonus(product)) {
    const plainReply = replyText.replace(/\*/g, '');
    const inventedSpecialBonus = /\bbono\s+especial\b/i.test(plainReply);
    const affirmativeBonusClaim =
      /(?:te\s+llevas|incluye|tienes|con\s+el|y\s+el|adem[aá]s\s+de(?:l)?)\s+(?:\*+)?bonos?\b/i.test(
        replyText,
      );
    if (inventedSpecialBonus || affirmativeBonusClaim) {
      reasons.push(
        'Este producto no tiene un bono especial o bonos configurados en su ficha: no inventes bonos ni afirmes que existe un "bono especial".',
      );
    }
  } else if (
    !isPresentationTurn &&
    !isFollowup &&
    isPricePreQuestionMessage(replyText) &&
    !replyText.includes(PRICE_INVITATION_WITH_BONUS)
  ) {
    reasons.push(
      `Cuando invites a conocer los precios usa exactamente la frase obligatoria conservando las negritas: "${PRICE_INVITATION_WITH_BONUS}".`,
    );
  }

  const hypeViolations = findUngroundedHypeClaims(replyText, product);
  if (hypeViolations.length > 0) {
    reasons.push(
      `La respuesta contiene afirmaciones prohibidas no respaldadas en active_promotions (${hypeViolations.join(', ')}).`,
    );
  }

  // 4. Follow-up specific rules: no guilt/pressure, natural human warmth, no presumption, exactly 1 question
  if (isFollowup) {
    if (followupAfterPricePreQuestion) {
      if (isPricePreQuestionMessage(replyText)) {
        reasons.push(
          'El cliente no respondió a tu invitación para revisar los precios: en followup_1 NO vuelvas a repetir esa invitación. Incluye directamente el precio y la promoción.',
        );
      }
      if (product.price !== null && product.price > 0 && matchedLocalPrices.length === 0 && remainingPrices.length === 0) {
        reasons.push(
          'Como el cliente no respondió a la pregunta del precio, followup_1 debe incluir directamente el precio actual del curso.',
        );
      }
      if (hasPreviousPrice && hasActivePromotion) {
        const expectedPrev = product.previousPrice!.toFixed(2);
        if (!hasExactPreviousPriceUsdFormat(replyText, expectedPrev) || !/promoci[oó]n/i.test(replyText)) {
          reasons.push(
            `Como el cliente no respondió a la pregunta del precio, followup_1 debe incluir la promoción y el precio anterior ("US$ ${expectedPrev} dólares") usando "ahora".`,
          );
        }
      }
    }

    if (
      /\b(no\s+me\s+respondiste|no\s+contestaste|me\s+dejaste\s+en\s+visto|por\s+qu[eé]\s+no\s+(?:respondes|compras|te\s+inscribes)|[uú]ltima\s+oportunidad|no\s+dejes\s+pasar|te\s+vas\s+a\s+quedar\s+fuera|ap[uú]rate|date\s+prisa|antes\s+de\s+que\s+sea\s+tarde)\b/i.test(
        replyText,
      )
    ) {
      reasons.push(
        'El seguimiento NO debe culpar al cliente, reclamar falta de respuesta ni usar presión o urgencia falsa.',
      );
    }

    const rigidOpeningHit = replyText.match(
      /\b(?:paso\s+a\s+saludarte(?:\s+nuevamente)?|me\s+comunico\s+(?:con\s+usted|contigo)?\s*(?:para|con\s+el\s+fin\s+de)|le\s+saludo\s+cordialmente|por\s+medio\s+de\s+la\s+presente|le\s+escribo\s+para\s+informarle)\b/i,
    );
    if (rigidOpeningHit) {
      reasons.push(
        `Evita fórmulas rígidas como "${rigidOpeningHit[0]}". Escribe como lo haría una persona cercana.`,
      );
    }

    const presumptionHit = replyText.match(
      /\b(?:cuando\s+(?:abriste|intentaste|entraste|probaste)|al\s+momento\s+de\s+(?:pagar|inscribirte|comprar)|vi\s+que\s+(?:abriste|intentaste|no\s+completaste)|ya\s+que\s+(?:abriste|intentaste)|tuviste\s+problemas\s+al\s+(?:pagar|inscribirte)|en\s+tu\s+intento\s+de)\b/i,
    );
    if (presumptionHit) {
      reasons.push(
        `No des por hecho que el cliente ya abrió el enlace o intentó inscribirse ("${presumptionHit[0]}"). Pregunta con calidez si pudo ver el enlace de inscripción y ofrece ayuda ante cualquier duda.`,
      );
    }

    const coldLinkLabel = replyText.match(/\b(?:enlace|link)\s+de\s+(?:pago|compra)\b/i);
    if (coldLinkLabel) {
      reasons.push(
        `En lugar de "${coldLinkLabel[0]}", llámalo siempre "enlace de inscripción".`,
      );
    }

    if (!customerAskedAboutPriceOrPayment(latestCustomerMessages)) {
      const coldWord = findColdTransactionalWord(replyText);
      if (coldWord) {
        reasons.push(
          `En seguimientos prefiere un vocabulario cálido ("inscribirte", "inscripción", "empezar el curso", "reservar tu lugar") en lugar de "${coldWord}".`,
        );
      }
    }

    const questionMarks = (replyText.match(/\?/g) || []).length;
    if (questionMarks > 1) {
      reasons.push('El seguimiento debe terminar con UNA sola pregunta breve (máximo 1 signo "?").');
    } else if (questionMarks === 0) {
      reasons.push('El seguimiento debe incluir una pregunta breve y amable para invitar a conversar.');
    }
  }

  // 5. Multimodal inbound customer image rules (Rule #5 blurry, Rule #6 no hallucination, Rule #7 receipt)
  if (hasInboundImages && imageIsPaymentReceipt && currentStatus !== 'compra_confirmada') {
    const falselyConfirmsFromImage =
      /\b(?:compra\s+(?:confirmada|aprobada|verificada)|tu\s+pago\s+(?:ya\s+)?(?:fue|est[aá]|qued[oó])\s+(?:confirmado|aprobado|verificado)|verificamos\s+tu\s+pago\s+con\s+(?:el\s+comprobante|la\s+imagen)|ya\s+tienes\s+(?:tu\s+)?acceso\s+activo)\b/i.test(
        replyText,
      );
    const negatedConfirmation =
      /\b(?:no\s+(?:podemos|puedo)\s+confirmar|no\s+confirma|a[uú]n\s+no\s+est[aá]\s+(?:confirmada|aprobada|verificada)|requiere\s+verificaci[oó]n)\b/i.test(
        replyText,
      );
    if (falselyConfirmsFromImage && !negatedConfirmation) {
      reasons.push(
        'PROHIBIDO confirmar la compra o dar el pago por aprobado basándote únicamente en la imagen de un comprobante. Aclara que la confirmación real requiere verificación de Hotmart.',
      );
    }

    const mentionsVerificationFlow =
      /\b(?:hotmart|verificaci[oó]n|verificar|validar|revisar|revisi[oó]n|confirmar(?:se)?\s+(?:en|con|por)\s+hotmart|equipo)\b/i.test(
        replyText,
      );
    if (!mentionsVerificationFlow) {
      reasons.push(
        'Al recibir un comprobante de pago, debes indicar amablemente que la confirmación requiere verificación real de Hotmart (o revisión del equipo), sin dar la compra por confirmada solo por la imagen.',
      );
    }

    const asksSensitiveCredentials =
      /\b(?:contrase[nñ]a|clave\s+(?:de\s+)?acceso|cvv|c[oó]digo\s+de\s+seguridad|n[uú]mero\s+completo\s+de\s+tarjeta)\b/i.test(
        replyText,
      );
    if (asksSensitiveCredentials) {
      reasons.push(
        'Nunca solicites contraseñas, claves de acceso ni datos sensibles de tarjetas al cliente.',
      );
    }
  }

  if (hasInboundImages && imageIsUnclear) {
    const asksAnotherClearPhoto =
      /\b(?:otra\s+(?:foto|fotograf[ií]a|imagen|captura)|m[aá]s\s+(?:clara|n[ií]tida|legible)|no\s+(?:se\s+)?(?:ve|distingue|lee|alcanza\s+a\s+(?:ver|leer))|borrosa|poco\s+(?:clara|n[ií]tida)|volver\s+a\s+enviar|reenviar)\b/i.test(
        replyText,
      );
    if (!asksAnotherClearPhoto) {
      reasons.push(
        'La imagen recibida no es clara o es poco legible: no inventes detalles y solicita amablemente otra fotografía o captura más clara para poder ayudarle.',
      );
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
  };
}

export function validatePostPurchaseAccessNotification(params: {
  messageText: string;
  product?: Pick<ProductSheet, 'name'> | null;
  customerConfirmedPurchase: boolean;
  emailDeliveryConfirmed?: boolean;
}): { valid: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const text = (params.messageText || '').trim();

  if (!params.customerConfirmedPurchase) {
    reasons.push('No se puede emitir notificación de acceso sin confirmación explícita del cliente.');
  }
  if (!text) {
    reasons.push('El mensaje de notificación de acceso está vacío.');
    return { valid: false, reasons };
  }

  if (
    /\b(?:contraseñ(?:a|as)|password|clave\s+(?:de\s+acceso|secreta)|datos\s+de\s+acceso|credenciales|usuario\s+y\s+(?:clave|contraseñ))\b/i.test(
      text,
    )
  ) {
    reasons.push('La notificación de acceso no debe pedir contraseñas ni datos de acceso.');
  }

  if (
    !params.emailDeliveryConfirmed &&
    /\b(?:(?:el|tu)\s+correo\s+(?:de\s+acceso\s+)?ya\s+(?:fue|ha\s+sido)\s+enviado|ya\s+(?:te|se)\s+envi[oó]\s+(?:el|tu)\s+correo|ya\s+te\s+lleg[oó]\s+(?:el|tu)\s+correo)\b/i.test(
      text,
    )
  ) {
    reasons.push('La notificación no debe asegurar que el correo ya fue enviado.');
  }

  if (!/correo/i.test(text) || !/hotmart/i.test(text) || !/spam|no deseado/i.test(text)) {
    reasons.push(
      'La notificación debe indicar que el acceso llegará al correo registrado en Hotmart y recomendar revisar bandeja de entrada y spam.',
    );
  }

  if (params.product && !isPostresEnVasoProduct(params.product) && /\bpostres\s+en\s+vaso\b/i.test(text)) {
    reasons.push(
      `El curso seleccionado (${params.product.name}) no es Postres en Vaso; la notificación no debe mencionar postres en vaso.`,
    );
  }

  return {
    valid: reasons.length === 0,
    reasons,
  };
}


export interface SelectedValidatedMediaItem {
  media: ProductMediaRecord;
  cleanCaption: string;
}

export interface MediaValidationOutcome {
  valid: boolean;
  reasons: string[];
  selectedItems: SelectedValidatedMediaItem[];
}

export function hasPricePromoAndSevenDayGuarantee(text: string): boolean {
  const plain = (text || '').replace(/\*/g, '');
  if (!plain.trim()) return false;
  const mentionsGuarantee = /\b(?:7\s*d[ií]as\s+de\s+garant[ií]a|garant[ií]a\s+de\s+7\s*d[ií]as)\b/i.test(
    plain,
  );
  if (!mentionsGuarantee) return false;
  const mentionsPriceOrPromo =
    /(?:US\s*\$|\$|S\/\.?|\d[\d.,]*\s*(?:d[oó]lares|soles|pesos|mxn|cop|pen|ars|clp|eur|euros|usd)|\bpromoci[oó]n\b|\bprecio\s+(?:promocional|anterior)\b|\bantes\s+(?:costaba|ten[ií]a\s+un\s+precio)\b|\bqueda\s+en\b)/i.test(
      plain,
    );
  return mentionsPriceOrPromo;
}

const GUARANTEE_MENTION_SEGMENT_RX =
  /\b(?:(?:7|siete)\s*d[ií]as(?:\s+de\s+garant[ií]a)?|garant[ií]a(?:\s+incondicional)?(?:\s+de\s+(?:7|siete)\s*d[ií]as)?|probar(?:lo)?\s+con\s+(?:total\s+)?tranquilidad)\b/i;

export function hasDuplicateGuaranteeMention(text: string): boolean {
  const plain = (text || '')
    .replace(/\*/g, '')
    .replace(/https?:\/\/[^\s]+/gi, '')
    .trim();
  if (!plain) return false;

  const segments = plain
    .split(/\r?\n+|(?<=[.!?\u2026])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  let matchingSegments = 0;
  for (const seg of segments) {
    if (GUARANTEE_MENTION_SEGMENT_RX.test(seg)) {
      matchingSegments += 1;
    }
    const guaranteeWordCount = (seg.match(/\bgarant[ií]a\b/gi) || []).length;
    const sevenDaysCount = (seg.match(/\b(?:7|siete)\s*d[ií]as\b/gi) || []).length;
    const tranquilityCount = (seg.match(/\bprobar(?:lo)?\s+con\s+(?:total\s+)?tranquilidad\b/gi) || []).length;
    if (guaranteeWordCount >= 2 || sevenDaysCount >= 2 || tranquilityCount >= 2) {
      return true;
    }
  }

  return matchingSegments >= 2;
}

export function customerAskedAboutGuaranteeTrustOrRefund(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ');
  return /(?:confiable|confianza|segur[oa]|f[ií]able|verdad|real|estafa|enga[ñn]o|fraude|garant[ií]a|garantiz|reembolso|devoluci[oó]n|devuelven|dinero\s+de\s+vuelta|no\s+me\s+gusta|no\s+es\s+lo\s+que|si\s+no\s+(?:sirve|funciona|gusta|convence)|qu[eé]\s+pasa\s+si)/i.test(
    joined,
  );
}

export function customerWantsToSeeDesserts(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ');
  return /(?:c[oó]mo\s+(?:quedan|se\s+ven|lucen|salen)|ver\s+(?:los?\s+|las?\s+|unos?\s+|unas?\s+|c[oó]mo|ejemplos|fotos|im[aá]genes|resultados|postres|recetas|trabajos)|fotos?|im[aá]genes?|mu[eé]strame|ens[eé][ñn]ame|puedes?\s+(?:mostrar|ense[ñn]ar)|apariencia|ejemplos?\s+de\s+(?:los\s+)?postres|qu[eé]\s+tal\s+(?:quedan|se\s+ven)|para\s+verlos)/i.test(
    joined,
  );
}

export function customerAskedForCourseCover(latestMessages: string[]): boolean {
  const joined = latestMessages.join(' ');
  return /(?:(?:ver|env[ií]a(?:me)?|manda(?:me)?|mu[eé]stra(?:me)?|pasa(?:me)?|otra\s+vez|de\s+nuevo|nuevamente)[^.!?\n]{0,40}\bportada\b|\bportada\b[^.!?\n]{0,40}(?:otra\s+vez|de\s+nuevo|nuevamente|curso|imagen))/i.test(
    joined,
  );
}

export function validateMediaSelection(params: {
  selectedMediaIds?: Array<string | null | undefined> | null;
  selectedMediaId?: string | null;
  eligibleMedia: ProductMediaRecord[];
  productId?: string | null;
  maxMediaForTurn?: number;
  latestCustomerMessages?: string[];
  replyText?: string;
  isCoursePresentation?: boolean;
  customerMemory?: CustomerMemoryRecord | null;
}): MediaValidationOutcome {
  const rawList = Array.isArray(params.selectedMediaIds)
    ? params.selectedMediaIds
    : params.selectedMediaId
      ? [params.selectedMediaId]
      : [];

  const ids = rawList
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter((id) => id.length > 0);

  const cleanTargetProductId = (params.productId || '').trim();
  const belongsToActiveProduct = (m: ProductMediaRecord): boolean =>
    !cleanTargetProductId || !m.productId || m.productId === cleanTargetProductId;
  const isValidEligibleRecord = (m: ProductMediaRecord): boolean =>
    m.isActive && Boolean((m.imageUrl || '').trim()) && belongsToActiveProduct(m);

  const maxTurn = Math.max(0, Math.min(3, params.maxMediaForTurn ?? 3));
  const reasons: string[] = [];

  if (ids.length > maxTurn) {
    if (maxTurn === 0) {
      reasons.push(
        'Ya se alcanzó el límite máximo de 3 imágenes en la conversación o no hay cupo de imágenes para este turno. Debes dejar selectedMediaIds vacío [].',
      );
    } else {
      reasons.push(
        `Solo puedes enviar máximo ${maxTurn} imagen(es) en este turno (límite: 3 por turno y 3 por conversación). Reduce selectedMediaIds.`,
      );
    }
  }

  if (new Set(ids).size !== ids.length) {
    reasons.push(
      'No puedes repetir el mismo ID de imagen dentro de selectedMediaIds en el mismo turno.',
    );
  }

  const matchedItems: ProductMediaRecord[] = [];
  for (const rawId of ids) {
    const rawMatch = params.eligibleMedia.find((m) => m.id === rawId);
    if (rawMatch && !belongsToActiveProduct(rawMatch)) {
      reasons.push(
        `La imagen "${rawId}" pertenece a otro producto y no al producto activo que se está presentando.`,
      );
    } else if (!rawMatch || !rawMatch.isActive || !(rawMatch.imageUrl || '').trim()) {
      reasons.push(
        `La imagen "${rawId}" no existe entre las imágenes activas no enviadas antes a este cliente. Nunca repitas una imagen ya enviada ni inventes IDs.`,
      );
    } else {
      matchedItems.push(rawMatch);
    }
  }

  const latestMessages = params.latestCustomerMessages || [];
  const customerAskedGuarantee = customerAskedAboutGuaranteeTrustOrRefund(latestMessages);
  const allowGuaranteeImage =
    customerAskedGuarantee ||
    hasPricePromoAndSevenDayGuarantee(params.replyText || '');

  for (const item of matchedItems) {
    if (item.purpose === 'garantia') {
      if (!allowGuaranteeImage) {
        reasons.push(
          'La imagen de garantía SOLO puede enviarse al presentar los 7 días de garantía dentro del mensaje de precio/promoción, o cuando el cliente pregunte por la garantía, si es confiable o pida reembolso.',
        );
      } else if (params.customerMemory?.receivedGuaranteeImage && !customerAskedGuarantee) {
        reasons.push(
          'La imagen oficial de garantía ya fue enviada antes a este cliente y no preguntó por ella nuevamente: no la reenvíes.',
        );
      }
    }
    if (item.purpose === 'postres' && !customerWantsToSeeDesserts(latestMessages)) {
      reasons.push(
        'La imagen de postres SOLO puede enviarse cuando el cliente quiera ver cómo quedan los postres.',
      );
    }
  }

  const portadaIdx = matchedItems.findIndex((m) => m.purpose === 'portada');
  const bonosIdx = matchedItems.findIndex((m) => m.purpose === 'bonos');
  if (portadaIdx !== -1 && bonosIdx !== -1 && portadaIdx > bonosIdx) {
    reasons.push(
      'Cuando envíes portada y bonos en el mismo turno, debes poner primero el ID de "portada" y después el ID de "bonos" en selectedMediaIds.',
    );
  }

  if (params.isCoursePresentation && maxTurn >= 1) {
    const eligiblePortada = params.eligibleMedia.find(
      (m) => isValidEligibleRecord(m) && m.purpose === 'portada',
    );
    const eligibleBonos = params.eligibleMedia.find(
      (m) => isValidEligibleRecord(m) && m.purpose === 'bonos',
    );
    const mentionsBonuses = /\bbonos?\b|🎁/i.test(params.replyText || '');

    if (eligiblePortada && matchedItems[0]?.id !== eligiblePortada.id) {
      reasons.push(
        `En el mensaje de presentación del curso debes enviar la imagen "portada" (id: "${eligiblePortada.id}") como primera imagen en selectedMediaIds.`,
      );
    }

    if (mentionsBonuses && eligibleBonos) {
      const hasBonosSelected = matchedItems.some((m) => m.purpose === 'bonos');
      if (eligiblePortada && maxTurn >= 2) {
        if (!hasBonosSelected || portadaIdx === -1 || bonosIdx === -1 || portadaIdx > bonosIdx) {
          reasons.push(
            `En la presentación del curso, como tu texto menciona los bonos, debes seleccionar primero la portada ("${eligiblePortada.id}") y a continuación la imagen de bonos ("${eligibleBonos.id}") en selectedMediaIds: ["${eligiblePortada.id}", "${eligibleBonos.id}"].`,
          );
        }
      } else if (!eligiblePortada && !hasBonosSelected) {
        reasons.push(
          `En la presentación del curso, como tu texto menciona los bonos, debes incluir la imagen de bonos ("${eligibleBonos.id}") en selectedMediaIds.`,
        );
      }
    }
  }

  if (reasons.length > 0) {
    return {
      valid: false,
      reasons,
      selectedItems: [],
    };
  }

  return {
    valid: true,
    reasons: [],
    selectedItems: matchedItems.map((media) => ({
      media,
      // La imagen de garantía siempre se envía SIN caption/pie de foto para no repetir el texto de los 7 días
      cleanCaption:
        media.purpose === 'garantia' ? '' : (media.caption || '').trim().slice(0, 1024),
    })),
  };
}

export function validateThreePartPresentation(params: {
  message1: string;
  message2: string;
  message3: string;
  product: ProductSheet;
  otherProducts?: ProductSheet[];
  latestCustomerMessages: string[];
  customerCountry?: string;
  productPrices?: ProductPriceRecord[];
  hasPortadaMedia?: boolean;
  hasBonosMedia?: boolean;
  priceFlow?: ResolvedPriceFlow;
  customerAskedPrice?: boolean;
}): ValidationOutcome {
  const m1 = (params.message1 || '').trim();
  const m2 = (params.message2 || '').trim();
  const m3 = (params.message3 || '').trim();
  const reasons: string[] = [];
  const isPostres = isPostresEnVasoProduct(params.product);

  const deferPriceInPresentation =
    params.priceFlow === 'ask_first' && !params.customerAskedPrice;

  const expectedPriceInvitation = buildPriceInvitationQuestion(params.product);

  if (!m1 || !m2 || !m3) {
    reasons.push(
      deferPriceInPresentation
        ? `La presentación del curso debe dividirse exactamente en 3 mensajes seguidos no vacíos (Mensaje 1: saludo + qué es + lista ✅; Mensaje 2: bonos 🎁 uno por línea; Mensaje 3: la pregunta "${expectedPriceInvitation}").`
        : 'La presentación del curso debe dividirse exactamente en 3 mensajes seguidos no vacíos (Mensaje 1: saludo + qué es + lista ✅; Mensaje 2: bonos 🎁 uno por línea; Mensaje 3: promoción + precio + garantía + 1 pregunta final).',
    );
    return { valid: false, reasons };
  }

  const v1 = validateSalesReply({
    replyText: m1,
    product: params.product,
    otherProducts: params.otherProducts,
    linkAlreadySent: false,
    latestCustomerMessages: params.latestCustomerMessages,
    forbidAllUrls: true,
    hasSelectedMedia: params.hasPortadaMedia,
    customerCountry: params.customerCountry,
    productPrices: params.productPrices,
    isPresentationTurn: true,
  });
  const v2 = validateSalesReply({
    replyText: m2,
    product: params.product,
    otherProducts: params.otherProducts,
    linkAlreadySent: false,
    latestCustomerMessages: params.latestCustomerMessages,
    forbidAllUrls: true,
    hasSelectedMedia: params.hasBonosMedia,
    customerCountry: params.customerCountry,
    productPrices: params.productPrices,
    isPresentationTurn: true,
  });
  const v3 = validateSalesReply({
    replyText: m3,
    product: params.product,
    otherProducts: params.otherProducts,
    linkAlreadySent: false,
    latestCustomerMessages: params.latestCustomerMessages,
    forbidAllUrls: true,
    hasSelectedMedia: false,
    customerCountry: params.customerCountry,
    productPrices: params.productPrices,
    isPresentationTurn: true,
  });

  reasons.push(...v1.reasons, ...v2.reasons, ...v3.reasons);

  const m1Plain = m1.replace(/\*/g, '');
  if (isPostres) {
    // Mensaje 1: *curso de postres en vaso*, curso 100 % online, más de 40 clases paso a paso + lista ✅, sin bonos ni precio
    if (!/\*curso\s+de\s+postres\s+en\s+vaso\*/i.test(m1)) {
      reasons.push(
        'En el Mensaje 1 debes llamar al producto exactamente *curso de postres en vaso* (con un solo asterisco en negrita la primera vez).',
      );
    }
    if (!/curso\s+100\s*%\s*online/i.test(m1Plain)) {
      reasons.push(
        'En el Mensaje 1 debes describir el curso como "curso 100 % online" (ej. "el *curso de postres en vaso* es un *curso 100 % online*...").',
      );
    }
    if (!/m[aá]s\s+de\s+40\s+clases\s+paso\s+a\s+paso/i.test(m1Plain)) {
      reasons.push(
        'En el Mensaje 1 debes incluir "más de 40 clases paso a paso" en lugar de usar las palabras "video" o "videos".',
      );
    }
  } else {
    const foldedM1 = foldProductText(m1Plain);
    const distinctive = extractDistinctiveProductTokens(params.product);
    const matchesProductName =
      foldedM1.includes(foldProductText(params.product.name)) ||
      distinctive.some((token) => foldedM1.includes(token));
    if (!matchesProductName && params.product.name.trim()) {
      reasons.push(
        `En el Mensaje 1 debes presentar claramente el producto "${params.product.name}" usando su nombre real y datos de su ficha.`,
      );
    }
  }

  if ((m1.match(/✅/g) || []).length < 2) {
    reasons.push('El Mensaje 1 debe incluir la lista con ✅ de lo que incluye el producto.');
  }
  if (/🎁/.test(m1)) {
    reasons.push('Los bonos (🎁) van en el Mensaje 2, NO en el Mensaje 1.');
  }

  // Mensaje 2: bonos reales uno por línea con 🎁
  const realBonuses = (params.product.bonuses || []).map((b) => b.trim()).filter(Boolean);
  if (realBonuses.length > 0) {
    const giftMatches = (m2.match(/🎁/g) || []).length;
    if (giftMatches < Math.min(2, realBonuses.length)) {
      reasons.push(
        `El Mensaje 2 debe listar los ${realBonuses.length} bonos de la ficha, uno por línea con 🎁 y una explicación breve de cada uno.`,
      );
    }
  }
  if (extractMentionedPrices(m2).length > 0) {
    reasons.push('El precio y la promoción NO van en el Mensaje 2.');
  }

  const hasPromoInSheet =
    Boolean(params.product.previousPrice && params.product.previousPrice > 0) &&
    Boolean(params.product.activePromotions.trim());
  const customerCountryPrices = findProductPricesForCountry(
    params.customerCountry,
    params.productPrices,
  );
  const usdOrMissing = isCountryUsdOrMissing(params.customerCountry, params.productPrices);

  if (deferPriceInPresentation) {
    const { matchedPrices } = matchAndMaskVerbatimLocalPrices(m3, customerCountryPrices);
    if (matchedPrices.length > 0 || extractMentionedPrices(m3).length > 0) {
      reasons.push(
        `En modo ask_first (cuando el cliente aún no preguntó precio), el Mensaje 3 NO debe incluir cifras de precio ni promoción; solo envía la pregunta: "${expectedPriceInvitation}".`,
      );
    }
    const normalizedM3 = m3.replace(/\*\*([^*]+)\*\*/g, '*$1*').trim();
    if (!isPricePreQuestionMessage(m3) || m3.length > 160 || normalizedM3 !== expectedPriceInvitation) {
      reasons.push(
        `En modo ask_first, el Mensaje 3 debe ser exactamente: "${expectedPriceInvitation}".`,
      );
    }
    if (countEmojis(m3) > 5) {
      reasons.push('El Mensaje 3 puede tener máximo 5 emojis.');
    }
  } else {
    // Mensaje 3 (direct o cliente ya preguntó precio): formato con bloques, <= 5 emojis, garantía 7 días, precio/promoción, 1 pregunta final
    if (countEmojis(m3) > 5) {
      reasons.push('El Mensaje 3 debe tener máximo 5 emojis (🎉, 🔥, 😍, ✅ y ❤️).');
    }

    if (params.product.guarantee.trim() && !/\b(?:garant[ií]a|respaldo|7\s*d[ií]as)\b/i.test(m3)) {
      reasons.push('El Mensaje 3 debe incluir "*7 días de garantía*" de la ficha.');
    }

    if (params.product.price !== null && params.product.price > 0) {
      const { matchedPrices } = matchAndMaskVerbatimLocalPrices(m3, customerCountryPrices);
      const usdPricesInM3 = extractMentionedPrices(m3);
      if (matchedPrices.length === 0 && usdPricesInM3.length === 0) {
        reasons.push('El Mensaje 3 debe incluir el precio (y la promoción si aplica).');
      }
      if (!usdOrMissing && hasPromoInSheet && !/\bequivale\s+a\b/i.test(m3)) {
        reasons.push(
          `Incluye la equivalencia en dólares en el Mensaje 3: "(equivale a ${params.product.price} dólares)".`,
        );
      }
      if (hasPromoInSheet) {
        const expectedPrev = params.product.previousPrice!.toFixed(2);
        if (!hasExactPreviousPriceUsdFormat(m3, expectedPrev)) {
          reasons.push(
            `El Mensaje 3 debe mencionar el precio anterior en dólares exactamente así: "US$ ${expectedPrev} dólares".`,
          );
        }
        if (!/promoci[oó]n/i.test(m3)) {
          reasons.push('El Mensaje 3 debe indicar que está en promoción.');
        }
        if (!/\bahora\b/i.test(m3)) {
          reasons.push('El Mensaje 3 debe usar "ahora" y no "hoy".');
        }
        const m3Blocks = m3
          .split(/\r?\n\s*\r?\n/)
          .map((b) => b.trim())
          .filter(Boolean);
        if (m3Blocks.length < 4) {
          reasons.push(
            'El Mensaje 3 debe separar cada bloque con una línea en blanco (título de promoción, precio actual, precio anterior, garantía de 7 días, y frase de cierre con pregunta).',
          );
        }
      }
    }
  }

  const qCountM3 = (m3.match(/\?/g) || []).length;
  if (qCountM3 !== 1) {
    reasons.push('El Mensaje 3 debe terminar con UNA sola pregunta final (exactamente 1 signo "?").');
  }

  return {
    valid: reasons.length === 0,
    reasons: Array.from(new Set(reasons)),
  };
}
