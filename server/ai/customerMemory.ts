import type {
  BuyingStage,
  CommercialStatus,
  ConsultativeSalesStage,
  ConversationLifecycleState,
  CustomerMemoryRecord,
  CustomerProductMemorySnapshot,
  FollowupTrackingStatus,
  MediaSendRecord,
  MessageDirection,
  MessageRecord,
  MessageSenderRole,
  PriorExperienceLevel,
  ProductMediaRecord,
} from '../../shared/types.ts';
import {
  BUYING_STAGE_LIST,
  CONSULTATIVE_SALES_STAGE_LIST,
  CONVERSATION_LIFECYCLE_LIST,
  FOLLOWUP_TRACKING_LABELS,
  PRIOR_EXPERIENCE_LIST,
} from '../../shared/types.ts';
import {
  extractExplicitCountryFromMessages,
  getCountryByCodeOrName,
  normalizeCountryValue,
} from '../../shared/countries.ts';

const MAX_MEMORY_LIST_ITEMS = 15;

export function sanitizeBuyingStage(raw: unknown, fallback: BuyingStage = 'nuevo'): BuyingStage {
  if (typeof raw === 'string' && (BUYING_STAGE_LIST as string[]).includes(raw)) {
    return raw as BuyingStage;
  }
  return fallback;
}

export function sanitizeLifecycleState(
  raw: unknown,
  fallback: ConversationLifecycleState = 'activa',
): ConversationLifecycleState {
  if (typeof raw === 'string' && (CONVERSATION_LIFECYCLE_LIST as string[]).includes(raw)) {
    return raw as ConversationLifecycleState;
  }
  return fallback;
}

function cleanUniqueList(items: string[], maxItems = MAX_MEMORY_LIST_ITEMS): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = item.replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function sanitizePriorExperience(
  raw: unknown,
  fallback: PriorExperienceLevel = 'desconocida',
): PriorExperienceLevel {
  if (typeof raw === 'string' && (PRIOR_EXPERIENCE_LIST as string[]).includes(raw)) {
    return raw as PriorExperienceLevel;
  }
  return fallback;
}

export function sanitizeFollowupStatus(
  raw: unknown,
  fallback: FollowupTrackingStatus = 'sin_seguimiento',
): FollowupTrackingStatus {
  if (typeof raw === 'string' && raw in FOLLOWUP_TRACKING_LABELS) {
    return raw as FollowupTrackingStatus;
  }
  return fallback;
}

export function sanitizeConsultativeSalesStage(
  raw: unknown,
  fallback: ConsultativeSalesStage = 'nuevo_contacto',
): ConsultativeSalesStage {
  if (typeof raw === 'string' && (CONSULTATIVE_SALES_STAGE_LIST as string[]).includes(raw)) {
    return raw as ConsultativeSalesStage;
  }
  return fallback;
}

export function createEmptyCustomerMemory(params: {
  customerId: string;
  name?: string;
  city?: string;
  confirmedCountry?: string;
  interestedProductId?: string | null;
  interestedProductName?: string;
  productConfirmed?: boolean;
  commercialStatus?: CommercialStatus;
  updatedAt?: string;
}): CustomerMemoryRecord {
  const now = params.updatedAt || new Date().toISOString();
  const isConfirmed = params.commercialStatus === 'compra_confirmada';
  return {
    customerId: params.customerId,
    name: (params.name || '').trim().slice(0, 120),
    city: (params.city || '').trim().slice(0, 120),
    confirmedCountry: normalizeCountryValue(params.confirmedCountry) || '',
    interestedProductId: params.interestedProductId ?? null,
    interestedProductName: (params.interestedProductName || '').trim().slice(0, 200),
    productConfirmed: Boolean(params.productConfirmed),
    productSwitchAtIso: undefined,
    productStates: {},
    buyingStage: isConfirmed ? 'compra_confirmada' : 'nuevo',
    salesStage: isConfirmed ? 'compra_confirmada' : 'nuevo_contacto',
    commercialStatus: params.commercialStatus || 'nuevo_contacto',
    priorExperience: 'desconocida',
    experienceDetails: '',
    experienceAsked: false,
    motivation: '',
    bonusesPresented: false,
    followupStatus: isConfirmed ? 'compra_confirmada' : 'sin_seguimiento',
    askedQuestions: [],
    receivedInfo: [],
    objections: [],
    receivedPriceAndPromo: false,
    receivedGuaranteeExplanation: false,
    receivedGuaranteeImage: false,
    receivedEnrollmentLink: false,
    expressedPurchaseIntent: false,
    paymentMethodsExplained: false,
    welcomeSent: false,
    introInfoSent: false,
    presentationIncomplete: false,
    purchaseDeclared: false,
    purchaseDeclaredAt: undefined,
    accessNotificationSent: false,
    accessNotificationSentAt: undefined,
    lastConversationPoint: 'Inicio de conversación',
    lastAssistantQuestion: '',
    interactionCount: 0,
    updatedAt: now,
  };
}

function sanitizeProductStates(
  raw: unknown,
): Record<string, CustomerProductMemorySnapshot> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, CustomerProductMemorySnapshot> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !val || typeof val !== 'object' || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    const productId =
      typeof item.productId === 'string' && item.productId.trim()
        ? item.productId.trim()
        : key;
    result[productId] = {
      productId,
      productName:
        typeof item.productName === 'string'
          ? item.productName.trim().slice(0, 200)
          : '',
      buyingStage: sanitizeBuyingStage(item.buyingStage, 'nuevo'),
      salesStage: sanitizeConsultativeSalesStage(item.salesStage, 'nuevo_contacto'),
      priorExperience: sanitizePriorExperience(item.priorExperience, 'desconocida'),
      experienceDetails:
        typeof item.experienceDetails === 'string'
          ? item.experienceDetails.trim().slice(0, 200)
          : '',
      experienceAsked: Boolean(item.experienceAsked),
      motivation:
        typeof item.motivation === 'string' ? item.motivation.trim().slice(0, 200) : '',
      bonusesPresented: Boolean(item.bonusesPresented),
      askedQuestions: Array.isArray(item.askedQuestions)
        ? cleanUniqueList(item.askedQuestions.map((x) => String(x || '')))
        : [],
      receivedInfo: Array.isArray(item.receivedInfo)
        ? cleanUniqueList(item.receivedInfo.map((x) => String(x || '')))
        : [],
      objections: Array.isArray(item.objections)
        ? cleanUniqueList(item.objections.map((x) => String(x || '')))
        : [],
      receivedPriceAndPromo: Boolean(item.receivedPriceAndPromo),
      receivedGuaranteeExplanation: Boolean(item.receivedGuaranteeExplanation),
      receivedGuaranteeImage: Boolean(item.receivedGuaranteeImage),
      receivedEnrollmentLink: Boolean(item.receivedEnrollmentLink),
      expressedPurchaseIntent: Boolean(item.expressedPurchaseIntent),
      paymentMethodsExplained: Boolean(item.paymentMethodsExplained),
      introInfoSent: Boolean(item.introInfoSent),
      presentationIncomplete: Boolean(item.presentationIncomplete),
      purchaseDeclared: Boolean(item.purchaseDeclared),
      purchaseDeclaredAt:
        typeof item.purchaseDeclaredAt === 'string' && item.purchaseDeclaredAt.trim()
          ? item.purchaseDeclaredAt
          : undefined,
      accessNotificationSent: Boolean(item.accessNotificationSent),
      accessNotificationSentAt:
        typeof item.accessNotificationSentAt === 'string' && item.accessNotificationSentAt.trim()
          ? item.accessNotificationSentAt
          : undefined,
      lastConversationPoint:
        typeof item.lastConversationPoint === 'string' && item.lastConversationPoint.trim()
          ? item.lastConversationPoint.trim().slice(0, 240)
          : 'Inicio de conversación',
      switchedAt:
        typeof item.switchedAt === 'string' && item.switchedAt.trim()
          ? item.switchedAt
          : undefined,
    };
  }
  return result;
}

export function sanitizeCustomerMemory(
  raw: unknown,
  fallbackCustomerId: string,
): CustomerMemoryRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const customerId =
    typeof obj.customerId === 'string' && obj.customerId.trim()
      ? obj.customerId.trim()
      : fallbackCustomerId;
  if (!customerId || customerId !== fallbackCustomerId) {
    return null;
  }

  return {
    customerId,
    name: typeof obj.name === 'string' ? obj.name.trim().slice(0, 120) : '',
    city: typeof obj.city === 'string' ? obj.city.trim().slice(0, 120) : '',
    confirmedCountry:
      typeof obj.confirmedCountry === 'string'
        ? normalizeCountryValue(obj.confirmedCountry) || ''
        : '',
    interestedProductId:
      typeof obj.interestedProductId === 'string' && obj.interestedProductId.trim()
        ? obj.interestedProductId.trim()
        : null,
    interestedProductName:
      typeof obj.interestedProductName === 'string'
        ? obj.interestedProductName.trim().slice(0, 200)
        : '',
    productConfirmed: typeof obj.productConfirmed === 'boolean' ? obj.productConfirmed : false,
    productSwitchAtIso:
      typeof obj.productSwitchAtIso === 'string' && obj.productSwitchAtIso.trim()
        ? obj.productSwitchAtIso
        : undefined,
    productStates: sanitizeProductStates(obj.productStates),
    buyingStage: sanitizeBuyingStage(obj.buyingStage, 'nuevo'),
    salesStage: sanitizeConsultativeSalesStage(obj.salesStage, 'nuevo_contacto'),
    commercialStatus:
      typeof obj.commercialStatus === 'string'
        ? (obj.commercialStatus as CommercialStatus)
        : 'nuevo_contacto',
    priorExperience: sanitizePriorExperience(obj.priorExperience, 'desconocida'),
    experienceDetails:
      typeof obj.experienceDetails === 'string' ? obj.experienceDetails.trim().slice(0, 200) : '',
    experienceAsked: Boolean(obj.experienceAsked),
    motivation: typeof obj.motivation === 'string' ? obj.motivation.trim().slice(0, 200) : '',
    bonusesPresented: Boolean(obj.bonusesPresented),
    followupStatus: sanitizeFollowupStatus(obj.followupStatus, 'sin_seguimiento'),
    askedQuestions: Array.isArray(obj.askedQuestions)
      ? cleanUniqueList(obj.askedQuestions.map((x) => String(x || '')))
      : [],
    receivedInfo: Array.isArray(obj.receivedInfo)
      ? cleanUniqueList(obj.receivedInfo.map((x) => String(x || '')))
      : [],
    objections: Array.isArray(obj.objections)
      ? cleanUniqueList(obj.objections.map((x) => String(x || '')))
      : [],
    receivedPriceAndPromo: Boolean(obj.receivedPriceAndPromo),
    receivedGuaranteeExplanation: Boolean(obj.receivedGuaranteeExplanation),
    receivedGuaranteeImage: Boolean(obj.receivedGuaranteeImage),
    receivedEnrollmentLink: Boolean(obj.receivedEnrollmentLink),
    expressedPurchaseIntent: Boolean(obj.expressedPurchaseIntent),
    paymentMethodsExplained: Boolean(obj.paymentMethodsExplained),
    welcomeSent: Boolean(obj.welcomeSent),
    introInfoSent: Boolean(obj.introInfoSent),
    presentationIncomplete: Boolean(obj.presentationIncomplete),
    purchaseDeclared: Boolean(obj.purchaseDeclared),
    purchaseDeclaredAt:
      typeof obj.purchaseDeclaredAt === 'string' && obj.purchaseDeclaredAt.trim()
        ? obj.purchaseDeclaredAt
        : undefined,
    accessNotificationSent: Boolean(obj.accessNotificationSent),
    accessNotificationSentAt:
      typeof obj.accessNotificationSentAt === 'string' && obj.accessNotificationSentAt.trim()
        ? obj.accessNotificationSentAt
        : undefined,
    lastConversationPoint:
      typeof obj.lastConversationPoint === 'string' && obj.lastConversationPoint.trim()
        ? obj.lastConversationPoint.trim().slice(0, 240)
        : 'Inicio de conversación',
    lastAssistantQuestion:
      typeof obj.lastAssistantQuestion === 'string'
        ? obj.lastAssistantQuestion.trim().slice(0, 240)
        : '',
    interactionCount:
      typeof obj.interactionCount === 'number' && Number.isFinite(obj.interactionCount)
        ? Math.max(0, Math.round(obj.interactionCount))
        : 0,
    lastCustomerMessageAt:
      typeof obj.lastCustomerMessageAt === 'string' && obj.lastCustomerMessageAt.trim()
        ? obj.lastCustomerMessageAt
        : undefined,
    lastAssistantMessageAt:
      typeof obj.lastAssistantMessageAt === 'string' && obj.lastAssistantMessageAt.trim()
        ? obj.lastAssistantMessageAt
        : undefined,
    updatedAt:
      typeof obj.updatedAt === 'string' && obj.updatedAt.trim()
        ? obj.updatedAt
        : new Date().toISOString(),
  };
}

export function detectPurchaseReport(messages: string[]): boolean {
  const joined = messages.join(' ').trim();
  if (!joined) return false;
  if (
    /\b(?:todav[ií]a\s+no|a[uú]n\s+no|no\s+(?:he|pude|me\s+dej[oó]|se\s+pudo)|intent[eé]|me\s+dio\s+error|sali[oó]\s+error|error\s+al\s+pagar|fall[oó]|rechaz(?:ado|ada|[oó])|no\s+se\s+proces[oó]|c[oó]mo\s+(?:se\s+)?paga|c[oó]mo\s+pagar|puedo\s+pagar|si\s+pago|antes\s+de\s+pagar|cuando\s+pague|quiero\s+(?:pagar|inscribirme|comprar)|voy\s+a\s+(?:pagar|inscribirme|comprar))\b/i.test(
      joined,
    )
  ) {
    return false;
  }

  return /(?<![\p{L}\d_])(?:ya\s+(?:pagu[eé]|hice\s+(?:el\s+pago|la\s+compra|la\s+inscripci[oó]n|mi\s+compra|mi\s+inscripci[oó]n)|realic[eé]\s+(?:el\s+pago|la\s+compra|mi\s+compra|la\s+inscripci[oó]n|mi\s+inscripci[oó]n)|complet[eé]\s+(?:el\s+pago|la\s+compra|mi\s+compra|la\s+inscripci[oó]n|mi\s+inscripci[oó]n)|me\s+inscrib[ií]|compr[eé]|lo\s+compr[eé]|la\s+compr[eé]|abon[eé]|deposit[eé]|transfer[ií]|qued[eé]\s+inscrit[oa]|estoy\s+inscrit[oa])|complet[eé]\s+(?:la\s+compra|mi\s+compra|la\s+inscripci[oó]n|mi\s+inscripci[oó]n)|realiz[eé]\s+(?:la\s+compra|mi\s+compra|la\s+inscripci[oó]n|mi\s+inscripci[oó]n)|acabo\s+de\s+(?:pagar|inscribirme|comprar|hacer\s+(?:el\s+pago|la\s+compra)|realizar\s+(?:el\s+pago|la\s+compra|mi\s+compra)|completar\s+(?:la\s+inscripci[oó]n|mi\s+inscripci[oó]n))|pago\s+realizado|compra\s+(?:realizada|completada)|inscripci[oó]n\s+(?:realizada|completada|lista)|comprobante\s+de\s+pago|voucher|te\s+(?:env[ií]o|mando)\s+(?:el\s+)?comprobante|listo[,!\s]+ya\s+(?:pagu[eé]|me\s+inscrib[ií]|compr[eé]|complet[eé]))(?![\p{L}\d_])/iu.test(
    joined,
  );
}

export function detectCustomerQuestions(inboundMessages: string[]): string[] {
  const detected: string[] = [];
  for (const raw of inboundMessages) {
    const text = (raw || '').trim();
    if (!text) continue;
    const lower = text.toLowerCase();

    if (/(?:precio|cuesta|vale|costo|valor|inversi[oó]n|cu[aá]nto\s+(?:es|sale|cuesta|vale|est[aá]))/i.test(lower)) {
      detected.push('Precio y promoción');
    }
    if (/\b(?:cuotas?|plazos?|mensualidades?|meses\s+sin\s+intereses|financiaci[oó]n|financiamiento|abonos?)\b/i.test(lower)) {
      detected.push('Pagos en cuotas');
    }
    if (/\b(?:m[eé]todos?|formas?|medios?|opciones?)\s+de\s+pago\b|\b(?:c[oó]mo\s+(?:se\s+)?paga|c[oó]mo\s+pagar|tarjeta|efectivo|transferencia|paypal|oxxo|yape|plin|pse|nequi)\b/i.test(lower)) {
      detected.push('Métodos de pago');
    }
    if (/(?:c[oó]mo\s+(?:son|funcionan|se\s+(?:ven|toman|reciben|entregan))\s+(?:las\s+clases|el\s+curso)|videos?|grabadas?|en\s+vivo|zoom|formato|horario|acceso)/i.test(lower)) {
      detected.push('Cómo son las clases / formato');
    }
    if (/(?:garant[ií]a|reembolso|devoluci[oó]n|confiable|segur[oa]|estafa|qu[eé]\s+pasa\s+si\s+no\s+me\s+gusta)/i.test(lower)) {
      detected.push('Garantía y confianza');
    }
    if (/\b(?:certificado|diploma|constancia)\b/i.test(lower)) {
      detected.push('Certificado incluido');
    }
    if (/\b(?:qu[eé]\s+(?:incluye|trae|contiene|aprender[eé])|temario|m[oó]dulos?|contenido|bonos?|info(?:rmaci[oó]n)?|detalles?)\b/i.test(lower)) {
      detected.push('Contenido, módulos y bonos');
    }
    if (/\b(?:experiencia|principiante|desde\s+cero|materiales|utensilios|ingredientes|horno|batidora|herramientas)\b/i.test(lower)) {
      detected.push('Requisitos, experiencia y materiales');
    }
    if (/\b(?:enlace|link|inscribirme|inscripci[oó]n|checkout|c[oó]mo\s+me\s+inscribo|d[oó]nde\s+me\s+inscribo)\b/i.test(lower)) {
      detected.push('Enlace de inscripción');
    }
  }
  return cleanUniqueList(detected);
}

const NON_NAME_WORDS = new Set([
  'hola',
  'buenas',
  'buenos',
  'gracias',
  'info',
  'informacion',
  'precio',
  'curso',
  'postres',
  'manicura',
  'principiante',
  'nueva',
  'nuevo',
  'emprendedor',
  'emprendedora',
  'pastelero',
  'pastelera',
  'repostero',
  'repostera',
  'de',
  'del',
  'desde',
  'en',
  'el',
  'la',
  'si',
  'no',
  'claro',
]);

function formatProperEntity(raw: string): string {
  const lowerWords = new Set(['de', 'del', 'la', 'las', 'los', 'y']);
  return raw
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((word, idx) =>
      idx > 0 && lowerWords.has(word.toLowerCase())
        ? word.toLowerCase()
        : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase(),
    )
    .join(' ');
}

export function extractCustomerNameFromMessages(messages: string[]): string {
  let detected = '';
  const patterns = [
    /\b(?:me\s+llamo|mi\s+nombre\s+es)\s+([A-Za-zÁÉÍÓÚáéíóúñÑ]+(?:\s+[A-Za-zÁÉÍÓÚáéíóúñÑ]+)?)(?=$|[.,!?;:\n]|\s+(?:y\s+|te\s+escribo|escribo|soy\s+de|vivo\s+en|desde\s+|de\s+(?:colombia|peru|perú|mexico|méxico|argentina|chile|ecuador|espana|españa|bogota|bogotá|lima|medellin|medellín|cali|guadalajara|madrid|cordoba|córdoba|valencia|santiago|quito|guayaquil)))/iu,
    /\bsoy\s+(?!de\b|del\b|el\b|la\b|un\b|una\b|nueva?\b|principiante\b|emprendedor(?:a)?\b)([A-Za-zÁÉÍÓÚáéíóúñÑ]+(?:\s+[A-Za-zÁÉÍÓÚáéíóúñÑ]+)?)(?=$|[.,!?;:\n]|\s+(?:y\s+|te\s+escribo|escribo|desde\s+|vivo\s+|de\s+[A-Za-zÁÉÍÓÚáéíóúñÑ]+))/iu,
    /(?:^|[.,!\n]\s*)(?:hola[,!\s]+)?([A-Za-zÁÉÍÓÚáéíóúñÑ]{2,20})\s+(?:te\s+saluda|por\s+aqu[ií]|de\s+(?:bogot[aá]|medell[ií]n|cali|lima|quito|guayaquil|madrid|guadalajara|monterrey|cdmx|c[oó]rdoba|valencia|santiago))/iu,
  ];
  for (const raw of messages) {
    const clean = (raw || '').trim();
    if (!clean) continue;
    for (const rx of patterns) {
      const m = clean.match(rx);
      if (m?.[1]) {
        const candidate = m[1].trim();
        const words = candidate.split(/\s+/);
        if (
          words.length >= 1 &&
          words.length <= 3 &&
          words.every((w) => w.length >= 2 && !NON_NAME_WORDS.has(w.toLowerCase())) &&
          !getCountryByCodeOrName(candidate)
        ) {
          detected = formatProperEntity(candidate).slice(0, 120);
          break;
        }
      }
    }
  }
  return detected;
}

const NON_CITY_TOKENS = new Set([
  'cero',
  'casa',
  'internet',
  'whatsapp',
  'facebook',
  'instagram',
  'tiktok',
  'aqui',
  'aquí',
  'ahi',
  'ahí',
  'ahora',
  'hace',
  'siempre',
  'donde',
  'dónde',
  'curso',
  'claro',
  'hoy',
  'ayer',
  'toda',
  'todo',
  'mi',
  'tu',
  'su',
]);

export function extractCustomerCityFromMessages(messages: string[]): string {
  let detected = '';
  const patterns = [
    /\b(?:te\s+escribo|escribo|saludos|me\s+comunico|contacto|vivo|estoy|resido|me\s+encuentro)\s+(?:desde|en|de)\s+(?:la\s+ciudad\s+de\s+)?([A-Za-zÁÉÍÓÚáéíóúñÑ]+(?:\s+(?:de\s+|del\s+|la\s+)?[A-Za-zÁÉÍÓÚáéíóúñÑ]+){0,2})/giu,
    /\bciudad\s*(?:de|:)\s*([A-Za-zÁÉÍÓÚáéíóúñÑ]+(?:\s+(?:de\s+|del\s+|la\s+)?[A-Za-zÁÉÍÓÚáéíóúñÑ]+){0,2})/giu,
    /\bsoy\s+(?:[A-Za-zÁÉÍÓÚáéíóúñÑ]+\s+)?de\s+(?:la\s+ciudad\s+de\s+)?([A-Za-zÁÉÍÓÚáéíóúñÑ]+(?:\s+(?:de\s+|del\s+)?[A-Za-zÁÉÍÓÚáéíóúñÑ]+){0,2})/giu,
    /\bdesde\s+(?:la\s+ciudad\s+de\s+)?([A-Za-zÁÉÍÓÚáéíóúñÑ]+(?:\s+(?:de\s+|del\s+)?[A-Za-zÁÉÍÓÚáéíóúñÑ]+){0,2})/giu,
  ];
  for (const raw of messages) {
    const clean = (raw || '').trim();
    if (!clean) continue;
    if (
      /\bno\s+(?:soy|vivo|estoy|escribo)\s+(?:de|en|desde)\b/i.test(clean) &&
      !/\b(?:ahora|actualmente|soy\s+de|estoy\s+en|vivo\s+en)\b/i.test(
        clean.split(/[,.]/).slice(1).join(' '),
      )
    ) {
      continue;
    }
    for (const rx of patterns) {
      let match: RegExpExecArray | null;
      while ((match = rx.exec(clean)) !== null) {
        let candidate = (match[1] || '')
          .replace(
            /\s+(?:y\s+quiero|y\s+me|y\s+quisiera|para\s+|por\s+favor|cu[aá]nto|c[oó]mo|qu[eé]).*$/i,
            '',
          )
          .trim();
        if (!candidate) continue;
        const parts = candidate.split(/\s+/);
        if (parts.length >= 2 && getCountryByCodeOrName(parts[parts.length - 1])) {
          candidate = parts.slice(0, -1).join(' ').trim();
        }
        if (!candidate) continue;
        const firstWord = candidate.split(/\s+/)[0].toLowerCase();
        if (NON_CITY_TOKENS.has(firstWord)) continue;
        if (getCountryByCodeOrName(candidate)) continue;
        if (/^(?:cdmx|caba)$/i.test(candidate)) {
          detected = candidate.toUpperCase();
        } else {
          detected = formatProperEntity(candidate).slice(0, 120);
        }
      }
    }
  }
  return detected;
}

export function isAskingPriorExperienceQuestion(text: string): boolean {
  const clean = (text || '').trim();
  if (!clean || !/\?/.test(clean)) return false;
  const questionClauses = clean.match(/(?:¿[^?]*\?|[^.!?\n]+\?)/g) || [];
  return questionClauses.some((clause) =>
    /\b(?:ya\s+tienes\s+experiencia|tienes\s+experiencia|experiencia\s+previa|has\s+(?:preparado|hecho|trabajado|elaborado)|(?:te\s+gustar[ií]a|quieres|prefieres|vas\s+a|piensas)\s+(?:empezar|aprender)\s+desde\s+cero)\b/i.test(
      clause,
    ),
  );
}

export function detectExperienceFromMessages(params: {
  history?: Array<{ direction: MessageDirection; sender: MessageSenderRole; body: string }>;
  latestCustomerMessages: string[];
  existingLevel?: PriorExperienceLevel;
  existingDetails?: string;
  existingMotivation?: string;
}): {
  level: PriorExperienceLevel;
  details: string;
  motivation: string;
} {
  let level: PriorExperienceLevel = params.existingLevel || 'desconocida';
  let details = (params.existingDetails || '').trim();
  let motivation = (params.existingMotivation || '').trim();

  const allMessages: Array<{
    direction: MessageDirection;
    sender: MessageSenderRole;
    body: string;
  }> = [
    ...(params.history || []),
    ...params.latestCustomerMessages.map((body) => ({
      direction: 'entrante' as const,
      sender: 'cliente' as const,
      body,
    })),
  ];

  let prevAssistantAskedExp = false;
  for (const msg of allMessages) {
    if (msg.direction === 'saliente') {
      if (msg.sender === 'ia' || msg.sender === 'humano') {
        prevAssistantAskedExp = isAskingPriorExperienceQuestion(msg.body);
      }
      continue;
    }

    const body = (msg.body || '').trim();
    if (!body) continue;

    if (
      /\b(?:emprender|iniciar\s+(?:un\s+)?negocio|mi\s+propio\s+negocio|vender\s+desde\s+casa|para\s+vender|generar\s+ingresos|trabajar\s+desde\s+casa|sacar\s+adelante)\b/i.test(
        body,
      )
    ) {
      motivation = 'Emprender y vender desde casa';
    } else if (
      /\b(?:perfeccionar|mejorar\s+mis?\s+t[eé]cnicas?|ampliar\s+mi\s+(?:men[uú]|cat[aá]logo)|ofrecer\s+m[aá]s)\b/i.test(
        body,
      )
    ) {
      motivation = 'Perfeccionar técnicas y ampliar catálogo';
    } else if (
      /\b(?:para\s+mi\s+familia|para\s+consentir|en\s+casa|hobby|pasatiempo|por\s+gusto)\b/i.test(
        body,
      )
    ) {
      motivation = 'Aprender para disfrutar en casa / uso personal';
    } else if (
      /\b(?:aprender\s+desde\s+cero|empezar\s+desde\s+cero|comenzar\s+desde\s+cero)\b/i.test(
        body,
      ) &&
      !motivation
    ) {
      motivation = 'Aprender desde cero paso a paso';
    }

    if (
      /\b(?:poca\s+experiencia|un\s+poco|poquito|algo\s+b[aá]sico|solo\s+lo\s+b[aá]sico|muy\s+poco|he\s+(?:hecho|preparado|intentado)\s+(?:algunos|unos|un\s+par)|solo\s+para\s+(?:mi\s+familia|la\s+casa)|m[aá]s\s+o\s+menos|apenas\s+estoy\s+empezando|medio\s+s[eé]|algo\s+de\s+experiencia)\b/i.test(
        body,
      )
    ) {
      level = 'poca_experiencia';
      details = body.slice(0, 180);
      prevAssistantAskedExp = false;
      continue;
    }

    if (
      /\b(?:no\s+tengo\s+(?:nada\s+de\s+)?experiencia|sin\s+experiencia|ninguna\s+experiencia|cero\s+experiencia|nunca\s+he\s+(?:hecho|preparado|trabajado)|jam[aá]s\s+he\s+(?:hecho|preparado)|soy\s+principiante|estoy\s+(?:empezando|iniciando)\s+desde\s+cero|(?:quiero|me\s+gustar[ií]a|deseo)\s+(?:aprender|empezar|comenzar)\s+desde\s+cero|desde\s+cero)\b/i.test(
        body,
      )
    ) {
      level = 'sin_experiencia';
      details = body.slice(0, 180);
      prevAssistantAskedExp = false;
      continue;
    }

    if (
      /\b(?:s[ií]+\s*(?:,\s*)?(?:ya\s+)?tengo\s+experiencia|ya\s+tengo\s+experiencia|tengo\s+(?:bastante|mucha|algo\s+de)?\s*experiencia|ya\s+(?:preparo|hago|vendo|trabajo|he\s+hecho)|tengo\s+(?:un\s+)?negocio|llevo\s+(?:tiempo|a[ñn]os|meses))\b/i.test(
        body,
      )
    ) {
      level = 'con_experiencia';
      details = body.slice(0, 180);
      prevAssistantAskedExp = false;
      continue;
    }

    if (prevAssistantAskedExp) {
      if (
        /^\s*(?:no|nel|nop|todav[ií]a\s+no|a[uú]n\s+no|nada|ninguna|no\s+a[uú]n)[!.,\s😊💕]*$/i.test(
          body,
        )
      ) {
        level = 'sin_experiencia';
        details = body.slice(0, 180);
      } else if (
        /^\s*(?:s[ií]+|sip|claro|s[ií]+\s+ya|ya\s+s[eé]|bastante)[!.,\s😊💕]*$/i.test(body)
      ) {
        level = 'con_experiencia';
        details = body.slice(0, 180);
      }
      prevAssistantAskedExp = false;
    }
  }

  return { level, details, motivation };
}

export function detectCustomerObjections(inboundMessages: string[]): string[] {
  const detected: string[] = [];
  for (const raw of inboundMessages) {
    const text = (raw || '').trim();
    if (!text) continue;
    if (/\b(?:muy\s+caro|es\s+caro|costoso|no\s+me\s+alcanza|no\s+tengo\s+(?:dinero|plata|presupuesto|suficiente)|est[aá]\s+caro)\b/i.test(text)) {
      detected.push('Objeción de precio o presupuesto');
    }
    if (/\b(?:lo\s+(?:voy\s+a\s+)?pensar|d[eé]jame\s+pensar(?:lo)?|pensarlo|despu[eé]s|m[aá]s\s+(?:tarde|adelante)|otro\s+d[ií]a|todav[ií]a\s+no|a[uú]n\s+no|no\s+estoy\s+segur[oa])\b/i.test(text)) {
      detected.push('Necesita tiempo para pensarlo');
    }
    if (/\b(?:estafa|enga[ñn]o|fraude|ser[aá]\s+verdad|si\s+funciona|me\s+da\s+miedo|desconf[ií]o|es\s+confiable)\b/i.test(text)) {
      detected.push('Duda sobre confianza o respaldo');
    }
    if (/\b(?:no\s+tengo\s+tiempo|sin\s+tiempo|trabajo\s+mucho|muy\s+ocupad[oa])\b/i.test(text)) {
      detected.push('Preocupación por falta de tiempo');
    }
    if (/\b(?:no\s+s[eé]\s+nada|nunca\s+he\s+hecho|sin\s+experiencia|no\s+tengo\s+experiencia|miedo\s+de\s+no\s+poder)\b/i.test(text)) {
      detected.push('Duda por falta de experiencia previa');
    }
    if (/\b(?:no\s+tengo\s+tarjeta|no\s+uso\s+tarjeta|solo\s+efectivo)\b/i.test(text)) {
      detected.push('Limitación de método de pago');
    }
  }
  return cleanUniqueList(detected);
}

function isPricePreQuestionOnly(text: string): boolean {
  const plain = (text || '').replace(/\*/g, '');
  const matchesNew =
    /te\s+paso\s+los\s+precios(?:\s+y\s+(?:el\s+bono\s+especial(?:\s+de\s+esta\s+semana)?|la\s+promoci[oó]n(?:\s+vigente)?))?\s+para\s+que\s+los\s+revises\s+sin\s+compromiso/i.test(
      plain,
    );
  const matchesLegacy = /quieres\s+que\s+te\s+cuente\s+cu[aá]nto\s+cuesta/i.test(plain);
  return (matchesNew || matchesLegacy) && !/\d/.test(plain);
}

function isCountryQuestionOnly(text: string): boolean {
  return (
    /(?:desde\s+qu[eé]\s+pa[ií]s|en\s+qu[eé]\s+pa[ií]s|cu[aá]l\s+es\s+(?:tu|su)\s+pa[ií]s)/i.test(
      text,
    ) && !/\b(?:hotmart|tarjeta|efectivo|transferencia|2\s+cuotas|3\s+cuotas)\b/i.test(text)
  );
}

function outboundMessageQuotedActualPrice(text: string): boolean {
  if (!text.trim() || isPricePreQuestionOnly(text)) return false;
  return /(?:por\s+solo|queda\s+en|est[aá]\s+en\s+promoci[oó]n|antes\s+(?:costaba|ten[ií]a\s+un\s+precio)|US\s*\$|S\/\s*\d|\$\s*\d|\d[\d.,]*\s*(?:d[oó]lares|soles|pesos))/i.test(
    text,
  );
}

function extractLastAssistantQuestion(
  messages: Array<{ direction: MessageDirection; sender: MessageSenderRole; body: string; status?: string }>,
): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.direction !== 'saliente' || msg.sender === 'cliente') continue;
    if (msg.status === 'fallback_wait_notice' || msg.status?.startsWith('image:')) continue;
    const body = (msg.body || '').trim();
    if (!body) continue;
    const questions = body.match(/¿[^?]+\?|[A-Za-zÁÉÍÓÚáéíóúñÑ0-9][^.!?\n]{3,160}\?/g);
    if (questions && questions.length > 0) {
      return questions[questions.length - 1].replace(/\s+/g, ' ').trim().slice(0, 220);
    }
  }
  return '';
}

export function isReturningGreetingOnly(params: {
  latestCustomerMessages: string[];
  history: Array<{ direction: MessageDirection; sender: MessageSenderRole; body: string }>;
  memory?: CustomerMemoryRecord | null;
}): boolean {
  const hasPriorConversation =
    params.history.length > 0 ||
    Boolean(params.memory?.welcomeSent) ||
    Boolean(params.memory && params.memory.interactionCount > 0);
  if (!hasPriorConversation) return false;

  const joined = params.latestCustomerMessages.join(' ').trim();
  if (!joined) return false;

  // Must not contain a substantive specific question about price, installments, format, link, etc.
  if (
    /\b(?:precio|cuesta|vale|costo|cuotas?|plazos?|m[eé]todos?|pago|pagar|garant[ií]a|reembolso|certificado|bonos?|enlace|link|inscribirme|videos?|grabadas?|zoom|clases|pa[ií]s|soy\s+de|ya\s+pagu[eé]|comprobante)\b/i.test(
      joined,
    )
  ) {
    return false;
  }

  return /^(?:¡?\s*(?:hola+|holi+|holaa+|buen(?:os|as)\s*(?:d[ií]as?|tardes?|noches?)|qu[eé]\s+tal|saludos)(?:\s+(?:mar[ií]a|amig[oa]|profe|otra\s+vez|de\s+nuevo))?[!.,\s😊🙏❤️😍]*|(?:¡?\s*(?:hola+|buenas)[,!\s]*)?(?:ya\s+volv[ií]|volv[ií]|aqu[ií]\s+(?:estoy\s+)?de\s+nuevo|regres[eé]|ya\s+regres[eé]|disculpa\s+la\s+demora|perd[oó]n\s+por\s+demorar|retomando|seguimos(?:\s+con\s+lo\s+del\s+curso)?|hola\s+seguimos|c[oó]mo\s+est[aá]s)[?!.,\s😊🙏❤️😍]*)$/i.test(
    joined.replace(/\p{Extended_Pictographic}/gu, '').trim(),
  );
}

export function computeTimeSinceLastInboundHours(
  messages: MessageRecord[],
  referenceNowMs = Date.now(),
): number | null {
  const inbound = messages.filter((m) => m.direction === 'entrante' && m.createdAt);
  if (inbound.length < 2) return null;
  // Find latest burst gap before the current turn
  const latestMs = Date.parse(inbound[inbound.length - 1].createdAt || '');
  const anchorNow = Number.isFinite(latestMs) ? latestMs : referenceNowMs;
  for (let i = inbound.length - 2; i >= 0; i--) {
    const prevMs = Date.parse(inbound[i].createdAt || '');
    if (!Number.isFinite(prevMs)) continue;
    const diffHours = (anchorNow - prevMs) / (1000 * 60 * 60);
    if (diffHours >= 0.01) {
      return Number(diffHours.toFixed(2));
    }
  }
  return null;
}

export function detectBuyingStage(params: {
  commercialStatus: CommercialStatus;
  linkSent: boolean;
  receivedEnrollmentLink: boolean;
  receivedPriceAndPromo: boolean;
  expressedPurchaseIntent: boolean;
  objections: string[];
  askedQuestions: string[];
  inboundMessages: string[];
  interactionCount: number;
}): BuyingStage {
  if (params.commercialStatus === 'compra_confirmada') {
    return 'compra_confirmada';
  }
  if (
    params.commercialStatus === 'compra_reportada' ||
    detectPurchaseReport(params.inboundMessages)
  ) {
    return 'compra_reportada';
  }
  if (
    params.linkSent ||
    params.receivedEnrollmentLink ||
    params.commercialStatus === 'enlace_enviado'
  ) {
    return 'enlace_enviado';
  }
  if (params.expressedPurchaseIntent) {
    return 'decidido';
  }

  const evaluatingQuestions = new Set([
    'Precio y promoción',
    'Pagos en cuotas',
    'Métodos de pago',
    'Garantía y confianza',
    'Requisitos, experiencia y materiales',
  ]);
  const hasEvaluatingQuestion = params.askedQuestions.some((q) => evaluatingQuestions.has(q));
  if (
    params.receivedPriceAndPromo ||
    params.objections.length > 0 ||
    params.commercialStatus === 'objecion_pendiente' ||
    hasEvaluatingQuestion
  ) {
    return 'evaluando';
  }

  if (
    params.interactionCount >= 1 ||
    params.commercialStatus === 'interesado' ||
    params.commercialStatus === 'en_conversacion' ||
    params.commercialStatus === 'seguimiento_pendiente' ||
    params.askedQuestions.length > 0
  ) {
    return 'interesado';
  }

  return 'nuevo';
}

export function buyingStageToCommercialStatus(
  stage: BuyingStage,
  currentStatus: CommercialStatus,
): CommercialStatus {
  if (currentStatus === 'no_interesado') return 'no_interesado';
  switch (stage) {
    case 'compra_confirmada':
      return 'compra_confirmada';
    case 'compra_reportada':
      return 'compra_reportada';
    case 'enlace_enviado':
      return 'enlace_enviado';
    case 'decidido':
      return 'interesado';
    case 'evaluando':
      return currentStatus === 'objecion_pendiente' ? 'objecion_pendiente' : 'interesado';
    case 'interesado':
      return currentStatus === 'seguimiento_pendiente'
        ? 'seguimiento_pendiente'
        : currentStatus === 'interesado'
          ? 'interesado'
          : 'en_conversacion';
    case 'nuevo':
    default:
      return currentStatus || 'nuevo_contacto';
  }
}

export function computeConversationLifecycleState(params: {
  commercialStatus: CommercialStatus;
  isClosedTemporarily?: boolean;
  hasPendingFollowups?: boolean;
}): ConversationLifecycleState {
  if (params.commercialStatus === 'compra_confirmada') {
    return 'compra_confirmada';
  }
  if (params.isClosedTemporarily) {
    return 'inactiva';
  }
  if (params.hasPendingFollowups || params.commercialStatus === 'seguimiento_pendiente') {
    return 'en_seguimiento';
  }
  return 'activa';
}

export function detectConsultativeSalesStage(params: {
  commercialStatus: CommercialStatus;
  welcomeSent: boolean;
  name: string;
  city: string;
  confirmedCountry: string;
  experienceAsked: boolean;
  priorExperience: PriorExperienceLevel;
  introInfoSent: boolean;
  receivedPriceAndPromo: boolean;
  linkSent: boolean;
  receivedEnrollmentLink: boolean;
  followupStatus: FollowupTrackingStatus;
}): ConsultativeSalesStage {
  if (params.commercialStatus === 'compra_confirmada') {
    return 'compra_confirmada';
  }
  if (
    params.linkSent ||
    params.receivedEnrollmentLink ||
    params.commercialStatus === 'enlace_enviado' ||
    params.commercialStatus === 'compra_reportada'
  ) {
    return 'enlace_enviado';
  }
  if (
    params.commercialStatus === 'seguimiento_pendiente' ||
    params.followupStatus === 'followup_1_enviado' ||
    params.followupStatus === 'followup_2_enviado'
  ) {
    return 'en_seguimiento';
  }
  if (params.receivedPriceAndPromo) {
    return 'oferta_presentada';
  }
  if (params.introInfoSent) {
    return 'presentacion_del_curso';
  }
  if (
    params.experienceAsked ||
    params.priorExperience !== 'desconocida' ||
    (params.welcomeSent &&
      (Boolean(params.name) || Boolean(params.city) || Boolean(params.confirmedCountry)))
  ) {
    return 'conociendo_al_cliente';
  }
  if (params.welcomeSent) {
    return 'recopilando_informacion';
  }
  return 'nuevo_contacto';
}

export function deriveCustomerMemoryFromConversation(params: {
  existingMemory?: CustomerMemoryRecord | null;
  customerId: string;
  customerName?: string;
  customerCity?: string;
  customerCountry?: string;
  productId?: string | null;
  productName?: string;
  productConfirmed?: boolean;
  commercialStatus: CommercialStatus;
  linkSent: boolean;
  messages: Array<{
    direction: MessageDirection;
    sender: MessageSenderRole;
    body: string;
    status?: string;
    createdAt?: string;
  }>;
  mediaSends?: MediaSendRecord[];
  productMedia?: ProductMediaRecord[];
  expressedPurchaseIntentThisTurn?: boolean;
  presentationIncomplete?: boolean;
  hasPendingFollowups?: boolean;
  extractedExperienceLevel?: PriorExperienceLevel;
  extractedMotivation?: string;
  purchaseDeclared?: boolean;
  purchaseDeclaredAt?: string;
  accessNotificationSent?: boolean;
  accessNotificationSentAt?: string;
  nowIso?: string;
}): CustomerMemoryRecord {
  const now = params.nowIso || new Date().toISOString();
  const base =
    params.existingMemory && params.existingMemory.customerId === params.customerId
      ? params.existingMemory
      : createEmptyCustomerMemory({
          customerId: params.customerId,
          name: params.customerName,
          confirmedCountry: params.customerCountry,
          interestedProductId: params.productId,
          interestedProductName: params.productName,
          productConfirmed: params.productConfirmed,
          commercialStatus: params.commercialStatus,
          updatedAt: now,
        });

  const effectiveProductId = params.productId ?? base.interestedProductId;
  const effectiveProductName =
    (params.productName || '').trim().slice(0, 200) || base.interestedProductName;
  const productSwitched = Boolean(
    effectiveProductId &&
      base.interestedProductId &&
      effectiveProductId !== base.interestedProductId,
  );

  const nextProductStates: Record<string, CustomerProductMemorySnapshot> = {
    ...(base.productStates || {}),
  };

  if (productSwitched && base.interestedProductId) {
    nextProductStates[base.interestedProductId] = {
      productId: base.interestedProductId,
      productName: base.interestedProductName,
      buyingStage: base.buyingStage,
      salesStage: base.salesStage,
      priorExperience: base.priorExperience,
      experienceDetails: base.experienceDetails,
      experienceAsked: base.experienceAsked,
      motivation: base.motivation,
      bonusesPresented: base.bonusesPresented,
      askedQuestions: [...base.askedQuestions],
      receivedInfo: [...base.receivedInfo],
      objections: [...base.objections],
      receivedPriceAndPromo: base.receivedPriceAndPromo,
      receivedGuaranteeExplanation: base.receivedGuaranteeExplanation,
      receivedGuaranteeImage: base.receivedGuaranteeImage,
      receivedEnrollmentLink: base.receivedEnrollmentLink,
      expressedPurchaseIntent: base.expressedPurchaseIntent,
      paymentMethodsExplained: base.paymentMethodsExplained,
      introInfoSent: base.introInfoSent,
      presentationIncomplete: base.presentationIncomplete,
      purchaseDeclared: base.purchaseDeclared,
      purchaseDeclaredAt: base.purchaseDeclaredAt,
      accessNotificationSent: base.accessNotificationSent,
      accessNotificationSentAt: base.accessNotificationSentAt,
      lastConversationPoint: base.lastConversationPoint,
      switchedAt: base.productSwitchAtIso,
    };
  }

  const targetSnapshot =
    productSwitched && effectiveProductId ? nextProductStates[effectiveProductId] || null : null;

  const activeBase = productSwitched
    ? {
        askedQuestions: targetSnapshot ? [...targetSnapshot.askedQuestions] : [],
        receivedInfo: targetSnapshot ? [...targetSnapshot.receivedInfo] : [],
        objections: targetSnapshot ? [...targetSnapshot.objections] : [],
        priorExperience: targetSnapshot?.priorExperience ?? ('desconocida' as PriorExperienceLevel),
        experienceDetails: targetSnapshot?.experienceDetails ?? '',
        experienceAsked: targetSnapshot?.experienceAsked ?? false,
        motivation: targetSnapshot?.motivation ?? '',
        bonusesPresented: targetSnapshot?.bonusesPresented ?? false,
        receivedPriceAndPromo: targetSnapshot?.receivedPriceAndPromo ?? false,
        receivedGuaranteeExplanation: targetSnapshot?.receivedGuaranteeExplanation ?? false,
        receivedGuaranteeImage: targetSnapshot?.receivedGuaranteeImage ?? false,
        receivedEnrollmentLink: targetSnapshot?.receivedEnrollmentLink ?? false,
        expressedPurchaseIntent: targetSnapshot?.expressedPurchaseIntent ?? false,
        paymentMethodsExplained: targetSnapshot?.paymentMethodsExplained ?? false,
        introInfoSent: targetSnapshot?.introInfoSent ?? false,
        presentationIncomplete: targetSnapshot?.presentationIncomplete ?? false,
        purchaseDeclared: targetSnapshot?.purchaseDeclared ?? false,
        purchaseDeclaredAt: targetSnapshot?.purchaseDeclaredAt,
        accessNotificationSent: targetSnapshot?.accessNotificationSent ?? false,
        accessNotificationSentAt: targetSnapshot?.accessNotificationSentAt,
        lastConversationPoint:
          targetSnapshot?.lastConversationPoint ||
          (effectiveProductName
            ? `Cliente cambió de interés a ${effectiveProductName}`
            : 'Inicio de conversación'),
      }
    : base;

  const productSwitchAtIso = productSwitched ? now : base.productSwitchAtIso;
  const switchMs = productSwitchAtIso ? Date.parse(productSwitchAtIso) : NaN;

  const inboundMessages = params.messages.filter((m) => m.direction === 'entrante');
  const outboundMessages = params.messages.filter(
    (m) => m.direction === 'saliente' && m.status !== 'fallback_wait_notice',
  );
  const outboundForProduct = Number.isFinite(switchMs)
    ? outboundMessages.filter((m) => Boolean(m.createdAt && Date.parse(m.createdAt) >= switchMs))
    : outboundMessages;
  const inboundForProduct = Number.isFinite(switchMs)
    ? inboundMessages.filter((m) => Boolean(m.createdAt && Date.parse(m.createdAt) >= switchMs))
    : inboundMessages;

  const inboundBodies = inboundForProduct.map((m) => m.body).filter(Boolean);

  const guaranteeMediaIds = new Set(
    (params.productMedia || [])
      .filter((m) => m.purpose === 'garantia' && (!effectiveProductId || m.productId === effectiveProductId))
      .map((m) => m.id),
  );

  const welcomeSent =
    base.welcomeSent ||
    outboundMessages.some(
      (m) => m.status === 'welcome_message' || m.sender === 'ia' || m.sender === 'humano',
    );

  const explicitIntroStatus = outboundForProduct.some((m) => m.status === 'intro_info');
  const presentationIncomplete =
    typeof params.presentationIncomplete === 'boolean'
      ? params.presentationIncomplete
      : explicitIntroStatus
        ? false
        : Boolean(activeBase.presentationIncomplete);

  const introInfoSent = presentationIncomplete
    ? false
    : activeBase.introInfoSent ||
      explicitIntroStatus ||
      outboundForProduct.some((m) => (m.body.match(/✅/g) || []).length >= 2);

  const receivedPriceAndPromo =
    activeBase.receivedPriceAndPromo ||
    outboundForProduct.some((m) => outboundMessageQuotedActualPrice(m.body || ''));

  const receivedGuaranteeExplanation =
    activeBase.receivedGuaranteeExplanation ||
    outboundForProduct.some((m) =>
      /\b(?:7\s*d[ií]as\s+de\s+garant[ií]a|garant[ií]a\s+de\s+7\s*d[ií]as|garant[ií]a|probarlo\s+con\s+(?:total\s+)?tranquilidad|reembolso|devoluci[oó]n)\b/i.test(
        (m.body || '').replace(/\*/g, ''),
      ),
    );

  const sentGarantiaViaSends = (params.mediaSends || []).some(
    (s) => s.customerId === params.customerId && guaranteeMediaIds.has(s.mediaId),
  );
  const sentGarantiaViaMsgs = outboundForProduct.some((m) => {
    if (!m.status?.startsWith('image:')) return false;
    const mediaId = m.status.slice('image:'.length);
    return guaranteeMediaIds.has(mediaId);
  });
  const receivedGuaranteeImage =
    activeBase.receivedGuaranteeImage || sentGarantiaViaSends || sentGarantiaViaMsgs;

  const linkSentForCurrentProduct = !productSwitched && Boolean(params.linkSent);
  const receivedEnrollmentLink =
    activeBase.receivedEnrollmentLink ||
    linkSentForCurrentProduct ||
    outboundForProduct.some(
      (m) =>
        m.status === 'cta_url' ||
        Boolean(m.status?.startsWith('cta_url:')) ||
        Boolean(m.status?.startsWith('cta_url_fallback:')) ||
        /https?:\/\/[^\s]+/i.test(m.body || ''),
    );

  const paymentMethodsExplained =
    activeBase.paymentMethodsExplained ||
    outboundForProduct.some((m) => {
      const body = m.body || '';
      if (isCountryQuestionOnly(body)) return false;
      return (
        /\b(?:m[eé]todos?|formas?|medios?|alternativas?)\s+de\s+pago\b/i.test(body) ||
        /\b\d+\s+cuotas\s+de\s+S\//i.test(body) ||
        /\bpuede(?:s)?\s+pagar\s+en\s+cuotas\b/i.test(body)
      );
    });

  const expressedPurchaseIntent =
    activeBase.expressedPurchaseIntent ||
    Boolean(params.expressedPurchaseIntentThisTurn) ||
    receivedEnrollmentLink ||
    inboundBodies.some((body) =>
      /\b(?:(?:quiero|deseo|me\s+gustar[ií]a|quisiera|voy\s+a)\s+inscribirme|env[ií]ame\s+(?:el\s+)?(?:enlace|link)|env[ií]amelo|m[aá]ndamelo|p[aá]samelo|c[oó]mo\s+me\s+inscribo|list[oa]\s+para\s+inscribirme)\b/i.test(
        body,
      ),
    );

  const askedQuestions = cleanUniqueList([
    ...activeBase.askedQuestions,
    ...detectCustomerQuestions(inboundBodies),
  ]);

  const objections = cleanUniqueList([
    ...activeBase.objections,
    ...detectCustomerObjections(inboundBodies),
  ]);

  const bonusesMentionedOut = outboundForProduct.some(
    (m) =>
      !isPricePreQuestionOnly(m.body || '') &&
      ((m.body.match(/🎁/g) || []).length >= 2 || /\bbonos?\b/i.test(m.body)),
  );
  const classFormatExplainedOut = outboundForProduct.some(
    (m) =>
      /\b(?:clases?\s+grabadas?|pregrabadas?)\b/i.test(m.body) &&
      /\bzoom\b/i.test(m.body),
  );
  const certificateExplainedOut = outboundForProduct.some((m) =>
    /\bcertificado\b/i.test(m.body),
  );

  const experienceAsked =
    Boolean(activeBase.experienceAsked) ||
    outboundForProduct.some((m) => isAskingPriorExperienceQuestion(m.body || ''));

  const detectedExp = detectExperienceFromMessages({
    history: params.messages.filter((m) =>
      Number.isFinite(switchMs) ? Boolean(m.createdAt && Date.parse(m.createdAt) >= switchMs) : true,
    ),
    latestCustomerMessages: [],
    existingLevel: sanitizePriorExperience(activeBase.priorExperience, 'desconocida'),
    existingDetails: activeBase.experienceDetails,
    existingMotivation: activeBase.motivation,
  });

  const priorExperience =
    params.extractedExperienceLevel && params.extractedExperienceLevel !== 'desconocida'
      ? params.extractedExperienceLevel
      : detectedExp.level;
  const experienceDetails = detectedExp.details || activeBase.experienceDetails || '';
  const motivation =
    (params.extractedMotivation || '').trim().slice(0, 200) ||
    detectedExp.motivation ||
    activeBase.motivation ||
    '';

  const bonusesPresented =
    Boolean(activeBase.bonusesPresented) || bonusesMentionedOut || introInfoSent;

  const accessNotificationMsg = outboundForProduct.find(
    (m) => m.status === 'purchase_access_notification',
  );
  const accessNotificationSent =
    Boolean(params.accessNotificationSent) ||
    Boolean(activeBase.accessNotificationSent) ||
    Boolean(accessNotificationMsg);
  const accessNotificationSentAt =
    params.accessNotificationSentAt ||
    activeBase.accessNotificationSentAt ||
    accessNotificationMsg?.createdAt ||
    (accessNotificationSent ? now : undefined);
  const purchaseDeclared =
    Boolean(params.purchaseDeclared) ||
    Boolean(activeBase.purchaseDeclared) ||
    params.commercialStatus === 'compra_reportada' ||
    detectPurchaseReport(inboundBodies) ||
    accessNotificationSent;
  const purchaseDeclaredAt =
    params.purchaseDeclaredAt ||
    activeBase.purchaseDeclaredAt ||
    (purchaseDeclared ? accessNotificationSentAt || now : undefined);

  const receivedInfoItems = [...activeBase.receivedInfo];
  if (welcomeSent) receivedInfoItems.push('Mensaje de bienvenida');
  if (priorExperience !== 'desconocida') {
    receivedInfoItems.push(`Experiencia previa identificada: ${priorExperience}`);
  }
  if (introInfoSent) receivedInfoItems.push('Presentación general del curso y beneficios');
  if (bonusesPresented) receivedInfoItems.push('Bonos incluidos');
  if (classFormatExplainedOut) receivedInfoItems.push('Modalidad de clases (grabadas + Zoom semanal)');
  if (certificateExplainedOut) receivedInfoItems.push('Información de certificado');
  if (receivedPriceAndPromo) receivedInfoItems.push('Precio y promoción');
  if (receivedGuaranteeExplanation) receivedInfoItems.push('Explicación de garantía');
  if (receivedGuaranteeImage) receivedInfoItems.push('Imagen oficial de garantía');
  if (paymentMethodsExplained) receivedInfoItems.push('Métodos de pago / cuotas según país');
  if (receivedEnrollmentLink) receivedInfoItems.push('Enlace oficial de inscripción (Hotmart)');
  if (purchaseDeclared) receivedInfoItems.push('Compra declarada por el cliente');
  if (accessNotificationSent) receivedInfoItems.push('Notificación de acceso enviada (correo Hotmart)');

  const receivedInfo = cleanUniqueList(receivedInfoItems);

  const interactionCount = Math.max(base.interactionCount, inboundMessages.length);
  const buyingStage = detectBuyingStage({
    commercialStatus: params.commercialStatus,
    linkSent: linkSentForCurrentProduct,
    receivedEnrollmentLink,
    receivedPriceAndPromo,
    expressedPurchaseIntent,
    objections,
    askedQuestions,
    inboundMessages: inboundBodies,
    interactionCount,
  });

  const lastAssistantQuestion =
    extractLastAssistantQuestion(params.messages) || base.lastAssistantQuestion;

  const latestNonImageOutbound = [...outboundForProduct]
    .reverse()
    .find((m) => !m.status?.startsWith('image:') && m.body.trim().length > 0);

  let lastConversationPoint = activeBase.lastConversationPoint;
  if (buyingStage === 'compra_confirmada') {
    lastConversationPoint = 'Compra confirmada en el curso';
  } else if (buyingStage === 'compra_reportada' && accessNotificationSent) {
    lastConversationPoint = 'Cliente declaró su compra y recibió notificación de acceso';
  } else if (buyingStage === 'compra_reportada') {
    lastConversationPoint = 'Cliente declaró haber realizado la compra';
  } else if (receivedEnrollmentLink) {
    lastConversationPoint = 'Se envió el enlace oficial de inscripción de Hotmart';
  } else if (latestNonImageOutbound) {
    const b = latestNonImageOutbound.body;
    if (latestNonImageOutbound.status === 'welcome_message') {
      lastConversationPoint = 'Se envió bienvenida solicitando nombre y ciudad';
    } else if (isAskingPriorExperienceQuestion(b)) {
      lastConversationPoint = 'Se saludó al cliente y se preguntó su experiencia previa';
    } else if (isAskingCountryText(b)) {
      lastConversationPoint = 'Se consultó el país del cliente para orientar sobre métodos de pago o precios';
    } else if (isPricePreQuestionOnly(b)) {
      lastConversationPoint = 'Se presentó el curso y se preguntó si desea conocer el precio y promoción';
    } else if (outboundMessageQuotedActualPrice(b)) {
      lastConversationPoint = 'Se presentó el precio y promoción del curso';
    } else if (/\bcuotas\b|\bm[eé]todos?\s+de\s+pago\b/i.test(b)) {
      lastConversationPoint = 'Se explicaron las opciones de pago / cuotas según el país';
    } else if (/\bgarant[ií]a\b/i.test(b)) {
      lastConversationPoint = 'Se explicó la garantía del producto';
    } else if (latestNonImageOutbound.status === 'followup_2') {
      lastConversationPoint = 'Se envió segundo seguimiento recordando beneficios';
    } else if (latestNonImageOutbound.status === 'followup_1') {
      lastConversationPoint = 'Se envió seguimiento cercano para retomar dudas';
    } else if (latestNonImageOutbound.status === 'intro_info' || introInfoSent) {
      lastConversationPoint = 'Se presentó la información general del curso';
    } else {
      lastConversationPoint = b.replace(/\s+/g, ' ').trim().slice(0, 140);
    }
  } else if (inboundForProduct.length > 0) {
    lastConversationPoint = `Cliente escribió: "${inboundForProduct[inboundForProduct.length - 1].body.replace(/\s+/g, ' ').trim().slice(0, 100)}"`;
  }

  const lastInboundAt = inboundMessages[inboundMessages.length - 1]?.createdAt;
  const lastOutboundAt = outboundMessages[outboundMessages.length - 1]?.createdAt;
  const allInboundBodies = inboundMessages.map((m) => m.body).filter(Boolean);
  const resolvedName =
    (params.customerName || '').trim().slice(0, 120) ||
    base.name ||
    extractCustomerNameFromMessages(allInboundBodies);
  const resolvedCity =
    (params.customerCity || '').trim().slice(0, 120) ||
    (base.city || '').trim() ||
    extractCustomerCityFromMessages(allInboundBodies);
  const normalizedCountry =
    normalizeCountryValue(params.customerCountry) ||
    base.confirmedCountry ||
    extractExplicitCountryFromMessages(allInboundBodies) ||
    '';

  const effectiveCommercialStatus = params.commercialStatus || base.commercialStatus;
  let followupStatus: FollowupTrackingStatus = 'sin_seguimiento';
  if (effectiveCommercialStatus === 'compra_confirmada') {
    followupStatus = 'compra_confirmada';
  } else if (effectiveCommercialStatus === 'no_interesado') {
    followupStatus = 'opt_out';
  } else {
    const lastInboundIdx = (() => {
      for (let i = params.messages.length - 1; i >= 0; i--) {
        if (params.messages[i].direction === 'entrante') return i;
      }
      return -1;
    })();
    const trailingOutbound = params.messages
      .slice(lastInboundIdx + 1)
      .filter((m) => m.direction === 'saliente');
    if (trailingOutbound.some((m) => m.status === 'followup_2')) {
      followupStatus = 'followup_2_enviado';
    } else if (trailingOutbound.some((m) => m.status === 'followup_1')) {
      followupStatus = 'followup_1_enviado';
    } else if (params.hasPendingFollowups) {
      followupStatus = 'programado';
    } else if (
      params.messages.some(
        (m) => m.direction === 'saliente' && (m.status === 'followup_1' || m.status === 'followup_2'),
      ) ||
      base.followupStatus === 'programado' ||
      base.followupStatus === 'followup_1_enviado' ||
      base.followupStatus === 'followup_2_enviado'
    ) {
      followupStatus = 'cancelado';
    }
  }

  const salesStage = detectConsultativeSalesStage({
    commercialStatus: effectiveCommercialStatus,
    welcomeSent,
    name: resolvedName,
    city: resolvedCity,
    confirmedCountry: normalizedCountry,
    experienceAsked,
    priorExperience,
    introInfoSent,
    receivedPriceAndPromo,
    linkSent: linkSentForCurrentProduct,
    receivedEnrollmentLink,
    followupStatus,
  });

  if (effectiveProductId) {
    nextProductStates[effectiveProductId] = {
      productId: effectiveProductId,
      productName: effectiveProductName,
      buyingStage,
      salesStage,
      priorExperience,
      experienceDetails,
      experienceAsked,
      motivation,
      bonusesPresented,
      askedQuestions,
      receivedInfo,
      objections,
      receivedPriceAndPromo,
      receivedGuaranteeExplanation,
      receivedGuaranteeImage,
      receivedEnrollmentLink,
      expressedPurchaseIntent,
      paymentMethodsExplained,
      introInfoSent,
      presentationIncomplete,
      purchaseDeclared,
      purchaseDeclaredAt,
      accessNotificationSent,
      accessNotificationSentAt,
      lastConversationPoint,
      switchedAt: productSwitchAtIso,
    };
  }

  return {
    customerId: params.customerId,
    name: resolvedName,
    city: resolvedCity,
    confirmedCountry: normalizedCountry,
    interestedProductId: effectiveProductId ?? null,
    interestedProductName: effectiveProductName,
    productConfirmed:
      typeof params.productConfirmed === 'boolean'
        ? params.productConfirmed
        : productSwitched
          ? true
          : Boolean(base.productConfirmed),
    productSwitchAtIso,
    productStates: nextProductStates,
    buyingStage,
    salesStage,
    commercialStatus: effectiveCommercialStatus,
    priorExperience,
    experienceDetails,
    experienceAsked,
    motivation,
    bonusesPresented,
    followupStatus,
    askedQuestions,
    receivedInfo,
    objections,
    receivedPriceAndPromo,
    receivedGuaranteeExplanation,
    receivedGuaranteeImage,
    receivedEnrollmentLink,
    expressedPurchaseIntent,
    paymentMethodsExplained,
    welcomeSent,
    introInfoSent,
    presentationIncomplete,
    purchaseDeclared,
    purchaseDeclaredAt,
    accessNotificationSent,
    accessNotificationSentAt,
    lastConversationPoint,
    lastAssistantQuestion,
    interactionCount,
    lastCustomerMessageAt: lastInboundAt || base.lastCustomerMessageAt,
    lastAssistantMessageAt: lastOutboundAt || base.lastAssistantMessageAt,
    updatedAt: now,
  };
}

function isAskingCountryText(text: string): boolean {
  return /(?:desde\s+qu[eé]\s+pa[ií]s|en\s+qu[eé]\s+pa[ií]s|cu[aá]l\s+es\s+(?:tu|su)\s+pa[ií]s)/i.test(
    text,
  );
}
