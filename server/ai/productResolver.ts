import type { CustomerMemoryRecord, ProductSheet } from '../../shared/types.ts';

const GENERIC_SPANISH_STOPWORDS = new Set([
  'para',
  'desde',
  'casa',
  'curso',
  'cursos',
  'taller',
  'talleres',
  'programa',
  'programas',
  'digital',
  'online',
  'virtual',
  'emprende',
  'aprende',
  'aprendiendo',
  'sobre',
  'quiero',
  'quisiera',
  'hola',
  'buenos',
  'buenas',
  'dias',
  'tardes',
  'noches',
  'info',
  'informacion',
  'detalles',
  'precio',
  'cuesta',
  'vale',
  'valor',
  'costo',
  'cuanto',
  'como',
  'donde',
  'tiene',
  'tienen',
  'venden',
  'ofrecen',
  'clase',
  'clases',
  'manual',
  'guia',
  'ebook',
  'bono',
  'bonos',
  'paso',
  'cero',
  'gratis',
  'pagar',
  'pago',
  'cuotas',
  'hotmart',
  'enlace',
  'link',
  'este',
  'esta',
  'esto',
  'estos',
  'estas',
  'otro',
  'otra',
  'cual',
  'cuales',
  'todo',
  'toda',
  'todos',
  'todas',
  'hacer',
  'negocio',
]);

export function foldProductText(value: string): string {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isPostresEnVasoProduct(product?: Pick<ProductSheet, 'name'> | null): boolean {
  const folded = foldProductText(product?.name || '');
  return /\bpostres\s+en\s+vaso\b/.test(folded) || /\bpostre\s+en\s+vaso\b/.test(folded);
}

export function extractDistinctiveProductTokens(product: Pick<ProductSheet, 'name'>): string[] {
  const folded = foldProductText(product.name);
  const rawTokens = folded
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  return rawTokens.filter((token) => token.length >= 4 && !GENERIC_SPANISH_STOPWORDS.has(token));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholePhrase(haystack: string, phrase: string): boolean {
  if (!phrase) return false;
  const regex = new RegExp(`\\b${escapeRegExp(phrase)}\\b`, 'i');
  return regex.test(haystack);
}

export function getProductDisplayLabel(product: Pick<ProductSheet, 'name'>): string {
  if (isPostresEnVasoProduct(product)) {
    return 'curso de postres en vaso';
  }
  return product.name.trim() || 'curso';
}

export function findProductMatchesInText(text: string, products: ProductSheet[]): ProductSheet[] {
  const foldedText = foldProductText(text);
  if (!foldedText || products.length === 0) return [];

  const exactMatches: ProductSheet[] = [];
  const tokenScores: Array<{ product: ProductSheet; score: number }> = [];

  for (const product of products) {
    const foldedName = foldProductText(product.name);
    if (!foldedName) continue;

    if (foldedName.length >= 4 && containsWholePhrase(foldedText, foldedName)) {
      exactMatches.push(product);
      continue;
    }

    if (isPostresEnVasoProduct(product)) {
      if (
        /\bpostres\s+en\s+vaso\b/.test(foldedText) ||
        /\bpostres?\b/.test(foldedText) ||
        /\breposteria\b/.test(foldedText) ||
        /\bpasteleria\b/.test(foldedText)
      ) {
        exactMatches.push(product);
        continue;
      }
    }

    const distinctive = extractDistinctiveProductTokens(product);
    if (distinctive.length === 0) continue;

    let hits = 0;
    for (const token of distinctive) {
      if (containsWholePhrase(foldedText, token)) {
        hits += 1;
      }
    }

    if (hits > 0) {
      tokenScores.push({ product, score: hits });
    }
  }

  if (exactMatches.length > 0) {
    return exactMatches;
  }

  if (tokenScores.length === 0) return [];

  const maxScore = Math.max(...tokenScores.map((item) => item.score));
  return tokenScores.filter((item) => item.score === maxScore).map((item) => item.product);
}

function isCatalogOrSwitchInquiry(text: string): boolean {
  const folded = foldProductText(text);
  if (!folded) return false;
  return (
    /\b(?:que|cuales)\s+(?:otros?\s+)?(?:cursos|productos|talleres|programas)\s+(?:tienen|tienes|ofrecen|ofreces|venden|vendes|hay|manejan|dictan)\b/.test(
      folded,
    ) ||
    /\b(?:tienen|tienes|hay|venden|ofrecen)\s+(?:otros?\s+)?(?:cursos|productos|talleres|programas)\b/.test(
      folded,
    ) ||
    /\bcatalogo\b/.test(folded) ||
    /\botro\s+curso\b/.test(folded) ||
    /\botros\s+cursos\b/.test(folded)
  );
}

function isNonProductControlTurn(text: string): boolean {
  const folded = foldProductText(text);
  if (!folded) return false;
  return (
    /\b(?:no\s+me\s+interesa|no\s+gracias|deja\s+de\s+escribirme|no\s+quiero\s+mas\s+mensajes)\b/.test(
      folded,
    ) ||
    /\b(?:ya\s+pague|ya\s+me\s+inscribi|ya\s+compre|listo\s+ya\s+compre|realice\s+el\s+pago)\b/.test(
      folded,
    ) ||
    /\b(?:eres\s+un\s+bot|eres\s+ia|eres\s+robot|hablo\s+con\s+una\s+persona|persona\s+real)\b/.test(
      folded,
    )
  );
}

export interface TurnProductResolution {
  resolvedProduct: ProductSheet;
  activeCatalog: ProductSheet[];
  productConfirmed: boolean;
  needsClarification: boolean;
  switchedFromProductId: string | null;
  switchedFromProductName: string | null;
  matchedProductsInTurn: ProductSheet[];
}

export function resolveTurnProductSelection(params: {
  allProducts: ProductSheet[];
  activeProduct: ProductSheet;
  conversationProductId?: string | null;
  customerMemory?: CustomerMemoryRecord | null;
  latestCustomerMessages: string[];
  history: Array<{ direction: 'entrante' | 'saliente'; body: string }>;
}): TurnProductResolution {
  const activeCatalog = params.allProducts.filter((p) => p.isActive);
  const catalog = activeCatalog.length > 0 ? activeCatalog : [params.activeProduct];

  if (catalog.length <= 1) {
    const single = catalog[0] || params.activeProduct;
    return {
      resolvedProduct: single,
      activeCatalog: catalog,
      productConfirmed: true,
      needsClarification: false,
      switchedFromProductId: null,
      switchedFromProductName: null,
      matchedProductsInTurn: [],
    };
  }

  const prevProductId =
    params.customerMemory?.interestedProductId || params.conversationProductId || null;
  const prevProduct =
    (prevProductId ? catalog.find((p) => p.id === prevProductId) : null) ||
    (prevProductId ? params.allProducts.find((p) => p.id === prevProductId) : null) ||
    params.activeProduct;

  const latestText = params.latestCustomerMessages.join(' ').trim();
  const matchedInLatest = findProductMatchesInText(latestText, catalog);

  if (matchedInLatest.length === 1) {
    const chosen = matchedInLatest[0];
    const switched = Boolean(prevProduct && prevProduct.id !== chosen.id);
    return {
      resolvedProduct: chosen,
      activeCatalog: catalog,
      productConfirmed: true,
      needsClarification: false,
      switchedFromProductId: switched ? prevProduct.id : null,
      switchedFromProductName: switched ? prevProduct.name : null,
      matchedProductsInTurn: matchedInLatest,
    };
  }

  if (matchedInLatest.length > 1 || isCatalogOrSwitchInquiry(latestText)) {
    return {
      resolvedProduct: prevProduct && catalog.some((p) => p.id === prevProduct.id) ? prevProduct : params.activeProduct,
      activeCatalog: catalog,
      productConfirmed: false,
      needsClarification: true,
      switchedFromProductId: null,
      switchedFromProductName: null,
      matchedProductsInTurn: matchedInLatest,
    };
  }

  if (isNonProductControlTurn(latestText)) {
    const safePrev =
      prevProduct && catalog.some((p) => p.id === prevProduct.id) ? prevProduct : params.activeProduct;
    return {
      resolvedProduct: safePrev,
      activeCatalog: catalog,
      productConfirmed: Boolean(params.customerMemory?.productConfirmed),
      needsClarification: false,
      switchedFromProductId: null,
      switchedFromProductName: null,
      matchedProductsInTurn: [],
    };
  }

  if (
    params.customerMemory?.productConfirmed &&
    prevProductId &&
    catalog.some((p) => p.id === prevProductId)
  ) {
    const confirmedProd = catalog.find((p) => p.id === prevProductId)!;
    return {
      resolvedProduct: confirmedProd,
      activeCatalog: catalog,
      productConfirmed: true,
      needsClarification: false,
      switchedFromProductId: null,
      switchedFromProductName: null,
      matchedProductsInTurn: [],
    };
  }

  let matchedFromHistory: ProductSheet | null = null;
  for (const msg of params.history) {
    if (msg.direction !== 'entrante') continue;
    const matches = findProductMatchesInText(msg.body, catalog);
    if (matches.length === 1) {
      matchedFromHistory = matches[0];
    }
  }

  if (matchedFromHistory) {
    return {
      resolvedProduct: matchedFromHistory,
      activeCatalog: catalog,
      productConfirmed: true,
      needsClarification: false,
      switchedFromProductId: null,
      switchedFromProductName: null,
      matchedProductsInTurn: [],
    };
  }

  return {
    resolvedProduct: prevProduct && catalog.some((p) => p.id === prevProduct.id) ? prevProduct : params.activeProduct,
    activeCatalog: catalog,
    productConfirmed: false,
    needsClarification: true,
    switchedFromProductId: null,
    switchedFromProductName: null,
    matchedProductsInTurn: [],
  };
}
