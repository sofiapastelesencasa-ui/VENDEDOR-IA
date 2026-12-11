import type {
  BootstrapResponse,
  CommercialStatus,
  ConversationLifecycleState,
  ConversationRecord,
  CustomerMemoryRecord,
  CustomerRecord,
  InboundImageAnalysis,
  InboundImageAttachment,
  MediaPurpose,
  MediaSendRecord,
  MessageDirection,
  MessageRecord,
  MessageSenderRole,
  PlatformSettings,
  PriceFlowSetting,
  ProductMediaRecord,
  ProductPriceRecord,
  ProductSheet,
  ResolvedPriceFlow,
  ResponseTimingRecord,
  ResponseTimingStep,
  ScheduledTaskRecord,
  ScheduledTaskType,
} from '../../shared/types.ts';
import {
  COMMERCIAL_STATUS_LIST,
  DEFAULT_STYLE_GUIDE,
  MEDIA_PURPOSE_LIST,
} from '../../shared/types.ts';
import { normalizeCountryValue } from '../../shared/countries.ts';
import { getSupabaseAdmin } from './supabaseClient.ts';
import {
  adjustTimestampForQuietHours,
  normalizeHHMM,
  normalizeTimeZone,
  type QuietHoursConfig,
} from '../tasks/quietHours.ts';
import { defaultRecoveryStore } from '../ai/recoveryStore.ts';
import {
  computeConversationLifecycleState,
  computeTimeSinceLastInboundHours,
  createEmptyCustomerMemory,
  deriveCustomerMemoryFromConversation,
  sanitizeCustomerMemory,
} from '../ai/customerMemory.ts';
import {
  normalizeInboundImageCategory,
  sanitizeVisualAnalysisText,
} from '../ai/imageAnalyzer.ts';

const DEFAULT_NON_TEXT_REPLY =
  '¡Hola! Gracias por escribirnos. Por ahora solo puedo leer mensajes de texto por aquí, ¿me podrías escribir tu consulta en texto por favor?';
const DEFAULT_WAIT_MESSAGE = 'Dame un momento y te respondo enseguida.';
const DEFAULT_PRIMARY_MODEL = 'gemini-3.1-flash-lite';
const DEFAULT_FALLBACK_MODEL = '';
const DEFAULT_DEBOUNCE_SECONDS = 6;
const DEFAULT_SELLER_NAME = 'María';
const DEFAULT_INTRO_DELAY_MINUTES = 5;
const DEFAULT_FOLLOWUP_1_HOURS = 6;
const DEFAULT_FOLLOWUP_2_HOURS = 12;
const DEFAULT_FOLLOWUP_3_HOURS = 24;
const DEFAULT_FOLLOWUP_4_HOURS = 48;
const DEFAULT_MAX_FOLLOWUPS = 4;
const DEFAULT_QUIET_HOURS_START = '21:00';
const DEFAULT_QUIET_HOURS_END = '08:00';
const DEFAULT_QUIET_HOURS_TIMEZONE = 'America/Lima';
const DEFAULT_PRICE_FLOW: PriceFlowSetting = 'ask_first';
const DEFAULT_MAX_ATTEMPTS_PER_MODEL = 2;
const DEFAULT_MAX_RECOVERY_CYCLES = 4;
const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_RESPONSE_TIMINGS = 20;

let initialSeedDone = false;
let cachedActiveState: {
  activeProduct: ProductSheet;
  productPrices: ProductPriceRecord[];
  settings: PlatformSettings;
} | null = null;
let cachedRuntimeCatalog: {
  activeProduct: ProductSheet;
  allProducts: ProductSheet[];
  activeCatalog: ProductSheet[];
  allPrices: ProductPriceRecord[];
  settings: PlatformSettings;
} | null = null;
let cachedResponseTimings: ResponseTimingRecord[] | null = null;
let conversationsHasPriceFlowColumn: boolean | null = null;
let cachedFallbackPriceFlows: Record<string, ResolvedPriceFlow> | null = null;

export interface ConversationLifecycleMeta {
  closedTemporarily: boolean;
  closedAt: string | null;
  reactivatedAt: string | null;
  pausedByTempClosure?: boolean;
}

let cachedCustomerMemories: Record<string, CustomerMemoryRecord> | null = null;
let cachedLifecycleStates: Record<string, ConversationLifecycleMeta> | null = null;
let cachedInboundImages: Record<string, InboundImageAttachment> | null = null;
let activeSimulatorMemoryConversationId: string | null = null;

function isSimulatorCustomerRow(cust?: Pick<CustomerRow, 'source' | 'phone'> | null): boolean {
  if (!cust) return false;
  return (cust.source || '').toLowerCase() === 'simulator' || cust.phone === 'SIMULADOR';
}

export function deriveScopedCustomerMemory(params: {
  isSimulator: boolean;
  isLatestSimulatorConversation?: boolean;
  conversationId: string;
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
  hasPendingFollowups?: boolean;
  messages: MessageRecord[];
  mediaSends?: MediaSendRecord[];
  productMedia?: ProductMediaRecord[];
  expressedPurchaseIntentThisTurn?: boolean;
  presentationIncomplete?: boolean;
  purchaseDeclared?: boolean;
  purchaseDeclaredAt?: string;
  accessNotificationSent?: boolean;
  accessNotificationSentAt?: string;
}): CustomerMemoryRecord {
  if (params.isSimulator) {
    const isLatest = params.isLatestSimulatorConversation !== false;
    if (isLatest) {
      activeSimulatorMemoryConversationId = params.conversationId;
    }

    if (params.messages.length === 0) {
      return createEmptyCustomerMemory({
        customerId: params.customerId,
        name: params.customerName,
        city: params.customerCity,
        confirmedCountry: params.customerCountry,
        interestedProductId: params.productId,
        interestedProductName: params.productName,
        productConfirmed: params.productConfirmed,
        commercialStatus: params.commercialStatus,
      });
    }

    const sameSessionMemory =
      activeSimulatorMemoryConversationId === params.conversationId
        ? params.existingMemory || null
        : null;

    return deriveCustomerMemoryFromConversation({
      existingMemory: sameSessionMemory,
      customerId: params.customerId,
      customerName: params.customerName,
      customerCity: params.customerCity,
      customerCountry: params.customerCountry,
      productId: params.productId,
      productName: params.productName,
      productConfirmed: params.productConfirmed,
      commercialStatus: params.commercialStatus,
      linkSent: params.linkSent,
      hasPendingFollowups: params.hasPendingFollowups,
      messages: params.messages,
      mediaSends: params.mediaSends,
      productMedia: params.productMedia,
      expressedPurchaseIntentThisTurn: params.expressedPurchaseIntentThisTurn,
      presentationIncomplete: params.presentationIncomplete,
      purchaseDeclared: params.purchaseDeclared,
      purchaseDeclaredAt: params.purchaseDeclaredAt,
      accessNotificationSent: params.accessNotificationSent,
      accessNotificationSentAt: params.accessNotificationSentAt,
    });
  }

  return deriveCustomerMemoryFromConversation({
    existingMemory: params.existingMemory || null,
    customerId: params.customerId,
    customerName: params.customerName,
    customerCity: params.customerCity,
    customerCountry: params.customerCountry,
    productId: params.productId,
    productName: params.productName,
    productConfirmed: params.productConfirmed,
    commercialStatus: params.commercialStatus,
    linkSent: params.linkSent,
    hasPendingFollowups: params.hasPendingFollowups,
    messages: params.messages,
    mediaSends: params.mediaSends,
    productMedia: params.productMedia,
    expressedPurchaseIntentThisTurn: params.expressedPurchaseIntentThisTurn,
    presentationIncomplete: params.presentationIncomplete,
    purchaseDeclared: params.purchaseDeclared,
    purchaseDeclaredAt: params.purchaseDeclaredAt,
    accessNotificationSent: params.accessNotificationSent,
    accessNotificationSentAt: params.accessNotificationSentAt,
  });
}

export function needsConversationsPriceFlowColumnSql(): boolean {
  return conversationsHasPriceFlowColumn === false;
}

export function sanitizePriceFlowSetting(raw: unknown): PriceFlowSetting {
  if (raw === 'direct' || raw === 'alternar' || raw === 'ask_first') {
    return raw;
  }
  return DEFAULT_PRICE_FLOW;
}

export function sanitizeResolvedPriceFlow(raw: unknown): ResolvedPriceFlow | null {
  if (raw === 'ask_first' || raw === 'direct') {
    return raw;
  }
  return null;
}

export function resolvePriceFlowForNewConversation(setting: PriceFlowSetting): ResolvedPriceFlow {
  if (setting === 'direct') return 'direct';
  if (setting === 'alternar') {
    return Math.random() < 0.5 ? 'ask_first' : 'direct';
  }
  return 'ask_first';
}

function isMissingPriceFlowColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const msg = (err.message || '').toLowerCase();
  return (
    (err.code === '42703' || err.code === 'PGRST204' || msg.includes('schema cache') || msg.includes('column')) &&
    msg.includes('price_flow')
  );
}

async function saveFallbackConversationPriceFlow(
  conversationId: string,
  priceFlow: ResolvedPriceFlow,
): Promise<void> {
  const next = { ...(cachedFallbackPriceFlows || {}), [conversationId]: priceFlow };
  cachedFallbackPriceFlows = next;
  const db = getSupabaseAdmin();
  if (!db) return;
  try {
    await db.from('settings').upsert(
      {
        key: 'conversation_price_flows',
        value: next,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' },
    );
  } catch {
    // Best-effort fallback persistence
  }
}

function parseFallbackPriceFlowsFromRows(rows: SettingRow[]): Record<string, ResolvedPriceFlow> {
  const row = rows.find((r) => r.key === 'conversation_price_flows');
  if (!row) return {};
  let raw: unknown = row.value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, ResolvedPriceFlow> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const resolved = sanitizeResolvedPriceFlow(v);
    if (resolved) result[k] = resolved;
  }
  return result;
}

function parseCustomerMemoriesFromRows(rows: SettingRow[]): Record<string, CustomerMemoryRecord> {
  const row = rows.find((r) => r.key === 'customer_memories');
  if (!row) return {};
  let raw: unknown = row.value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, CustomerMemoryRecord> = {};
  for (const [customerId, entry] of Object.entries(raw as Record<string, unknown>)) {
    const clean = sanitizeCustomerMemory(entry, customerId);
    if (clean) {
      result[customerId] = clean;
    }
  }
  return result;
}

function parseLifecycleStatesFromRows(rows: SettingRow[]): Record<string, ConversationLifecycleMeta> {
  const row = rows.find((r) => r.key === 'conversation_lifecycle_states');
  if (!row) return {};
  let raw: unknown = row.value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, ConversationLifecycleMeta> = {};
  for (const [convId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    result[convId] = {
      closedTemporarily: Boolean(obj.closedTemporarily),
      closedAt: typeof obj.closedAt === 'string' && obj.closedAt.trim() ? obj.closedAt : null,
      reactivatedAt:
        typeof obj.reactivatedAt === 'string' && obj.reactivatedAt.trim() ? obj.reactivatedAt : null,
      pausedByTempClosure: Boolean(obj.pausedByTempClosure),
    };
  }
  return result;
}

function sanitizeInboundImageForCache(raw: unknown): InboundImageAttachment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const mimeType =
    typeof obj.mimeType === 'string' && obj.mimeType.trim()
      ? obj.mimeType.trim().toLowerCase()
      : 'image/jpeg';
  const imageUrl = typeof obj.imageUrl === 'string' ? obj.imageUrl.trim() : undefined;
  const waMediaId = typeof obj.waMediaId === 'string' ? obj.waMediaId.trim() : undefined;
  const fileName = typeof obj.fileName === 'string' ? obj.fileName.trim().slice(0, 140) : undefined;
  const caption = typeof obj.caption === 'string' ? obj.caption.trim().slice(0, 1000) : undefined;
  const downloadError =
    typeof obj.downloadError === 'string' ? obj.downloadError.trim().slice(0, 260) : undefined;

  let analysis: InboundImageAnalysis | undefined;
  if (obj.analysis && typeof obj.analysis === 'object' && !Array.isArray(obj.analysis)) {
    const a = obj.analysis as Record<string, unknown>;
    const summary = sanitizeVisualAnalysisText(String(a.summary || ''));
    if (summary || a.category) {
      analysis = {
        category: normalizeInboundImageCategory(a.category),
        isClear: typeof a.isClear === 'boolean' ? a.isClear : true,
        isPaymentReceipt: Boolean(a.isPaymentReceipt),
        relatedProductId:
          typeof a.relatedProductId === 'string' ? a.relatedProductId.trim() : null,
        relatedProductName:
          typeof a.relatedProductName === 'string'
            ? a.relatedProductName.trim().slice(0, 180)
            : undefined,
        summary: summary || 'Imagen analizada.',
        analyzedAt: typeof a.analyzedAt === 'string' ? a.analyzedAt : undefined,
      };
    }
  }

  return {
    ...(imageUrl ? { imageUrl } : {}),
    mimeType,
    ...(waMediaId ? { waMediaId } : {}),
    ...(fileName ? { fileName } : {}),
    ...(caption ? { caption } : {}),
    ...(downloadError ? { downloadError } : {}),
    ...(analysis ? { analysis } : {}),
  };
}

function parseInboundImagesFromRows(rows: SettingRow[]): Record<string, InboundImageAttachment> {
  const row = rows.find((r) => r.key === 'inbound_customer_images');
  if (!row) return {};
  let raw: unknown = row.value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, InboundImageAttachment> = {};
  for (const [msgId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!msgId) continue;
    const clean = sanitizeInboundImageForCache(entry);
    if (clean) {
      result[msgId] = clean;
    }
  }
  return result;
}

async function ensureMemoryAndLifecycleCacheLoaded(forceRefresh = false): Promise<void> {
  if (
    !forceRefresh &&
    cachedCustomerMemories !== null &&
    cachedLifecycleStates !== null &&
    cachedInboundImages !== null
  ) {
    return;
  }
  const db = getSupabaseAdmin();
  if (!db) {
    if (cachedCustomerMemories === null) cachedCustomerMemories = {};
    if (cachedLifecycleStates === null) cachedLifecycleStates = {};
    if (cachedInboundImages === null) cachedInboundImages = {};
    return;
  }
  try {
    const { data, error } = await db
      .from('settings')
      .select('key, value')
      .in('key', ['customer_memories', 'conversation_lifecycle_states', 'inbound_customer_images']);
    if (error) {
      throwMappedDbError(error, 'Error leyendo memoria y estados desde settings');
    }
    const rows = (data as SettingRow[] | null) || [];
    if (forceRefresh || cachedCustomerMemories === null) {
      const dbMem = parseCustomerMemoriesFromRows(rows);
      cachedCustomerMemories = {
        ...dbMem,
        ...(cachedCustomerMemories || {}),
      };
    }
    if (forceRefresh || cachedLifecycleStates === null) {
      cachedLifecycleStates = parseLifecycleStatesFromRows(rows);
    }
    if (forceRefresh || cachedInboundImages === null) {
      const dbImgs = parseInboundImagesFromRows(rows);
      cachedInboundImages = {
        ...dbImgs,
        ...(cachedInboundImages || {}),
      };
    }
  } catch (err) {
    if (cachedCustomerMemories === null) cachedCustomerMemories = {};
    if (cachedLifecycleStates === null) cachedLifecycleStates = {};
    if (cachedInboundImages === null) cachedInboundImages = {};
    if (forceRefresh) {
      throw err;
    }
  }
}

async function persistInboundImagesCache(): Promise<void> {
  const db = getSupabaseAdmin();
  if (!db || !cachedInboundImages) return;
  try {
    const entries = Object.entries(cachedInboundImages);
    if (entries.length > 250) {
      cachedInboundImages = Object.fromEntries(entries.slice(-250));
    }
    const { error } = await db.from('settings').upsert(
      {
        key: 'inbound_customer_images',
        value: cachedInboundImages,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' },
    );
    if (error) {
      console.error('Error guardando inbound_customer_images en settings:', error);
    }
  } catch (err) {
    console.error('Error guardando inbound_customer_images en settings:', err);
  }
}

async function persistCustomerMemoriesCache(): Promise<void> {
  const db = getSupabaseAdmin();
  if (!db || !cachedCustomerMemories) return;
  try {
    const { error } = await db.from('settings').upsert(
      {
        key: 'customer_memories',
        value: cachedCustomerMemories,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' },
    );
    if (error) {
      console.error('Error guardando customer_memories en settings:', error);
    }
  } catch (err) {
    console.error('Error guardando customer_memories en settings:', err);
  }
}

async function persistLifecycleStatesCache(options?: { throwOnError?: boolean }): Promise<void> {
  const db = getSupabaseAdmin();
  if (!db || !cachedLifecycleStates) return;
  try {
    const { error } = await db.from('settings').upsert(
      {
        key: 'conversation_lifecycle_states',
        value: cachedLifecycleStates,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' },
    );
    if (error) {
      if (options?.throwOnError) {
        throwMappedDbError(error, 'Error guardando estado de conversación en Supabase');
      }
      console.error('Error guardando conversation_lifecycle_states en settings:', error);
    }
  } catch (err) {
    if (options?.throwOnError) {
      throw err;
    }
    console.error('Error guardando conversation_lifecycle_states en settings:', err);
  }
}

export async function getCustomerMemory(customerId: string): Promise<CustomerMemoryRecord | null> {
  await ensureMemoryAndLifecycleCacheLoaded();
  return cachedCustomerMemories?.[customerId] || null;
}

export function invalidateActiveCache(): void {
  cachedActiveState = null;
  cachedRuntimeCatalog = null;
}

export function computeSlowestStep(timings: {
  debounceMs: number;
  dbReadMs: number;
  geminiMs: number;
  validatorMs: number;
  retryWaitMs: number;
  whatsappSendMs: number;
}): ResponseTimingStep {
  const candidates: Array<{ step: ResponseTimingStep; ms: number }> = [
    { step: 'gemini', ms: timings.geminiMs },
    { step: 'debounce', ms: timings.debounceMs },
    { step: 'dbRead', ms: timings.dbReadMs },
    { step: 'whatsappSend', ms: timings.whatsappSendMs },
    { step: 'retries', ms: timings.retryWaitMs },
    { step: 'validator', ms: timings.validatorMs },
  ];
  let best = candidates[0];
  for (const item of candidates) {
    if (item.ms > best.ms) {
      best = item;
    }
  }
  return best.step;
}
const DEFAULT_WELCOME_MESSAGE = `HOLA 👋🏻, GRACIAS POR COMUNICARTE. 💕

Soy el asistente virtual de María Gutiérrez 🤝

Antes de continuar, cuéntame:

▪️ ¿Cuál es tu nombre?
▪️ ¿Desde qué ciudad nos escribes?

Con gusto te brindaré toda la información. 😊`;

export class DatabasePendingConfigError extends Error {
  public readonly pendingConfig = true;
  constructor(
    message = 'Configuración pendiente: faltan SUPABASE_URL y/o SUPABASE_SERVICE_ROLE_KEY en Secrets.',
  ) {
    super(message);
    this.name = 'DatabasePendingConfigError';
  }
}

function throwMappedDbError(err: { code?: string; message?: string }, context: string): never {
  const msg = err.message || 'Error desconocido en Supabase';
  if (err.code === '42501' || /permission denied/i.test(msg)) {
    throw new DatabasePendingConfigError(
      `Permisos pendientes en Supabase para ${context}: ejecuta los comandos GRANT para service_role en el SQL Editor de Supabase.`,
    );
  }
  throw new Error(`${context}: ${msg}`);
}

function requireDb() {
  const db = getSupabaseAdmin();
  if (!db) {
    throw new DatabasePendingConfigError();
  }
  return db;
}

interface ProductRow {
  id: string;
  name: string;
  description: string | null;
  price: number | string | null;
  previous_price: number | string | null;
  currency: string | null;
  benefits: unknown;
  features: unknown;
  course_content: string | null;
  modules: unknown;
  bonuses: unknown;
  guarantee: string | null;
  target_audience: string | null;
  faq: unknown;
  objections: unknown;
  testimonials: unknown;
  active_promotions: string | null;
  affiliate_link: string | null;
  extra_info: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

interface CustomerRow {
  id: string;
  phone: string;
  name: string | null;
  city: string | null;
  country: string | null;
  commercial_status: string;
  interested_product_id: string | null;
  ai_active: boolean;
  opt_out: boolean;
  internal_notes: string | null;
  source: string | null;
  last_message_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ConversationRow {
  id: string;
  customer_id: string;
  product_id: string | null;
  link_sent: boolean;
  link_sent_at: string | null;
  needs_human: boolean;
  price_flow?: string | null;
  last_customer_message_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  customer_id: string;
  direction: string;
  sender: string;
  body: string | null;
  wa_message_id: string | null;
  status: string | null;
  created_at: string;
}

interface SettingRow {
  key: string;
  value: unknown;
  updated_at: string;
}

interface ScheduledTaskRow {
  id: string;
  customer_id: string;
  conversation_id: string;
  task_type: string;
  run_at: string;
  status: string;
  attempts: number | null;
}

interface ProductMediaRow {
  id: string;
  product_id: string;
  purpose: string;
  title: string | null;
  image_url: string | null;
  caption: string | null;
  when_to_send: string | null;
  is_active: boolean;
  sort_order: number | null;
}

interface MediaSendRow {
  customer_id: string;
  media_id: string;
  sent_at: string;
}

interface ProductPriceRow {
  id?: string | null;
  product_id: string;
  country_code: string;
  country_name: string | null;
  currency: string | null;
  amount: number | string | null;
  display_text: string | null;
  verified_at: string | null;
}

function mapProductPrice(r: ProductPriceRow): ProductPriceRecord {
  const code = (r.country_code || '').trim().toUpperCase();
  return {
    id: r.id ? String(r.id) : `${r.product_id}:${code}`,
    productId: r.product_id,
    countryCode: code,
    countryName: (r.country_name || '').trim(),
    currency: (r.currency || '').trim().toUpperCase(),
    amount: parseNullableNumber(r.amount),
    displayText: (r.display_text || '').trim(),
    verifiedAt: r.verified_at || new Date().toISOString(),
  };
}

function sanitizeMediaPurpose(raw: string | null | undefined): MediaPurpose {
  const clean = (raw || '').trim();
  if ((MEDIA_PURPOSE_LIST as string[]).includes(clean)) {
    return clean as MediaPurpose;
  }
  return 'otro';
}

function mapProductMedia(r: ProductMediaRow): ProductMediaRecord {
  return {
    id: r.id,
    productId: r.product_id,
    purpose: sanitizeMediaPurpose(r.purpose),
    title: r.title || '',
    imageUrl: r.image_url || '',
    caption: r.caption || '',
    whenToSend: r.when_to_send || '',
    isActive: Boolean(r.is_active),
    sortOrder: typeof r.sort_order === 'number' && Number.isFinite(r.sort_order) ? r.sort_order : 0,
  };
}

function mapMediaSend(r: MediaSendRow): MediaSendRecord {
  return {
    customerId: r.customer_id,
    mediaId: r.media_id,
    sentAt: r.sent_at,
  };
}

function mapScheduledTask(r: ScheduledTaskRow): ScheduledTaskRecord {
  const rawType = (r.task_type || '').trim();
  const taskType: ScheduledTaskType =
    rawType === 'followup_1' ||
    rawType === 'followup_2' ||
    rawType === 'followup_3' ||
    rawType === 'followup_4' ||
    rawType === 'ai_recovery'
      ? rawType
      : 'intro_info';
  return {
    id: r.id,
    customerId: r.customer_id,
    conversationId: r.conversation_id,
    taskType,
    runAt: r.run_at,
    status: r.status || 'pending',
    attempts: typeof r.attempts === 'number' && Number.isFinite(r.attempts) ? r.attempts : 0,
  };
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          if (obj.question && obj.answer) {
            return `${String(obj.question)} -> ${String(obj.answer)}`;
          }
          if (obj.objection && obj.response) {
            return `${String(obj.objection)} -> ${String(obj.response)}`;
          }
          if (obj.title && obj.description) {
            return `${String(obj.title)}: ${String(obj.description)}`;
          }
          if (obj.name) return String(obj.name);
          return JSON.stringify(item);
        }
        return item == null ? '' : String(item).trim();
      })
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) return parseJsonStringArray(parsed);
      } catch {
        // Fall back to newline split
      }
    }
    return trimmed
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function parseNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const num = typeof val === 'number' ? val : Number(String(val).replace(',', '.').trim());
  return Number.isFinite(num) ? num : null;
}

function sanitizeCommercialStatus(raw: string | null | undefined): CommercialStatus {
  if (raw && (COMMERCIAL_STATUS_LIST as string[]).includes(raw)) {
    return raw as CommercialStatus;
  }
  return 'nuevo_contacto';
}

function normalizeDirection(raw: string): MessageDirection {
  const v = (raw || '').toLowerCase().trim();
  if (v === 'inbound' || v === 'entrante' || v === 'in') return 'entrante';
  return 'saliente';
}

function normalizeSender(raw: string, direction: MessageDirection): MessageSenderRole {
  const v = (raw || '').toLowerCase().trim();
  if (v === 'customer' || v === 'cliente' || v === 'user') return 'cliente';
  if (v === 'human' || v === 'humano' || v === 'agent' || v === 'admin') return 'humano';
  if (v === 'ai' || v === 'ia' || v === 'bot' || v === 'assistant') return 'ia';
  return direction === 'entrante' ? 'cliente' : 'ia';
}

function mapProduct(r: ProductRow): ProductSheet {
  return {
    id: r.id,
    name: r.name,
    isActive: Boolean(r.is_active),
    description: r.description || '',
    price: parseNullableNumber(r.price),
    previousPrice: parseNullableNumber(r.previous_price),
    currency: r.currency || '',
    benefits: parseJsonStringArray(r.benefits),
    features: parseJsonStringArray(r.features),
    courseContent: r.course_content || '',
    modules: parseJsonStringArray(r.modules),
    bonuses: parseJsonStringArray(r.bonuses),
    guarantee: r.guarantee || '',
    targetAudience: r.target_audience || '',
    faq: parseJsonStringArray(r.faq),
    objections: parseJsonStringArray(r.objections),
    testimonials: parseJsonStringArray(r.testimonials),
    activePromotions: r.active_promotions || '',
    affiliateLink: r.affiliate_link || '',
    extraInfo: r.extra_info || '',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapCustomer(r: CustomerRow, memory?: CustomerMemoryRecord | null): CustomerRecord {
  return {
    id: r.id,
    phone: r.phone,
    name: r.name || '',
    city: r.city || '',
    country: r.country || '',
    commercialStatus: sanitizeCommercialStatus(r.commercial_status),
    interestedProductId: r.interested_product_id,
    aiActive: Boolean(r.ai_active),
    optOut: Boolean(r.opt_out),
    internalNotes: r.internal_notes || '',
    source: r.source || 'whatsapp',
    lastMessageAt: r.last_message_at || undefined,
    memory: memory || cachedCustomerMemories?.[r.id] || undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapMessage(r: MessageRow): MessageRecord {
  const direction = normalizeDirection(r.direction);
  const inboundImage = cachedInboundImages?.[r.id];
  return {
    id: r.id,
    conversationId: r.conversation_id,
    customerId: r.customer_id,
    direction,
    body: r.body || '',
    waMessageId: r.wa_message_id || undefined,
    sender: normalizeSender(r.sender, direction),
    status: r.status || undefined,
    ...(inboundImage ? { inboundImage } : {}),
    createdAt: r.created_at,
  };
}

function buildConversationRecord(
  conv: ConversationRow,
  customer: CustomerRow | undefined,
  convMessages: MessageRow[],
  options?: {
    hasPendingFollowups?: boolean;
    customerMemory?: CustomerMemoryRecord | null;
    lifecycleMeta?: ConversationLifecycleMeta | null;
  },
): ConversationRecord {
  const lastMsg = convMessages[convMessages.length - 1];
  const waitNoticeSent = convMessages.some((m) => m.status === 'fallback_wait_notice');
  const memory = options?.customerMemory || cachedCustomerMemories?.[conv.customer_id] || null;
  const phone = customer?.phone || '';
  const source = (customer?.source || '').toLowerCase();
  const isSimulator = source === 'simulator' || phone === 'SIMULADOR';
  const hasOutboundMessage = convMessages.some(
    (m) => m.status === 'welcome_message' || normalizeDirection(m.direction) === 'saliente',
  );
  const welcomeSent = isSimulator
    ? hasOutboundMessage || (convMessages.length > 0 && Boolean(memory?.welcomeSent))
    : Boolean(memory?.welcomeSent) || hasOutboundMessage;
  const commercialStatus = sanitizeCommercialStatus(customer?.commercial_status);
  const lifecycleMeta = options?.lifecycleMeta || cachedLifecycleStates?.[conv.id] || null;
  const lifecycleState: ConversationLifecycleState = computeConversationLifecycleState({
    commercialStatus,
    isClosedTemporarily: Boolean(lifecycleMeta?.closedTemporarily),
    hasPendingFollowups: options?.hasPendingFollowups,
  });

  const resolvedPriceFlow: ResolvedPriceFlow =
    sanitizeResolvedPriceFlow(conv.price_flow) ||
    cachedFallbackPriceFlows?.[conv.id] ||
    (convMessages.some((m) =>
      /quieres\s+que\s+te\s+cuente\s+cu[aá]nto\s+cuesta/i.test(m.body || ''),
    )
      ? 'ask_first'
      : convMessages.length > 0
        ? 'direct'
        : 'ask_first');

  return {
    id: conv.id,
    customerId: conv.customer_id,
    phone,
    customerName: customer?.name || '',
    customerCity: customer?.city || '',
    customerCountry: customer?.country || '',
    productId: conv.product_id,
    commercialStatus,
    lifecycleState,
    closedAt: lifecycleMeta?.closedAt || undefined,
    reactivatedAt: lifecycleMeta?.reactivatedAt || undefined,
    customerMemory: memory || undefined,
    aiActive: customer ? Boolean(customer.ai_active) : true,
    optOut: customer ? Boolean(customer.opt_out) : false,
    linkSent: Boolean(conv.link_sent),
    linkSentAt: conv.link_sent_at || undefined,
    needsHuman: Boolean(conv.needs_human),
    humanReason: customer?.internal_notes || '',
    waitNoticeSent,
    welcomeSent,
    priceFlow: resolvedPriceFlow,
    lastMessagePreview: lastMsg?.body || '',
    isSimulator,
    lastCustomerMessageAt: conv.last_customer_message_at || undefined,
    createdAt: conv.created_at,
    updatedAt: conv.updated_at,
  };
}

function settingsRowsToObject(rows: SettingRow[], fallbackProductId: string | null): PlatformSettings {
  const map = new Map<string, unknown>();
  for (const row of rows) {
    map.set(row.key, row.value);
  }

  const platformObj =
    map.get('platform') && typeof map.get('platform') === 'object'
      ? (map.get('platform') as Record<string, unknown>)
      : {};

  const getVal = (key: string) => (map.has(key) ? map.get(key) : platformObj[key]);

  const rawDebounce = Number(getVal('debounce_seconds'));
  const debounceSeconds =
    Number.isFinite(rawDebounce) && rawDebounce >= 1 && rawDebounce <= 30
      ? Math.round(rawDebounce)
      : DEFAULT_DEBOUNCE_SECONDS;

  const rawIntroDelay = Number(getVal('intro_delay_minutes'));
  const introDelayMinutes =
    Number.isFinite(rawIntroDelay) && rawIntroDelay >= 1 && rawIntroDelay <= 1440
      ? Math.round(rawIntroDelay)
      : DEFAULT_INTRO_DELAY_MINUTES;

  const rawFollowup1 = Number(getVal('followup_1_hours'));
  const followup1Hours =
    Number.isFinite(rawFollowup1) && rawFollowup1 >= 0.1 && rawFollowup1 <= 168
      ? Number(rawFollowup1.toFixed(2))
      : DEFAULT_FOLLOWUP_1_HOURS;

  const rawFollowup2 = Number(getVal('followup_2_hours'));
  const followup2Hours =
    Number.isFinite(rawFollowup2) && rawFollowup2 >= 0.1 && rawFollowup2 <= 168
      ? Number(rawFollowup2.toFixed(2))
      : DEFAULT_FOLLOWUP_2_HOURS;

  const rawFollowup3 = Number(getVal('followup_3_hours'));
  const followup3Hours =
    Number.isFinite(rawFollowup3) && rawFollowup3 >= 0.1 && rawFollowup3 <= 168
      ? Number(rawFollowup3.toFixed(2))
      : DEFAULT_FOLLOWUP_3_HOURS;

  const rawFollowup4 = Number(getVal('followup_4_hours'));
  const followup4Hours =
    Number.isFinite(rawFollowup4) && rawFollowup4 >= 0.1 && rawFollowup4 <= 168
      ? Number(rawFollowup4.toFixed(2))
      : DEFAULT_FOLLOWUP_4_HOURS;

  const rawMaxFollowups = Number(getVal('max_followups'));
  const maxFollowups =
    Number.isFinite(rawMaxFollowups) && rawMaxFollowups >= 0 && rawMaxFollowups <= 4
      ? Math.round(rawMaxFollowups)
      : DEFAULT_MAX_FOLLOWUPS;

  const rawQuietStart = getVal('quiet_hours_start');
  const quietHoursStart = normalizeHHMM(
    typeof rawQuietStart === 'string' ? rawQuietStart : undefined,
    DEFAULT_QUIET_HOURS_START,
  );

  const rawQuietEnd = getVal('quiet_hours_end');
  const quietHoursEnd = normalizeHHMM(
    typeof rawQuietEnd === 'string' ? rawQuietEnd : undefined,
    DEFAULT_QUIET_HOURS_END,
  );

  const rawQuietTz = getVal('quiet_hours_timezone');
  const quietHoursTimezone = normalizeTimeZone(
    typeof rawQuietTz === 'string' ? rawQuietTz : undefined,
    DEFAULT_QUIET_HOURS_TIMEZONE,
  );

  const rawActiveProductId = getVal('active_product_id');
  const activeProductId =
    typeof rawActiveProductId === 'string' && rawActiveProductId.trim()
      ? rawActiveProductId.trim()
      : fallbackProductId;

  const rawNonText = getVal('auto_reply_non_text_message');
  const autoReplyNonTextMessage =
    typeof rawNonText === 'string' && rawNonText.trim() ? rawNonText : DEFAULT_NON_TEXT_REPLY;

  const primaryGeminiModel = DEFAULT_PRIMARY_MODEL;
  const fallbackGeminiModel = DEFAULT_FALLBACK_MODEL;

  const rawSendWait = getVal('send_fallback_wait_message');
  const sendFallbackWaitMessage = typeof rawSendWait === 'boolean' ? rawSendWait : true;

  const rawWaitMsg = getVal('fallback_wait_message');
  const fallbackWaitMessage =
    typeof rawWaitMsg === 'string' && rawWaitMsg.trim() ? rawWaitMsg : DEFAULT_WAIT_MESSAGE;

  const rawWelcome = getVal('welcome_message');
  const welcomeMessage =
    typeof rawWelcome === 'string' && rawWelcome.trim() ? rawWelcome : DEFAULT_WELCOME_MESSAGE;

  const rawSellerName = getVal('seller_name');
  const sellerName =
    typeof rawSellerName === 'string' && rawSellerName.trim()
      ? rawSellerName.trim()
      : DEFAULT_SELLER_NAME;

  const rawStyleGuide = getVal('style_guide');
  const styleGuide =
    typeof rawStyleGuide === 'string' && rawStyleGuide.trim()
      ? rawStyleGuide.trim()
      : DEFAULT_STYLE_GUIDE;

  const priceFlow = sanitizePriceFlowSetting(getVal('price_flow'));

  const rawMaxAttemptsPerModel = Number(getVal('max_attempts_per_model'));
  const maxAttemptsPerModel =
    Number.isFinite(rawMaxAttemptsPerModel) &&
    rawMaxAttemptsPerModel >= 1 &&
    rawMaxAttemptsPerModel <= 5
      ? Math.round(rawMaxAttemptsPerModel)
      : DEFAULT_MAX_ATTEMPTS_PER_MODEL;

  const rawMaxRecoveryCycles = Number(getVal('max_recovery_cycles'));
  const maxRecoveryCycles =
    Number.isFinite(rawMaxRecoveryCycles) &&
    rawMaxRecoveryCycles >= 1 &&
    rawMaxRecoveryCycles <= 10
      ? Math.round(rawMaxRecoveryCycles)
      : DEFAULT_MAX_RECOVERY_CYCLES;

  return {
    debounceSeconds,
    introDelayMinutes,
    followup1Hours,
    followup2Hours,
    followup3Hours,
    followup4Hours,
    maxFollowups,
    quietHoursStart,
    quietHoursEnd,
    quietHoursTimezone,
    activeProductId,
    autoReplyNonTextMessage,
    primaryGeminiModel,
    fallbackGeminiModel,
    sendFallbackWaitMessage,
    fallbackWaitMessage,
    welcomeMessage,
    sellerName,
    styleGuide,
    priceFlow,
    maxAttemptsPerModel,
    maxRecoveryCycles,
  };
}

function parseResponseTimingsFromRows(rows: SettingRow[]): ResponseTimingRecord[] {
  const row = rows.find((r) => r.key === 'response_timings');
  if (!row) return [];
  let rawList: unknown = row.value;
  if (typeof rawList === 'string') {
    try {
      rawList = JSON.parse(rawList);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((item): item is ResponseTimingRecord => Boolean(item && typeof item === 'object' && 'id' in item))
    .slice(0, MAX_RESPONSE_TIMINGS);
}

export function getCachedResponseTimings(): ResponseTimingRecord[] {
  return cachedResponseTimings ? [...cachedResponseTimings] : [];
}

export function recordResponseTiming(
  entry: Omit<ResponseTimingRecord, 'id' | 'createdAt' | 'slowestStep' | 'exceeded20s'>,
): ResponseTimingRecord {
  const fullEntry: ResponseTimingRecord = {
    ...entry,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: new Date().toISOString(),
    slowestStep: computeSlowestStep(entry),
    exceeded20s: entry.totalMs > 20_000,
  };

  const next = [fullEntry, ...(cachedResponseTimings || [])].slice(0, MAX_RESPONSE_TIMINGS);
  cachedResponseTimings = next;

  const db = getSupabaseAdmin();
  if (db) {
    void db
      .from('settings')
      .upsert(
        {
          key: 'response_timings',
          value: next,
          updated_at: fullEntry.createdAt,
        },
        { onConflict: 'key' },
      )
      .then(
        () => undefined,
        () => undefined,
      );
  }

  return fullEntry;
}

type MessageDialectMode = 'es' | 'mixed_ai' | 'en';
let cachedMessageDialect: MessageDialectMode = 'es';

async function insertMessageRowAdaptive(params: {
  conversationId: string;
  customerId: string;
  direction: MessageDirection;
  sender: MessageSenderRole;
  body: string;
  waMessageId?: string;
  status?: string;
  createdAtIso?: string;
}): Promise<MessageRow> {
  const db = requireDb();

  const makePayload = (dialect: MessageDialectMode) => {
    const dir =
      dialect === 'en'
        ? params.direction === 'entrante'
          ? 'inbound'
          : 'outbound'
        : params.direction;

    const snd =
      dialect === 'es'
        ? params.sender
        : params.sender === 'cliente'
          ? dialect === 'mixed_ai'
            ? 'cliente'
            : 'customer'
          : params.sender === 'humano'
            ? dialect === 'mixed_ai'
              ? 'humano'
              : 'human'
            : 'ai';

    return {
      conversation_id: params.conversationId,
      customer_id: params.customerId,
      direction: dir,
      sender: snd,
      body: params.body.slice(0, 4000),
      wa_message_id: params.waMessageId ? params.waMessageId.slice(0, 200) : null,
      status: params.status || null,
      ...(params.createdAtIso ? { created_at: params.createdAtIso } : {}),
    };
  };

  const modes: MessageDialectMode[] = [
    cachedMessageDialect,
    ...(['es', 'mixed_ai', 'en'] as MessageDialectMode[]).filter((m) => m !== cachedMessageDialect),
  ];

  let lastErr: { code?: string; message?: string } | null = null;
  for (const mode of modes) {
    const attempt = await db
      .from('messages')
      .insert(makePayload(mode))
      .select('*')
      .single();

    if (!attempt.error) {
      cachedMessageDialect = mode;
      return attempt.data as MessageRow;
    }

    lastErr = attempt.error;
    if (attempt.error.code !== '23514') {
      throwMappedDbError(attempt.error, 'Error insertando mensaje en messages');
    }
  }

  throwMappedDbError(lastErr || { message: 'CHECK constraint violation' }, 'Error insertando mensaje en messages');
}

export async function ensureInitialSeed(): Promise<void> {
  if (initialSeedDone) return;
  const db = requireDb();

  const { data: existingProducts, error: prodErr } = await db
    .from('products')
    .select('id, is_active')
    .limit(10);

  if (prodErr) {
    throwMappedDbError(prodErr, 'Error consultando tabla products');
  }

  let activeProdId: string | null =
    (existingProducts || []).find((p) => p.is_active)?.id || existingProducts?.[0]?.id || null;

  if (!existingProducts || existingProducts.length === 0) {
    const { data: insertedProd, error: insertProdErr } = await db
      .from('products')
      .insert({
        name: 'Curso de postres en vaso',
        description: '',
        price: null,
        previous_price: null,
        currency: '',
        benefits: [],
        features: [],
        course_content: '',
        modules: [],
        bonuses: [],
        guarantee: '',
        target_audience: '',
        faq: [],
        objections: [],
        testimonials: [],
        active_promotions: '',
        affiliate_link: '',
        extra_info: '',
        is_active: true,
      })
      .select('id')
      .single();

    if (insertProdErr) {
      throwMappedDbError(insertProdErr, 'Error creando producto inicial en products');
    }
    activeProdId = insertedProd.id as string;
  }

  const { data: existingSettings, error: setErr } = await db
    .from('settings')
    .select('key, value');

  if (setErr) {
    throwMappedDbError(setErr, 'Error consultando tabla settings');
  }

  const existingMap = new Map<string, unknown>(
    (existingSettings || []).map((r) => [(r as { key: string }).key, (r as { value: unknown }).value]),
  );
  const existingKeys = new Set(existingMap.keys());
  const defaults: Array<{ key: string; value: unknown }> = [
    { key: 'debounce_seconds', value: DEFAULT_DEBOUNCE_SECONDS },
    { key: 'intro_delay_minutes', value: DEFAULT_INTRO_DELAY_MINUTES },
    { key: 'followup_1_hours', value: DEFAULT_FOLLOWUP_1_HOURS },
    { key: 'followup_2_hours', value: DEFAULT_FOLLOWUP_2_HOURS },
    { key: 'followup_3_hours', value: DEFAULT_FOLLOWUP_3_HOURS },
    { key: 'followup_4_hours', value: DEFAULT_FOLLOWUP_4_HOURS },
    { key: 'max_followups', value: DEFAULT_MAX_FOLLOWUPS },
    { key: 'quiet_hours_start', value: DEFAULT_QUIET_HOURS_START },
    { key: 'quiet_hours_end', value: DEFAULT_QUIET_HOURS_END },
    { key: 'quiet_hours_timezone', value: DEFAULT_QUIET_HOURS_TIMEZONE },
    { key: 'active_product_id', value: activeProdId },
    { key: 'auto_reply_non_text_message', value: DEFAULT_NON_TEXT_REPLY },
    { key: 'primary_gemini_model', value: DEFAULT_PRIMARY_MODEL },
    { key: 'fallback_gemini_model', value: DEFAULT_FALLBACK_MODEL },
    { key: 'max_attempts_per_model', value: DEFAULT_MAX_ATTEMPTS_PER_MODEL },
    { key: 'send_fallback_wait_message', value: true },
    { key: 'fallback_wait_message', value: DEFAULT_WAIT_MESSAGE },
    { key: 'welcome_message', value: DEFAULT_WELCOME_MESSAGE },
    { key: 'seller_name', value: DEFAULT_SELLER_NAME },
    { key: 'style_guide', value: DEFAULT_STYLE_GUIDE },
    { key: 'price_flow', value: DEFAULT_PRICE_FLOW },
    { key: 'fast_model_defaults_v1', value: true },
  ];

  const missing = defaults.filter((d) => !existingKeys.has(d.key));
  const now = new Date().toISOString();
  if (missing.length > 0) {
    const { error: upsertSetErr } = await db.from('settings').upsert(
      missing.map((m) => ({
        key: m.key,
        value: m.value,
        updated_at: now,
      })),
      { onConflict: 'key', ignoreDuplicates: true },
    );
    if (upsertSetErr) {
      throwMappedDbError(upsertSetErr, 'Error inicializando settings');
    }
  }

  // One-time automatic migration to exclusive gemini-3.1-flash-lite (no fallback model)
  if (!existingKeys.has('exclusive_gemini_31_flash_lite_v1')) {
    const upgrades: Array<{ key: string; value: unknown }> = [];
    if (existingMap.get('primary_gemini_model') !== DEFAULT_PRIMARY_MODEL) {
      upgrades.push({ key: 'primary_gemini_model', value: DEFAULT_PRIMARY_MODEL });
    }
    if ((existingMap.get('fallback_gemini_model') ?? '') !== DEFAULT_FALLBACK_MODEL) {
      upgrades.push({ key: 'fallback_gemini_model', value: DEFAULT_FALLBACK_MODEL });
    }
    if (
      existingMap.get('max_attempts_per_model') === 3 ||
      existingMap.get('max_attempts_per_model') === '3'
    ) {
      upgrades.push({ key: 'max_attempts_per_model', value: DEFAULT_MAX_ATTEMPTS_PER_MODEL });
    }
    upgrades.push({ key: 'exclusive_gemini_31_flash_lite_v1', value: true });
    await db.from('settings').upsert(
      upgrades.map((u) => ({
        key: u.key,
        value: u.value,
        updated_at: now,
      })),
      { onConflict: 'key' },
    );
  }

  // One-time migration to new default followup schedule (6h, 12h, 24h, 48h, max 4) respecting custom admin configurations
  if (!existingKeys.has('followup_times_v2')) {
    const followupUpgrades: Array<{ key: string; value: unknown }> = [];
    const currentF1 = existingMap.get('followup_1_hours');
    const currentF2 = existingMap.get('followup_2_hours');
    const currentMax = existingMap.get('max_followups');

    if (currentF1 === 3 || currentF1 === '3' || currentF1 === undefined || currentF1 === null) {
      followupUpgrades.push({ key: 'followup_1_hours', value: DEFAULT_FOLLOWUP_1_HOURS });
    }
    if (currentF2 === 20 || currentF2 === '20' || currentF2 === undefined || currentF2 === null) {
      followupUpgrades.push({ key: 'followup_2_hours', value: DEFAULT_FOLLOWUP_2_HOURS });
    }
    if (!existingMap.has('followup_3_hours') || existingMap.get('followup_3_hours') === null) {
      followupUpgrades.push({ key: 'followup_3_hours', value: DEFAULT_FOLLOWUP_3_HOURS });
    }
    if (!existingMap.has('followup_4_hours') || existingMap.get('followup_4_hours') === null) {
      followupUpgrades.push({ key: 'followup_4_hours', value: DEFAULT_FOLLOWUP_4_HOURS });
    }
    if (currentMax === 2 || currentMax === '2' || currentMax === undefined || currentMax === null) {
      followupUpgrades.push({ key: 'max_followups', value: DEFAULT_MAX_FOLLOWUPS });
    }
    followupUpgrades.push({ key: 'followup_times_v2', value: true });

    await db.from('settings').upsert(
      followupUpgrades.map((u) => ({
        key: u.key,
        value: u.value,
        updated_at: now,
      })),
      { onConflict: 'key' },
    );
  }

  initialSeedDone = true;
}

export async function getBootstrapData(): Promise<BootstrapResponse> {
  const db = requireDb();
  await ensureInitialSeed();

  const [prodRes, priceRes, custRes, convRes, msgRes, setRes, taskRes, mediaRes, mediaSendRes] =
    await Promise.all([
      db.from('products').select('*').order('is_active', { ascending: false }).order('created_at', { ascending: true }),
      db.from('product_prices').select('*').order('country_name', { ascending: true }),
      db.from('customers').select('*').order('updated_at', { ascending: false }),
      db.from('conversations').select('*').order('needs_human', { ascending: false }).order('updated_at', { ascending: false }),
      db
        .from('messages')
        .select('*')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1000),
      db.from('settings').select('*'),
      db.from('scheduled_tasks').select('id, customer_id, conversation_id, task_type, run_at, status, attempts').order('run_at', { ascending: false }).limit(200),
      db
        .from('product_media')
        .select('id, product_id, purpose, title, image_url, caption, when_to_send, is_active, sort_order')
        .order('sort_order', { ascending: true })
        .order('title', { ascending: true }),
      db
        .from('media_sends')
        .select('customer_id, media_id, sent_at')
        .order('sent_at', { ascending: false })
        .limit(500),
    ]);

  if (prodRes.error) throwMappedDbError(prodRes.error, 'Error leyendo products');
  if (priceRes.error) throwMappedDbError(priceRes.error, 'Error leyendo product_prices');
  if (custRes.error) throwMappedDbError(custRes.error, 'Error leyendo customers');
  if (convRes.error) throwMappedDbError(convRes.error, 'Error leyendo conversations');
  if (msgRes.error) throwMappedDbError(msgRes.error, 'Error leyendo messages');
  if (setRes.error) throwMappedDbError(setRes.error, 'Error leyendo settings');
  if (taskRes.error) throwMappedDbError(taskRes.error, 'Error leyendo scheduled_tasks');
  if (mediaRes.error) throwMappedDbError(mediaRes.error, 'Error leyendo product_media');
  if (mediaSendRes.error) throwMappedDbError(mediaSendRes.error, 'Error leyendo media_sends');

  const products = (prodRes.data as ProductRow[]).map(mapProduct);
  const productPrices = ((priceRes.data as ProductPriceRow[]) || []).map(mapProductPrice);
  const custRows = custRes.data as CustomerRow[];
  const convRows = convRes.data as ConversationRow[];
  const msgRows = ((msgRes.data as MessageRow[]) || []).slice().reverse();
  const taskRows = (taskRes.data as ScheduledTaskRow[]) || [];
  const mediaRows = (mediaRes.data as ProductMediaRow[]) || [];
  const mediaSendRows = (mediaSendRes.data as MediaSendRow[]) || [];
  const settingRows = setRes.data as SettingRow[];

  const customerById = new Map<string, CustomerRow>();
  for (const c of custRows) customerById.set(c.id, c);

  const msgsByConvId = new Map<string, MessageRow[]>();
  for (const m of msgRows) {
    const list = msgsByConvId.get(m.conversation_id) || [];
    list.push(m);
    msgsByConvId.set(m.conversation_id, list);
  }

  const fallbackProd = products.find((p) => p.isActive) || products[0] || null;
  const settings = settingsRowsToObject(settingRows, fallbackProd?.id || null);
  const activeProd =
    products.find((p) => p.id === settings.activeProductId && p.isActive) ||
    products.find((p) => p.isActive) ||
    products[0] ||
    null;

  if (activeProd) {
    settings.activeProductId = activeProd.id;
    cachedActiveState = {
      activeProduct: activeProd,
      productPrices: productPrices.filter((pp) => pp.productId === activeProd.id),
      settings,
    };
  }

  const dbTimings = parseResponseTimingsFromRows(settingRows);
  if (cachedResponseTimings === null) {
    cachedResponseTimings = dbTimings;
  }

  const dbFallbackFlows = parseFallbackPriceFlowsFromRows(settingRows);
  cachedFallbackPriceFlows = { ...dbFallbackFlows, ...(cachedFallbackPriceFlows || {}) };

  const dbCustomerMemories = parseCustomerMemoriesFromRows(settingRows);
  const mergedMemories: Record<string, CustomerMemoryRecord> = {
    ...dbCustomerMemories,
    ...(cachedCustomerMemories || {}),
  };

  const dbLifecycleStates = parseLifecycleStatesFromRows(settingRows);
  cachedLifecycleStates = {
    ...dbLifecycleStates,
    ...(cachedLifecycleStates || {}),
  };

  const dbInboundImages = parseInboundImagesFromRows(settingRows);
  cachedInboundImages = {
    ...dbInboundImages,
    ...(cachedInboundImages || {}),
  };

  const productById = new Map<string, ProductSheet>();
  for (const p of products) productById.set(p.id, p);
  const allProductMedia = mediaRows.map(mapProductMedia);
  const allMediaSends = mediaSendRows.map(mapMediaSend);

  const pendingFollowupConvIds = new Set<string>();
  for (const t of taskRows) {
    if (
      t.status === 'pending' &&
      (t.task_type === 'followup_1' ||
        t.task_type === 'followup_2' ||
        t.task_type === 'followup_3' ||
        t.task_type === 'followup_4')
    ) {
      pendingFollowupConvIds.add(t.conversation_id);
    }
  }

  const latestSimConvIdByCustomer = new Map<string, string>();
  const latestSimConvCreatedAtByCustomer = new Map<string, number>();
  for (const conv of convRows) {
    const cust = customerById.get(conv.customer_id);
    if (!cust || !isSimulatorCustomerRow(cust)) continue;
    const ts = Date.parse(conv.created_at || conv.updated_at || '');
    const safeTs = Number.isFinite(ts) ? ts : 0;
    const prevTs = latestSimConvCreatedAtByCustomer.get(cust.id) ?? -1;
    if (safeTs >= prevTs) {
      latestSimConvCreatedAtByCustomer.set(cust.id, safeTs);
      latestSimConvIdByCustomer.set(cust.id, conv.id);
    }
  }

  const perConvMemories = new Map<string, CustomerMemoryRecord>();
  for (const conv of convRows) {
    const cust = customerById.get(conv.customer_id);
    if (!cust) continue;
    const isSim = isSimulatorCustomerRow(cust);
    const isLatestSim = isSim ? latestSimConvIdByCustomer.get(cust.id) === conv.id : false;
    const convMsgs = (msgsByConvId.get(conv.id) || []).map(mapMessage);
    const prod = (conv.product_id ? productById.get(conv.product_id) : undefined) || activeProd;

    if (isSim && !isLatestSim) {
      const archivedMem = deriveScopedCustomerMemory({
        isSimulator: true,
        isLatestSimulatorConversation: false,
        conversationId: conv.id,
        existingMemory: null,
        customerId: cust.id,
        customerName: cust.name || '',
        customerCity: cust.city || '',
        customerCountry: cust.country || '',
        productId: conv.product_id,
        productName: prod?.name || '',
        commercialStatus: sanitizeCommercialStatus(cust.commercial_status),
        linkSent: Boolean(conv.link_sent),
        hasPendingFollowups: pendingFollowupConvIds.has(conv.id),
        messages: convMsgs,
        mediaSends: [],
        productMedia: allProductMedia.filter((pm) => pm.productId === conv.product_id),
      });
      perConvMemories.set(conv.id, archivedMem);
      continue;
    }

    const derived = deriveScopedCustomerMemory({
      isSimulator: isSim,
      isLatestSimulatorConversation: isLatestSim,
      conversationId: conv.id,
      existingMemory: mergedMemories[cust.id] || null,
      customerId: cust.id,
      customerName: cust.name || '',
      customerCity: cust.city || '',
      customerCountry: cust.country || '',
      productId: conv.product_id,
      productName: prod?.name || '',
      commercialStatus: sanitizeCommercialStatus(cust.commercial_status),
      linkSent: Boolean(conv.link_sent),
      hasPendingFollowups: pendingFollowupConvIds.has(conv.id),
      messages: convMsgs,
      mediaSends: allMediaSends.filter((ms) => ms.customerId === cust.id),
      productMedia: allProductMedia.filter((pm) => pm.productId === conv.product_id),
    });
    mergedMemories[cust.id] = derived;
    perConvMemories.set(conv.id, derived);
  }

  cachedCustomerMemories = mergedMemories;

  const geminiErrorAlerts = await defaultRecoveryStore.listErrorAlerts().catch(() => []);

  return {
    products,
    productPrices,
    customers: custRows.map((c) => mapCustomer(c, mergedMemories[c.id] || null)),
    conversations: convRows.map((c) =>
      buildConversationRecord(c, customerById.get(c.customer_id), msgsByConvId.get(c.id) || [], {
        hasPendingFollowups: pendingFollowupConvIds.has(c.id),
        customerMemory: perConvMemories.get(c.id) || mergedMemories[c.customer_id] || null,
        lifecycleMeta: cachedLifecycleStates?.[c.id] || null,
      }),
    ),
    messages: msgRows.map(mapMessage),
    scheduledTasks: taskRows.map(mapScheduledTask),
    productMedia: allProductMedia,
    mediaSends: allMediaSends,
    settings,
    responseTimings: cachedResponseTimings,
    geminiErrorAlerts,
    customerMemories: mergedMemories,
  };
}

export async function getMultiProductRuntimeCatalog(): Promise<{
  activeProduct: ProductSheet;
  allProducts: ProductSheet[];
  activeCatalog: ProductSheet[];
  allPrices: ProductPriceRecord[];
  settings: PlatformSettings;
}> {
  if (cachedRuntimeCatalog) {
    return cachedRuntimeCatalog;
  }

  const db = requireDb();
  await ensureInitialSeed();

  const [setRes, prodListRes, priceRes] = await Promise.all([
    db.from('settings').select('*'),
    db.from('products').select('*').order('is_active', { ascending: false }).order('created_at', { ascending: true }),
    db.from('product_prices').select('*').order('country_name', { ascending: true }),
  ]);

  if (setRes.error) throwMappedDbError(setRes.error, 'Error leyendo settings');
  if (prodListRes.error) throwMappedDbError(prodListRes.error, 'Error leyendo products');
  if (priceRes.error) throwMappedDbError(priceRes.error, 'Error leyendo product_prices');

  const settingRows = setRes.data as SettingRow[];
  const allProducts = (prodListRes.data as ProductRow[]).map(mapProduct);
  const allPrices = ((priceRes.data as ProductPriceRow[]) || []).map(mapProductPrice);
  const activeCatalog = allProducts.filter((p) => p.isActive);
  const fallbackProd = activeCatalog[0] || allProducts[0] || null;
  const settings = settingsRowsToObject(settingRows, fallbackProd?.id || null);

  if (cachedResponseTimings === null) {
    cachedResponseTimings = parseResponseTimingsFromRows(settingRows);
  }

  const activeProduct =
    allProducts.find((p) => p.id === settings.activeProductId && p.isActive) ||
    activeCatalog[0] ||
    allProducts[0];

  if (!activeProduct) {
    throw new Error('No hay ningún producto configurado en la base de datos.');
  }

  settings.activeProductId = activeProduct.id;
  cachedActiveState = {
    activeProduct,
    productPrices: allPrices.filter((pp) => pp.productId === activeProduct.id),
    settings,
  };
  cachedRuntimeCatalog = {
    activeProduct,
    allProducts,
    activeCatalog: activeCatalog.length > 0 ? activeCatalog : [activeProduct],
    allPrices,
    settings,
  };
  return cachedRuntimeCatalog;
}

export async function getActiveProductAndSettings(): Promise<{
  activeProduct: ProductSheet;
  productPrices: ProductPriceRecord[];
  settings: PlatformSettings;
}> {
  if (cachedActiveState) {
    return cachedActiveState;
  }

  const catalog = await getMultiProductRuntimeCatalog();
  return {
    activeProduct: catalog.activeProduct,
    productPrices: catalog.allPrices.filter((pp) => pp.productId === catalog.activeProduct.id),
    settings: catalog.settings,
  };
}

export async function createProductSheet(
  input: Omit<ProductSheet, 'id' | 'createdAt' | 'updatedAt'>,
): Promise<ProductSheet> {
  const db = requireDb();
  const now = new Date().toISOString();

  const { data, error } = await db
    .from('products')
    .insert({
      name: input.name.trim().slice(0, 200),
      is_active: Boolean(input.isActive),
      description: (input.description || '').slice(0, 50000),
      price: parseNullableNumber(input.price),
      previous_price: parseNullableNumber(input.previousPrice),
      currency: (input.currency || '').trim().slice(0, 20),
      benefits: parseJsonStringArray(input.benefits),
      features: parseJsonStringArray(input.features),
      course_content: (input.courseContent || '').slice(0, 50000),
      modules: parseJsonStringArray(input.modules),
      bonuses: parseJsonStringArray(input.bonuses),
      guarantee: (input.guarantee || '').slice(0, 50000),
      target_audience: (input.targetAudience || '').slice(0, 50000),
      faq: parseJsonStringArray(input.faq),
      objections: parseJsonStringArray(input.objections),
      testimonials: parseJsonStringArray(input.testimonials),
      active_promotions: (input.activePromotions || '').slice(0, 50000),
      affiliate_link: (input.affiliateLink || '').slice(0, 2000),
      extra_info: (input.extraInfo || '').slice(0, 50000),
      created_at: now,
      updated_at: now,
    })
    .select('*')
    .single();

  if (error) throwMappedDbError(error, 'Error creando producto');
  const created = mapProduct(data as ProductRow);

  if (created.isActive) {
    const { data: setRow } = await db
      .from('settings')
      .select('value')
      .eq('key', 'active_product_id')
      .maybeSingle();
    const currentMainId = typeof setRow?.value === 'string' ? setRow.value : '';
    const { data: currentMainProd } = currentMainId
      ? await db.from('products').select('id, is_active').eq('id', currentMainId).maybeSingle()
      : { data: null };
    if (!currentMainProd || !currentMainProd.is_active) {
      await db.from('settings').upsert(
        { key: 'active_product_id', value: created.id, updated_at: now },
        { onConflict: 'key' },
      );
    }
  }

  invalidateActiveCache();
  return created;
}

export async function updateProductSheet(
  id: string,
  input: Omit<ProductSheet, 'id' | 'createdAt' | 'updatedAt'>,
): Promise<ProductSheet> {
  const db = requireDb();
  const now = new Date().toISOString();

  const { data, error } = await db
    .from('products')
    .update({
      name: input.name.trim().slice(0, 200),
      is_active: Boolean(input.isActive),
      description: (input.description || '').slice(0, 50000),
      price: parseNullableNumber(input.price),
      previous_price: parseNullableNumber(input.previousPrice),
      currency: (input.currency || '').trim().slice(0, 20),
      benefits: parseJsonStringArray(input.benefits),
      features: parseJsonStringArray(input.features),
      course_content: (input.courseContent || '').slice(0, 50000),
      modules: parseJsonStringArray(input.modules),
      bonuses: parseJsonStringArray(input.bonuses),
      guarantee: (input.guarantee || '').slice(0, 50000),
      target_audience: (input.targetAudience || '').slice(0, 50000),
      faq: parseJsonStringArray(input.faq),
      objections: parseJsonStringArray(input.objections),
      testimonials: parseJsonStringArray(input.testimonials),
      active_promotions: (input.activePromotions || '').slice(0, 50000),
      affiliate_link: (input.affiliateLink || '').slice(0, 2000),
      extra_info: (input.extraInfo || '').slice(0, 50000),
      updated_at: now,
    })
    .eq('id', id)
    .select('*')
    .single();

  if (error) throwMappedDbError(error, 'Error actualizando producto');
  const updated = mapProduct(data as ProductRow);

  const { data: setRow } = await db
    .from('settings')
    .select('value')
    .eq('key', 'active_product_id')
    .maybeSingle();
  const currentMainId = typeof setRow?.value === 'string' ? setRow.value : '';

  if (updated.isActive) {
    const { data: currentMainProd } = currentMainId
      ? await db.from('products').select('id, is_active').eq('id', currentMainId).maybeSingle()
      : { data: null };
    if (!currentMainProd || !currentMainProd.is_active) {
      await db.from('settings').upsert(
        { key: 'active_product_id', value: updated.id, updated_at: now },
        { onConflict: 'key' },
      );
    }
  } else if (currentMainId === id) {
    const { data: fallbackProd } = await db
      .from('products')
      .select('id')
      .eq('is_active', true)
      .neq('id', id)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (fallbackProd?.id) {
      await db.from('settings').upsert(
        { key: 'active_product_id', value: fallbackProd.id, updated_at: now },
        { onConflict: 'key' },
      );
    }
  }

  invalidateActiveCache();
  return updated;
}

export async function setConversationProduct(params: {
  conversationId: string;
  customerId: string;
  productId: string;
  productName?: string;
  productConfirmed?: boolean;
}): Promise<ConversationRecord | null> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();
  const now = new Date().toISOString();

  const [{ data: existingConv }, { data: prodRow }] = await Promise.all([
    db.from('conversations').select('id, product_id, link_sent').eq('id', params.conversationId).maybeSingle(),
    db.from('products').select('id, name').eq('id', params.productId).maybeSingle(),
  ]);

  if (!existingConv) return null;

  const existingTyped = existingConv as { id: string; product_id: string | null; link_sent: boolean };
  const resolvedProductName =
    (params.productName || '').trim() ||
    ((prodRow as { name?: string } | null)?.name || '').trim();

  const existingMemory = cachedCustomerMemories?.[params.customerId] || null;
  const targetLinkSent =
    existingTyped.product_id === params.productId
      ? Boolean(existingTyped.link_sent)
      : Boolean(existingMemory?.productStates?.[params.productId]?.receivedEnrollmentLink);

  const [{ error: convErr }, { error: custErr }] = await Promise.all([
    db
      .from('conversations')
      .update({
        product_id: params.productId,
        link_sent: targetLinkSent,
        updated_at: now,
      })
      .eq('id', params.conversationId),
    db
      .from('customers')
      .update({
        interested_product_id: params.productId,
        updated_at: now,
      })
      .eq('id', params.customerId),
  ]);

  if (convErr) throwMappedDbError(convErr, 'Error actualizando producto de la conversación');
  if (custErr) throwMappedDbError(custErr, 'Error actualizando producto de interés del cliente');

  await syncCustomerMemoryForConversation({
    conversationId: params.conversationId,
    customerId: params.customerId,
    productName: resolvedProductName,
    productConfirmed: params.productConfirmed ?? true,
  });

  return getConversationById(params.conversationId);
}

export async function activateProductSheet(
  id: string,
  options?: { exclusive?: boolean },
): Promise<void> {
  const db = requireDb();
  const now = new Date().toISOString();

  if (options?.exclusive) {
    const { error: offErr } = await db
      .from('products')
      .update({ is_active: false, updated_at: now })
      .neq('id', id);
    if (offErr) throwMappedDbError(offErr, 'Error desactivando productos');
  }

  const { data: activatedRow, error: onErr } = await db
    .from('products')
    .update({ is_active: true, updated_at: now })
    .eq('id', id)
    .select('id, name')
    .single();
  if (onErr) throwMappedDbError(onErr, 'Error activando producto');

  const { error: setErr } = await db.from('settings').upsert(
    { key: 'active_product_id', value: id, updated_at: now },
    { onConflict: 'key' },
  );
  if (setErr) throwMappedDbError(setErr, 'Error guardando active_product_id en settings');

  try {
    const { data: simCust } = await db
      .from('customers')
      .select('id')
      .eq('phone', 'SIMULADOR')
      .limit(1)
      .maybeSingle();
    if (simCust?.id) {
      const { data: latestSimConv } = await db
        .from('conversations')
        .select('id')
        .eq('customer_id', simCust.id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestSimConv?.id) {
        await setConversationProduct({
          conversationId: latestSimConv.id as string,
          customerId: simCust.id as string,
          productId: id,
          productName: (activatedRow as { name?: string } | null)?.name || '',
          productConfirmed: true,
        });
      }
    }
  } catch {
    // Non-fatal simulator switch sync
  }

  invalidateActiveCache();
}

export async function tryClaimProcessedMessage(waMessageId: string): Promise<boolean> {
  const db = requireDb();
  const { error } = await db.from('processed_messages').insert({
    wa_message_id: waMessageId.slice(0, 200),
  });

  if (!error) return true;
  if (error.code === '23505') {
    return false;
  }
  throwMappedDbError(error, 'Error registrando processed_messages');
}

async function insertConversationWithPriceFlow(params: {
  customerId: string;
  productId: string;
  resolvedFlow: ResolvedPriceFlow;
  lastCustomerMessageAt?: string;
  now: string;
}): Promise<ConversationRow> {
  const db = requireDb();
  const basePayload: Record<string, unknown> = {
    customer_id: params.customerId,
    product_id: params.productId,
    link_sent: false,
    needs_human: false,
    ...(params.lastCustomerMessageAt
      ? { last_customer_message_at: params.lastCustomerMessageAt }
      : {}),
    created_at: params.now,
    updated_at: params.now,
  };

  if (conversationsHasPriceFlowColumn !== false) {
    const withCol = await db
      .from('conversations')
      .insert({ ...basePayload, price_flow: params.resolvedFlow })
      .select('*')
      .single();

    if (!withCol.error) {
      conversationsHasPriceFlowColumn = true;
      return withCol.data as ConversationRow;
    }

    if (!isMissingPriceFlowColumnError(withCol.error)) {
      throwMappedDbError(withCol.error, 'Error creando conversación');
    }
    conversationsHasPriceFlowColumn = false;
  }

  const { data, error } = await db
    .from('conversations')
    .insert(basePayload)
    .select('*')
    .single();
  if (error) throwMappedDbError(error, 'Error creando conversación');
  const row = data as ConversationRow;
  await saveFallbackConversationPriceFlow(row.id, params.resolvedFlow);
  return { ...row, price_flow: params.resolvedFlow };
}

export async function syncCustomerMemoryForConversation(params: {
  conversationId: string;
  customerId: string;
  productName?: string;
  productConfirmed?: boolean;
  expressedPurchaseIntentThisTurn?: boolean;
  presentationIncomplete?: boolean;
  purchaseDeclared?: boolean;
  purchaseDeclaredAt?: string;
  accessNotificationSent?: boolean;
  accessNotificationSentAt?: string;
}): Promise<CustomerMemoryRecord | null> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();

  const [custRes, convRes, msgRes, sendsRes, mediaRes, hasPendingFollowups] = await Promise.all([
    db.from('customers').select('*').eq('id', params.customerId).maybeSingle(),
    db.from('conversations').select('*').eq('id', params.conversationId).maybeSingle(),
    db
      .from('messages')
      .select('*')
      .eq('conversation_id', params.conversationId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true }),
    db.from('media_sends').select('customer_id, media_id, sent_at').eq('customer_id', params.customerId),
    db.from('product_media').select('id, product_id, purpose, title, image_url, caption, when_to_send, is_active, sort_order'),
    hasPendingFollowupsForCustomer(params.customerId, params.conversationId).catch(() => false),
  ]);

  const custRow = (custRes.data as CustomerRow | null) || null;
  const convRow = (convRes.data as ConversationRow | null) || null;
  if (!custRow || !convRow) return null;

  let productName = (params.productName || '').trim();
  if (!productName && convRow.product_id) {
    try {
      const { data: prodRow } = await db
        .from('products')
        .select('name')
        .eq('id', convRow.product_id)
        .maybeSingle();
      productName = ((prodRow as { name?: string } | null)?.name || '').trim();
    } catch {
      // Non-fatal
    }
  }

  const msgs = ((msgRes.data as MessageRow[] | null) || []).map(mapMessage);
  const mediaSends = ((sendsRes.data as MediaSendRow[] | null) || []).map(mapMediaSend);
  const productMedia = ((mediaRes.data as ProductMediaRow[] | null) || [])
    .map(mapProductMedia)
    .filter((pm) => pm.productId === convRow.product_id);

  const isSim = isSimulatorCustomerRow(custRow);
  const memory = deriveScopedCustomerMemory({
    isSimulator: isSim,
    isLatestSimulatorConversation: true,
    conversationId: convRow.id,
    existingMemory: cachedCustomerMemories?.[custRow.id] || null,
    customerId: custRow.id,
    customerName: custRow.name || '',
    customerCity: custRow.city || '',
    customerCountry: custRow.country || '',
    productId: convRow.product_id,
    productName,
    productConfirmed: params.productConfirmed,
    commercialStatus: sanitizeCommercialStatus(custRow.commercial_status),
    linkSent: Boolean(convRow.link_sent),
    hasPendingFollowups,
    messages: msgs,
    mediaSends,
    productMedia,
    expressedPurchaseIntentThisTurn: params.expressedPurchaseIntentThisTurn,
    presentationIncomplete: params.presentationIncomplete,
    purchaseDeclared: params.purchaseDeclared,
    purchaseDeclaredAt: params.purchaseDeclaredAt,
    accessNotificationSent: params.accessNotificationSent,
    accessNotificationSentAt: params.accessNotificationSentAt,
  });

  const backfillPatch: Record<string, unknown> = {};
  if (!custRow.name?.trim() && memory.name) {
    backfillPatch.name = memory.name.slice(0, 150);
  }
  if (!custRow.city?.trim() && memory.city) {
    backfillPatch.city = memory.city.slice(0, 150);
  }
  if (!custRow.country?.trim() && memory.confirmedCountry) {
    backfillPatch.country = memory.confirmedCountry.slice(0, 80);
  }
  if (Object.keys(backfillPatch).length > 0) {
    try {
      await db
        .from('customers')
        .update({ ...backfillPatch, updated_at: new Date().toISOString() })
        .eq('id', custRow.id);
    } catch {
      // ignore non-critical backfill errors
    }
  }

  if (!cachedCustomerMemories) cachedCustomerMemories = {};
  cachedCustomerMemories[custRow.id] = memory;
  await persistCustomerMemoriesCache();
  return memory;
}

export async function closeConversationTemporarily(
  conversationId: string,
  options?: { preserveCommercialStatus?: boolean },
): Promise<ConversationRecord> {
  await ensureMemoryAndLifecycleCacheLoaded(true);
  const db = requireDb();
  const now = new Date().toISOString();

  const existing = await getConversationById(conversationId);
  if (!existing) {
    throw new Error('Conversación no encontrada.');
  }

  await cancelAllPendingTasksForCustomer(
    existing.customerId,
    existing.isSimulator ? existing.id : undefined,
  );

  // Nunca eliminar historial ni memoria, ni marcar opt_out=true al cerrar temporalmente.
  const { error: convErr } = await db
    .from('conversations')
    .update({
      needs_human: false,
      updated_at: now,
    })
    .eq('id', conversationId);
  if (convErr) throwMappedDbError(convErr, 'Error cerrando conversación temporalmente');

  if (!options?.preserveCommercialStatus && existing.commercialStatus !== 'compra_confirmada') {
    const { error: custErr } = await db
      .from('customers')
      .update({
        internal_notes: '',
        updated_at: now,
      })
      .eq('id', existing.customerId);
    if (custErr) throwMappedDbError(custErr, 'Error limpiando nota al cerrar temporalmente');
  }

  if (!cachedLifecycleStates) cachedLifecycleStates = {};
  const prev = cachedLifecycleStates[conversationId];
  cachedLifecycleStates[conversationId] = {
    closedTemporarily: true,
    closedAt: now,
    reactivatedAt: prev?.reactivatedAt || null,
    pausedByTempClosure: false,
  };
  await persistLifecycleStatesCache({ throwOnError: true });

  await syncCustomerMemoryForConversation({
    conversationId,
    customerId: existing.customerId,
  }).catch(() => undefined);

  const updated = await getConversationById(conversationId);
  if (!updated) throw new Error('Conversación no encontrada.');
  return updated;
}

export async function reactivateConversationIfInactive(
  conversationId: string,
  customerId: string,
  options?: { throwOnError?: boolean },
): Promise<{ reactivated: boolean; reactivatedAt: string | null }> {
  await ensureMemoryAndLifecycleCacheLoaded(Boolean(options?.throwOnError));
  const meta = cachedLifecycleStates?.[conversationId];
  if (!meta?.closedTemporarily) {
    return { reactivated: false, reactivatedAt: meta?.reactivatedAt || null };
  }

  const db = requireDb();
  const now = new Date().toISOString();

  if (!cachedLifecycleStates) cachedLifecycleStates = {};
  cachedLifecycleStates[conversationId] = {
    closedTemporarily: false,
    closedAt: null,
    reactivatedAt: now,
    pausedByTempClosure: false,
  };
  await persistLifecycleStatesCache({ throwOnError: options?.throwOnError });

  const { error: convErr } = await db
    .from('conversations')
    .update({
      updated_at: now,
    })
    .eq('id', conversationId);
  if (convErr && options?.throwOnError) {
    throwMappedDbError(convErr, 'Error actualizando conversación al reactivar');
  }

  const { data: custData } = await db
    .from('customers')
    .select('id, ai_active, opt_out, commercial_status')
    .eq('id', customerId)
    .maybeSingle();

  const cust = custData as
    | { id: string; ai_active: boolean; opt_out: boolean; commercial_status: string }
    | null;
  if (cust && !cust.opt_out) {
    const patch: Record<string, unknown> = { updated_at: now };
    if (!cust.ai_active) {
      patch.ai_active = true;
    }
    if (cust.commercial_status === 'seguimiento_pendiente') {
      patch.commercial_status = 'en_conversacion';
    }
    const { error: custErr } = await db.from('customers').update(patch).eq('id', customerId);
    if (custErr && options?.throwOnError) {
      throwMappedDbError(custErr, 'Error reactivando cliente en Supabase');
    }
  }

  await syncCustomerMemoryForConversation({
    conversationId,
    customerId,
  }).catch(() => undefined);

  return { reactivated: true, reactivatedAt: now };
}

export async function upsertWhatsAppCustomerAndConversation(params: {
  phone: string;
  contactName: string;
  activeProduct: ProductSheet;
  priceFlowSetting?: PriceFlowSetting;
}): Promise<{
  customer: CustomerRecord;
  conversation: ConversationRecord;
  reactivatedFromInactive: boolean;
}> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();
  const cleanPhone = params.phone.replace(/[^\d]/g, '') || params.phone;
  const now = new Date().toISOString();

  const { data: existingCust, error: custFetchErr } = await db
    .from('customers')
    .select('*')
    .eq('phone', cleanPhone)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (custFetchErr) throwMappedDbError(custFetchErr, 'Error buscando cliente');

  // Nunca deducimos el país únicamente por el número telefónico; se guarda solo cuando el cliente lo indica.
  let customerRow: CustomerRow;
  if (!existingCust) {
    const { data, error } = await db
      .from('customers')
      .insert({
        phone: cleanPhone,
        name: (params.contactName || '').slice(0, 150) || null,
        city: null,
        country: null,
        commercial_status: 'nuevo_contacto',
        interested_product_id: params.activeProduct.id,
        ai_active: true,
        opt_out: false,
        internal_notes: '',
        source: 'whatsapp',
        last_message_at: now,
        created_at: now,
        updated_at: now,
      })
      .select('*')
      .single();
    if (error) throwMappedDbError(error, 'Error creando cliente');
    customerRow = data as CustomerRow;
  } else {
    const existing = existingCust as CustomerRow;
    const { data, error } = await db
      .from('customers')
      .update({
        name: existing.name || (params.contactName || '').slice(0, 150) || null,
        country: existing.country || null,
        last_message_at: now,
        updated_at: now,
      })
      .eq('id', existing.id)
      .select('*')
      .single();
    if (error) throwMappedDbError(error, 'Error actualizando cliente');
    customerRow = data as CustomerRow;
  }

  const { data: existingConv, error: convFetchErr } = await db
    .from('conversations')
    .select('*')
    .eq('customer_id', customerRow.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (convFetchErr) throwMappedDbError(convFetchErr, 'Error buscando conversación');

  let convRow: ConversationRow;
  let reactivatedFromInactive = false;
  if (!existingConv) {
    let flowSetting = params.priceFlowSetting;
    if (!flowSetting) {
      const state = await getActiveProductAndSettings();
      flowSetting = state.settings.priceFlow;
    }
    const resolvedFlow = resolvePriceFlowForNewConversation(flowSetting);
    convRow = await insertConversationWithPriceFlow({
      customerId: customerRow.id,
      productId: params.activeProduct.id,
      resolvedFlow,
      lastCustomerMessageAt: now,
      now,
    });
  } else {
    const existingConvRow = existingConv as ConversationRow;
    const reactRes = await reactivateConversationIfInactive(existingConvRow.id, customerRow.id);
    reactivatedFromInactive = reactRes.reactivated;
    if (reactivatedFromInactive) {
      const { data: refreshedCust } = await db
        .from('customers')
        .select('*')
        .eq('id', customerRow.id)
        .maybeSingle();
      if (refreshedCust) {
        customerRow = refreshedCust as CustomerRow;
      }
    }

    const { data, error } = await db
      .from('conversations')
      .update({
        last_customer_message_at: now,
        updated_at: now,
      })
      .eq('id', existingConvRow.id)
      .select('*')
      .single();
    if (error) throwMappedDbError(error, 'Error actualizando conversación');
    convRow = data as ConversationRow;
  }

  const { data: msgRows } = await db
    .from('messages')
    .select('*')
    .eq('conversation_id', convRow.id)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true });

  const convMsgRows = (msgRows as MessageRow[] | null) || [];
  let convProductName = params.activeProduct.name;
  if (convRow.product_id && convRow.product_id !== params.activeProduct.id) {
    const { data: convProdRow } = await db
      .from('products')
      .select('name')
      .eq('id', convRow.product_id)
      .maybeSingle();
    if ((convProdRow as { name?: string } | null)?.name) {
      convProductName = (convProdRow as { name: string }).name;
    }
  }

  if (!cachedCustomerMemories) cachedCustomerMemories = {};
  const memory = deriveCustomerMemoryFromConversation({
    existingMemory: cachedCustomerMemories[customerRow.id] || null,
    customerId: customerRow.id,
    customerName: customerRow.name || '',
    customerCity: customerRow.city || '',
    customerCountry: customerRow.country || '',
    productId: convRow.product_id,
    productName: convProductName,
    commercialStatus: sanitizeCommercialStatus(customerRow.commercial_status),
    linkSent: Boolean(convRow.link_sent),
    messages: convMsgRows.map(mapMessage),
  });
  cachedCustomerMemories[customerRow.id] = memory;

  return {
    customer: mapCustomer(customerRow, memory),
    conversation: buildConversationRecord(convRow, customerRow, convMsgRows, {
      customerMemory: memory,
      lifecycleMeta: cachedLifecycleStates?.[convRow.id] || null,
    }),
    reactivatedFromInactive,
  };
}

export async function getConversationById(
  conversationId: string,
): Promise<ConversationRecord | null> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();
  const { data: convData, error: convErr } = await db
    .from('conversations')
    .select('*')
    .eq('id', conversationId)
    .maybeSingle();

  if (convErr) throwMappedDbError(convErr, 'Error consultando conversación');
  if (!convData) return null;

  const convRow = convData as ConversationRow;
  const [custRes, msgRes, prodRes, hasPendingFollowups] = await Promise.all([
    db.from('customers').select('*').eq('id', convRow.customer_id).maybeSingle(),
    db
      .from('messages')
      .select('*')
      .eq('conversation_id', convRow.id)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true }),
    convRow.product_id
      ? db.from('products').select('name').eq('id', convRow.product_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    hasPendingFollowupsForCustomer(convRow.customer_id, convRow.id).catch(() => false),
  ]);

  if (custRes.error) throwMappedDbError(custRes.error, 'Error consultando cliente');
  if (msgRes.error) throwMappedDbError(msgRes.error, 'Error consultando mensajes');

  const custRow = (custRes.data as CustomerRow | null) || undefined;
  const msgRows = (msgRes.data as MessageRow[] | null) || [];
  const convProductName = ((prodRes.data as { name?: string } | null)?.name || '').trim();
  const isSim = isSimulatorCustomerRow(custRow);
  const isActiveSimConv = !isSim || !activeSimulatorMemoryConversationId || activeSimulatorMemoryConversationId === convRow.id;
  const memory = custRow
    ? deriveScopedCustomerMemory({
        isSimulator: isSim,
        isLatestSimulatorConversation: isActiveSimConv,
        conversationId: convRow.id,
        existingMemory: cachedCustomerMemories?.[custRow.id] || null,
        customerId: custRow.id,
        customerName: custRow.name || '',
        customerCity: custRow.city || '',
        customerCountry: custRow.country || '',
        productId: convRow.product_id,
        productName: convProductName,
        commercialStatus: sanitizeCommercialStatus(custRow.commercial_status),
        linkSent: Boolean(convRow.link_sent),
        hasPendingFollowups,
        messages: msgRows.map(mapMessage),
      })
    : null;
  if (custRow && memory && isActiveSimConv) {
    if (!cachedCustomerMemories) cachedCustomerMemories = {};
    cachedCustomerMemories[custRow.id] = memory;
  }

  return buildConversationRecord(convRow, custRow, msgRows, {
    hasPendingFollowups,
    customerMemory: memory,
    lifecycleMeta: cachedLifecycleStates?.[convRow.id] || null,
  });
}

export async function getRecentMessages(
  conversationId: string,
  limit = 20,
): Promise<MessageRecord[]> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();
  const { data, error } = await db
    .from('messages')
    .select('*')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);

  if (error) throwMappedDbError(error, 'Error leyendo historial de mensajes');
  return (data as MessageRow[]).reverse().map(mapMessage);
}

export async function getWebhookTurnContext(params: {
  conversationId: string;
  customerId: string;
  activeProductId: string;
  messageLimit?: number;
}): Promise<{
  conversation: ConversationRecord | null;
  recentMessages: MessageRecord[];
  customerMemory: CustomerMemoryRecord | null;
  isReactivatedConversation: boolean;
  timeSinceLastCustomerMessageHours: number | null;
  eligibleMedia: ProductMediaRecord[];
  guaranteeResendMedia: ProductMediaRecord | null;
  portadaResendMedia: ProductMediaRecord | null;
  linkButtonMedia: ProductMediaRecord | null;
  maxMediaForTurn: number;
}> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();
  const limit = params.messageLimit ?? 20;

  const [convRes, custRes, msgRes, mediaRes, sendsRes, sentImgsRes, hasPendingFollowups] =
    await Promise.all([
      db.from('conversations').select('*').eq('id', params.conversationId).maybeSingle(),
      db.from('customers').select('*').eq('id', params.customerId).maybeSingle(),
      db
        .from('messages')
        .select('*')
        .eq('conversation_id', params.conversationId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(limit),
      db
        .from('product_media')
        .select('id, product_id, purpose, title, image_url, caption, when_to_send, is_active, sort_order')
        .eq('is_active', true)
        .order('sort_order', { ascending: true })
        .order('title', { ascending: true }),
      db.from('media_sends').select('customer_id, media_id, sent_at').eq('customer_id', params.customerId),
      db
        .from('messages')
        .select('id')
        .eq('conversation_id', params.conversationId)
        .like('status', 'image:%'),
      hasPendingFollowupsForCustomer(params.customerId, params.conversationId).catch(() => false),
    ]);

  if (convRes.error) throwMappedDbError(convRes.error, 'Error consultando conversación');
  if (custRes.error) throwMappedDbError(custRes.error, 'Error consultando cliente');
  if (msgRes.error) throwMappedDbError(msgRes.error, 'Error leyendo historial reciente');
  if (mediaRes.error) throwMappedDbError(mediaRes.error, 'Error leyendo product_media');
  if (sendsRes.error) throwMappedDbError(sendsRes.error, 'Error leyendo media_sends');
  if (sentImgsRes.error) throwMappedDbError(sentImgsRes.error, 'Error contando imágenes');

  if (!convRes.data) {
    return {
      conversation: null,
      recentMessages: [],
      customerMemory: null,
      isReactivatedConversation: false,
      timeSinceLastCustomerMessageHours: null,
      eligibleMedia: [],
      guaranteeResendMedia: null,
      portadaResendMedia: null,
      linkButtonMedia: null,
      maxMediaForTurn: 0,
    };
  }

  const convRow = convRes.data as ConversationRow;
  const custRow = (custRes.data as CustomerRow | null) || undefined;
  const recentRowsDesc = (msgRes.data as MessageRow[]) || [];
  const recentRowsAsc = [...recentRowsDesc].reverse();
  const recentMessages = recentRowsAsc.map(mapMessage);

  const effectiveMediaProductId = convRow.product_id || params.activeProductId;
  const activeMediaRows = ((mediaRes.data as ProductMediaRow[]) || [])
    .map(mapProductMedia)
    .filter((m) => m.productId === effectiveMediaProductId && m.isActive && Boolean(m.imageUrl.trim()));

  const mediaSendRecords = ((sendsRes.data as MediaSendRow[]) || []).map(mapMediaSend);

  const customerMemory = custRow
    ? deriveCustomerMemoryFromConversation({
        existingMemory: cachedCustomerMemories?.[custRow.id] || null,
        customerId: custRow.id,
        customerName: custRow.name || '',
        customerCity: custRow.city || '',
        customerCountry: custRow.country || '',
        productId: convRow.product_id,
        commercialStatus: sanitizeCommercialStatus(custRow.commercial_status),
        linkSent: Boolean(convRow.link_sent),
        hasPendingFollowups,
        messages: recentMessages,
        mediaSends: mediaSendRecords,
        productMedia: activeMediaRows,
      })
    : null;

  if (custRow && customerMemory) {
    if (!cachedCustomerMemories) cachedCustomerMemories = {};
    cachedCustomerMemories[custRow.id] = customerMemory;
  }

  const lifecycleMeta = cachedLifecycleStates?.[convRow.id] || null;
  const reactivatedAtMs = lifecycleMeta?.reactivatedAt ? Date.parse(lifecycleMeta.reactivatedAt) : NaN;
  const hasRepliedAfterReactivation =
    Number.isFinite(reactivatedAtMs) &&
    recentMessages.some(
      (m) =>
        m.direction === 'saliente' &&
        m.status !== 'fallback_wait_notice' &&
        !m.status?.startsWith('image:') &&
        Boolean(m.createdAt && Date.parse(m.createdAt) >= reactivatedAtMs),
    );
  const isReactivatedConversation =
    Boolean(lifecycleMeta?.reactivatedAt) &&
    Number.isFinite(reactivatedAtMs) &&
    !hasRepliedAfterReactivation;

  const timeSinceLastCustomerMessageHours = computeTimeSinceLastInboundHours(recentMessages);

  const conversation = buildConversationRecord(convRow, custRow, recentRowsAsc, {
    hasPendingFollowups,
    customerMemory,
    lifecycleMeta,
  });

  const lastCustomerMs = conversation.lastCustomerMessageAt
    ? new Date(conversation.lastCustomerMessageAt).getTime()
    : Date.now();
  const within24hWindow =
    Number.isFinite(lastCustomerMs) && Date.now() - lastCustomerMs <= WHATSAPP_WINDOW_MS;

  const linkButtonMedia = activeMediaRows.find((m) => m.purpose === 'enlace') || null;
  const activeGuaranteeMedia = activeMediaRows.find((m) => m.purpose === 'garantia') || null;
  const activePortadaMedia = activeMediaRows.find((m) => m.purpose === 'portada') || null;
  const canSendMediaThisTurn = conversation.aiActive && !conversation.optOut && within24hWindow;

  const imagesInConversation = (sentImgsRes.data || []).length;
  const remainingConversationBudget = Math.max(
    0,
    MAX_IMAGES_PER_CONVERSATION - imagesInConversation,
  );
  const maxMediaForTurn = canSendMediaThisTurn
    ? Math.min(MAX_IMAGES_PER_TURN, remainingConversationBudget)
    : 0;

  let eligibleMedia: ProductMediaRecord[] = [];
  if (maxMediaForTurn > 0) {
    const alreadySentToCustomer = new Set(mediaSendRecords.map((r) => r.mediaId));
    eligibleMedia = activeMediaRows.filter(
      (m) => m.purpose !== 'enlace' && !alreadySentToCustomer.has(m.id),
    );
  }

  const guaranteeResendMedia =
    canSendMediaThisTurn &&
    activeGuaranteeMedia &&
    !eligibleMedia.some((m) => m.id === activeGuaranteeMedia.id)
      ? activeGuaranteeMedia
      : null;

  const portadaResendMedia =
    canSendMediaThisTurn &&
    activePortadaMedia &&
    !eligibleMedia.some((m) => m.id === activePortadaMedia.id)
      ? activePortadaMedia
      : null;

  return {
    conversation,
    recentMessages,
    customerMemory,
    isReactivatedConversation,
    timeSinceLastCustomerMessageHours,
    eligibleMedia,
    guaranteeResendMedia,
    portadaResendMedia,
    linkButtonMedia,
    maxMediaForTurn: eligibleMedia.length > 0 ? maxMediaForTurn : 0,
  };
}

export async function saveMessageAndTouchConversation(params: {
  conversationId: string;
  customerId: string;
  direction: MessageDirection;
  body: string;
  sender: MessageSenderRole;
  commercialStatus: CommercialStatus;
  waMessageId?: string;
  status?: string;
  createdAtIso?: string;
  linkSent?: boolean;
  optOut?: boolean;
  aiActive?: boolean;
  needsHuman?: boolean;
  humanReason?: string;
  productId?: string | null;
  productConfirmed?: boolean;
  extractedCustomerName?: string;
  extractedCustomerCity?: string;
  extractedCustomerCountry?: string;
  expressedPurchaseIntentThisTurn?: boolean;
  presentationIncomplete?: boolean;
  purchaseDeclared?: boolean;
  purchaseDeclaredAt?: string;
  accessNotificationSent?: boolean;
  accessNotificationSentAt?: string;
  inboundImage?: InboundImageAttachment;
}): Promise<MessageRecord> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();
  const now = new Date().toISOString();

  if (params.direction === 'entrante') {
    await reactivateConversationIfInactive(params.conversationId, params.customerId).catch(
      () => undefined,
    );
  } else if (params.commercialStatus === 'compra_confirmada') {
    if (!cachedLifecycleStates) cachedLifecycleStates = {};
    if (cachedLifecycleStates[params.conversationId]?.closedTemporarily) {
      cachedLifecycleStates[params.conversationId] = {
        ...cachedLifecycleStates[params.conversationId],
        closedTemporarily: false,
        closedAt: null,
      };
      await persistLifecycleStatesCache();
    }
  }

  const msgRow = await insertMessageRowAdaptive({
    conversationId: params.conversationId,
    customerId: params.customerId,
    direction: params.direction,
    sender: params.sender,
    body: params.body,
    waMessageId: params.waMessageId,
    status: params.status,
    createdAtIso: params.createdAtIso,
  });

  if (params.inboundImage) {
    const cleanImg = sanitizeInboundImageForCache(params.inboundImage);
    if (cleanImg) {
      if (!cachedInboundImages) cachedInboundImages = {};
      cachedInboundImages[msgRow.id] = cleanImg;
      await persistInboundImagesCache();
    }
  }

  const convPatch: Record<string, unknown> = {
    updated_at: now,
  };
  if (params.direction === 'entrante') {
    convPatch.last_customer_message_at = now;
  }
  if (params.productId) {
    convPatch.product_id = params.productId;
  }
  if (typeof params.linkSent === 'boolean') {
    convPatch.link_sent = params.linkSent;
    if (params.linkSent) {
      convPatch.link_sent_at = now;
    }
  }
  if (typeof params.needsHuman === 'boolean') {
    convPatch.needs_human = params.needsHuman;
  }

  const { error: convErr } = await db
    .from('conversations')
    .update(convPatch)
    .eq('id', params.conversationId);
  if (convErr) throwMappedDbError(convErr, 'Error actualizando conversation');

  const custPatch: Record<string, unknown> = {
    commercial_status: params.commercialStatus,
    last_message_at: now,
    updated_at: now,
  };
  if (params.productId) {
    custPatch.interested_product_id = params.productId;
  }
  if (typeof params.optOut === 'boolean') custPatch.opt_out = params.optOut;
  if (typeof params.aiActive === 'boolean') custPatch.ai_active = params.aiActive;
  if (typeof params.humanReason === 'string') {
    custPatch.internal_notes = params.humanReason.slice(0, 500);
  }
  if (params.extractedCustomerName && params.extractedCustomerName.trim()) {
    custPatch.name = params.extractedCustomerName.trim().slice(0, 150);
  }
  if (params.extractedCustomerCity && params.extractedCustomerCity.trim()) {
    custPatch.city = params.extractedCustomerCity.trim().slice(0, 150);
  }
  if (params.extractedCustomerCountry && params.extractedCustomerCountry.trim()) {
    const normalizedCountry = normalizeCountryValue(params.extractedCustomerCountry);
    if (normalizedCountry) {
      custPatch.country = normalizedCountry.slice(0, 80);
    }
  }

  const { error: custErr } = await db
    .from('customers')
    .update(custPatch)
    .eq('id', params.customerId);
  if (custErr) throwMappedDbError(custErr, 'Error actualizando customer');

  if (
    params.commercialStatus === 'compra_confirmada' ||
    params.commercialStatus === 'compra_reportada' ||
    params.status === 'purchase_access_notification' ||
    params.optOut
  ) {
    await cancelAllPendingTasksForCustomer(params.customerId).catch(() => undefined);
    await defaultRecoveryStore
      .cancelRecoveryForConversation({
        conversationId: params.conversationId,
        resolution: 'resolved',
      })
      .catch(() => undefined);
  }

  await syncCustomerMemoryForConversation({
    conversationId: params.conversationId,
    customerId: params.customerId,
    productConfirmed: params.productConfirmed,
    expressedPurchaseIntentThisTurn: params.expressedPurchaseIntentThisTurn,
    presentationIncomplete: params.presentationIncomplete,
    purchaseDeclared: params.purchaseDeclared,
    purchaseDeclaredAt: params.purchaseDeclaredAt,
    accessNotificationSent: params.accessNotificationSent,
    accessNotificationSentAt: params.accessNotificationSentAt,
  }).catch(() => undefined);

  return mapMessage(msgRow);
}

export async function markConversationHumanAttention(params: {
  conversationId: string;
  customerId: string;
  commercialStatus: CommercialStatus;
  needsHuman: boolean;
  humanReason: string;
}): Promise<void> {
  const db = requireDb();
  const now = new Date().toISOString();

  const { error: convErr } = await db
    .from('conversations')
    .update({
      needs_human: params.needsHuman,
      updated_at: now,
    })
    .eq('id', params.conversationId);
  if (convErr) throwMappedDbError(convErr, 'Error marcando atención humana en conversation');

  const { error: custErr } = await db
    .from('customers')
    .update({
      commercial_status: params.commercialStatus,
      internal_notes: params.humanReason.slice(0, 500),
      updated_at: now,
    })
    .eq('id', params.customerId);
  if (custErr) throwMappedDbError(custErr, 'Error guardando nota de atención humana en customer');
}

export async function toggleConversationAI(
  conversationId: string,
  aiActive: boolean,
): Promise<ConversationRecord> {
  const db = requireDb();
  const now = new Date().toISOString();

  const conv = await getConversationById(conversationId);
  if (!conv) {
    throw new Error('Conversación no encontrada.');
  }

  const { error: custErr } = await db
    .from('customers')
    .update({ ai_active: aiActive, updated_at: now })
    .eq('id', conv.customerId);
  if (custErr) throwMappedDbError(custErr, 'Error actualizando ai_active');

  if (!aiActive) {
    await cancelAllPendingTasksForCustomer(conv.customerId);
  }

  const { error: convErr } = await db
    .from('conversations')
    .update({ updated_at: now })
    .eq('id', conversationId);
  if (convErr) throwMappedDbError(convErr, 'Error tocando conversación');

  const updated = await getConversationById(conversationId);
  if (!updated) throw new Error('Conversación no encontrada.');
  return updated;
}

export async function updateConversationStatus(params: {
  conversationId: string;
  commercialStatus?: CommercialStatus;
  needsHuman?: boolean;
}): Promise<ConversationRecord> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();
  const now = new Date().toISOString();

  const existing = await getConversationById(params.conversationId);
  if (!existing) {
    throw new Error('Conversación no encontrada.');
  }

  const convPatch: Record<string, unknown> = { updated_at: now };
  if (typeof params.needsHuman === 'boolean') {
    convPatch.needs_human = params.needsHuman;
  }

  const { error: convErr } = await db
    .from('conversations')
    .update(convPatch)
    .eq('id', params.conversationId);
  if (convErr) throwMappedDbError(convErr, 'Error actualizando conversación');

  const custPatch: Record<string, unknown> = { updated_at: now };
  if (params.commercialStatus) {
    custPatch.commercial_status = params.commercialStatus;
  }
  if (params.needsHuman === false) {
    custPatch.internal_notes = '';
  }

  const { error: custErr } = await db
    .from('customers')
    .update(custPatch)
    .eq('id', existing.customerId);
  if (custErr) throwMappedDbError(custErr, 'Error actualizando customer');

  if (params.commercialStatus === 'compra_confirmada') {
    if (!cachedLifecycleStates) cachedLifecycleStates = {};
    if (cachedLifecycleStates[params.conversationId]?.closedTemporarily) {
      cachedLifecycleStates[params.conversationId] = {
        ...cachedLifecycleStates[params.conversationId],
        closedTemporarily: false,
        closedAt: null,
      };
      await persistLifecycleStatesCache();
    }
  }

  if (
    params.commercialStatus === 'compra_confirmada' ||
    params.commercialStatus === 'no_interesado'
  ) {
    await cancelAllPendingTasksForCustomer(existing.customerId);
  }

  await syncCustomerMemoryForConversation({
    conversationId: params.conversationId,
    customerId: existing.customerId,
  }).catch(() => undefined);

  const updated = await getConversationById(params.conversationId);
  if (!updated) throw new Error('Conversación no encontrada.');
  return updated;
}

export async function updatePlatformSettings(patch: {
  debounceSeconds?: number;
  introDelayMinutes?: number;
  followup1Hours?: number;
  followup2Hours?: number;
  maxFollowups?: number;
  quietHoursStart?: string;
  quietHoursEnd?: string;
  quietHoursTimezone?: string;
  primaryGeminiModel?: string;
  fallbackGeminiModel?: string;
  sendFallbackWaitMessage?: boolean;
  fallbackWaitMessage?: string;
  welcomeMessage?: string;
  sellerName?: string;
  styleGuide?: string;
  priceFlow?: PriceFlowSetting;
  maxAttemptsPerModel?: number;
  maxRecoveryCycles?: number;
}): Promise<PlatformSettings> {
  const db = requireDb();
  const now = new Date().toISOString();
  const rowsToUpsert: Array<{ key: string; value: unknown; updated_at: string }> = [];

  if (typeof patch.debounceSeconds === 'number') {
    rowsToUpsert.push({
      key: 'debounce_seconds',
      value: Math.min(30, Math.max(1, Math.round(patch.debounceSeconds))),
      updated_at: now,
    });
  }
  if (typeof patch.introDelayMinutes === 'number' && Number.isFinite(patch.introDelayMinutes)) {
    rowsToUpsert.push({
      key: 'intro_delay_minutes',
      value: Math.min(1440, Math.max(1, Math.round(patch.introDelayMinutes))),
      updated_at: now,
    });
  }
  if (typeof patch.followup1Hours === 'number' && Number.isFinite(patch.followup1Hours)) {
    rowsToUpsert.push({
      key: 'followup_1_hours',
      value: Number(Math.min(168, Math.max(0.1, patch.followup1Hours)).toFixed(2)),
      updated_at: now,
    });
  }
  if (typeof patch.followup2Hours === 'number' && Number.isFinite(patch.followup2Hours)) {
    rowsToUpsert.push({
      key: 'followup_2_hours',
      value: Number(Math.min(168, Math.max(0.1, patch.followup2Hours)).toFixed(2)),
      updated_at: now,
    });
  }
  if (typeof patch.followup3Hours === 'number' && Number.isFinite(patch.followup3Hours)) {
    rowsToUpsert.push({
      key: 'followup_3_hours',
      value: Number(Math.min(168, Math.max(0.1, patch.followup3Hours)).toFixed(2)),
      updated_at: now,
    });
  }
  if (typeof patch.followup4Hours === 'number' && Number.isFinite(patch.followup4Hours)) {
    rowsToUpsert.push({
      key: 'followup_4_hours',
      value: Number(Math.min(168, Math.max(0.1, patch.followup4Hours)).toFixed(2)),
      updated_at: now,
    });
  }
  if (typeof patch.maxFollowups === 'number' && Number.isFinite(patch.maxFollowups)) {
    rowsToUpsert.push({
      key: 'max_followups',
      value: Math.min(4, Math.max(0, Math.round(patch.maxFollowups))),
      updated_at: now,
    });
  }
  if (typeof patch.quietHoursStart === 'string') {
    rowsToUpsert.push({
      key: 'quiet_hours_start',
      value: normalizeHHMM(patch.quietHoursStart, DEFAULT_QUIET_HOURS_START),
      updated_at: now,
    });
  }
  if (typeof patch.quietHoursEnd === 'string') {
    rowsToUpsert.push({
      key: 'quiet_hours_end',
      value: normalizeHHMM(patch.quietHoursEnd, DEFAULT_QUIET_HOURS_END),
      updated_at: now,
    });
  }
  if (typeof patch.quietHoursTimezone === 'string') {
    rowsToUpsert.push({
      key: 'quiet_hours_timezone',
      value: normalizeTimeZone(patch.quietHoursTimezone, DEFAULT_QUIET_HOURS_TIMEZONE),
      updated_at: now,
    });
  }
  if (typeof patch.primaryGeminiModel === 'string' && patch.primaryGeminiModel.trim()) {
    rowsToUpsert.push({
      key: 'primary_gemini_model',
      value: DEFAULT_PRIMARY_MODEL,
      updated_at: now,
    });
  }
  if (typeof patch.fallbackGeminiModel === 'string') {
    rowsToUpsert.push({
      key: 'fallback_gemini_model',
      value: DEFAULT_FALLBACK_MODEL,
      updated_at: now,
    });
  }
  if (typeof patch.sendFallbackWaitMessage === 'boolean') {
    rowsToUpsert.push({
      key: 'send_fallback_wait_message',
      value: patch.sendFallbackWaitMessage,
      updated_at: now,
    });
  }
  if (typeof patch.fallbackWaitMessage === 'string') {
    rowsToUpsert.push({
      key: 'fallback_wait_message',
      value: patch.fallbackWaitMessage.trim().slice(0, 300),
      updated_at: now,
    });
  }
  if (typeof patch.welcomeMessage === 'string') {
    rowsToUpsert.push({
      key: 'welcome_message',
      value: patch.welcomeMessage.slice(0, 2000),
      updated_at: now,
    });
  }
  if (typeof patch.sellerName === 'string') {
    rowsToUpsert.push({
      key: 'seller_name',
      value: (patch.sellerName.trim() || DEFAULT_SELLER_NAME).slice(0, 100),
      updated_at: now,
    });
  }
  if (typeof patch.styleGuide === 'string') {
    rowsToUpsert.push({
      key: 'style_guide',
      value: (patch.styleGuide.trim() || DEFAULT_STYLE_GUIDE).slice(0, 15000),
      updated_at: now,
    });
  }
  if (patch.priceFlow !== undefined) {
    rowsToUpsert.push({
      key: 'price_flow',
      value: sanitizePriceFlowSetting(patch.priceFlow),
      updated_at: now,
    });
  }
  if (
    typeof patch.maxAttemptsPerModel === 'number' &&
    Number.isFinite(patch.maxAttemptsPerModel)
  ) {
    rowsToUpsert.push({
      key: 'max_attempts_per_model',
      value: Math.min(5, Math.max(1, Math.round(patch.maxAttemptsPerModel))),
      updated_at: now,
    });
  }
  if (
    typeof patch.maxRecoveryCycles === 'number' &&
    Number.isFinite(patch.maxRecoveryCycles)
  ) {
    rowsToUpsert.push({
      key: 'max_recovery_cycles',
      value: Math.min(10, Math.max(1, Math.round(patch.maxRecoveryCycles))),
      updated_at: now,
    });
  }

  if (rowsToUpsert.length > 0) {
    const { error } = await db.from('settings').upsert(rowsToUpsert, { onConflict: 'key' });
    if (error) throwMappedDbError(error, 'Error guardando settings');
  }

  invalidateActiveCache();
  const { settings } = await getActiveProductAndSettings();
  return settings;
}

export async function getOrCreateSimulatorConversation(
  activeProduct: ProductSheet,
  priceFlowSetting?: PriceFlowSetting,
): Promise<{ customer: CustomerRecord; conversation: ConversationRecord }> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();
  const now = new Date().toISOString();

  let { data: custData, error: custFetchErr } = await db
    .from('customers')
    .select('*')
    .eq('phone', 'SIMULADOR')
    .limit(1)
    .maybeSingle();

  if (custFetchErr) throwMappedDbError(custFetchErr, 'Error buscando cliente simulador');

  if (!custData) {
    const { data, error } = await db
      .from('customers')
      .insert({
        phone: 'SIMULADOR',
        name: null,
        city: null,
        country: null,
        commercial_status: 'nuevo_contacto',
        interested_product_id: activeProduct.id,
        ai_active: true,
        opt_out: false,
        internal_notes: '',
        source: 'simulator',
        last_message_at: now,
        created_at: now,
        updated_at: now,
      })
      .select('*')
      .single();
    if (error) throwMappedDbError(error, 'Error creando cliente simulador');
    custData = data;
  }

  const custRow = custData as CustomerRow;

  const { data: existingConv, error: convFetchErr } = await db
    .from('conversations')
    .select('*')
    .eq('customer_id', custRow.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (convFetchErr) throwMappedDbError(convFetchErr, 'Error buscando conversación simulador');

  if (existingConv) {
    const convRow = existingConv as ConversationRow;
    const [{ data: msgRows }, { data: sendsRows }, { data: mediaRows }, { data: convProdRow }, hasPendingFollowups] =
      await Promise.all([
        db
          .from('messages')
          .select('*')
          .eq('conversation_id', convRow.id)
          .order('created_at', { ascending: true })
          .order('id', { ascending: true }),
        db
          .from('media_sends')
          .select('customer_id, media_id, sent_at')
          .eq('customer_id', custRow.id),
        db
          .from('product_media')
          .select('id, product_id, purpose, title, image_url, caption, when_to_send, is_active, sort_order')
          .eq('product_id', convRow.product_id || activeProduct.id),
        convRow.product_id && convRow.product_id !== activeProduct.id
          ? db.from('products').select('name').eq('id', convRow.product_id).maybeSingle()
          : Promise.resolve({ data: null }),
        hasPendingFollowupsForCustomer(custRow.id, convRow.id).catch(() => false),
      ]);

    const convMsgRows = (msgRows as MessageRow[] | null) || [];
    const resolvedConvProdName =
      ((convProdRow as { name?: string } | null)?.name || '').trim() || activeProduct.name;
    const memory = deriveScopedCustomerMemory({
      isSimulator: true,
      isLatestSimulatorConversation: true,
      conversationId: convRow.id,
      existingMemory: cachedCustomerMemories?.[custRow.id] || null,
      customerId: custRow.id,
      customerName: custRow.name || '',
      customerCity: custRow.city || '',
      customerCountry: custRow.country || '',
      productId: convRow.product_id,
      productName: resolvedConvProdName,
      commercialStatus: sanitizeCommercialStatus(custRow.commercial_status),
      linkSent: Boolean(convRow.link_sent),
      hasPendingFollowups,
      messages: convMsgRows.map(mapMessage),
      mediaSends: ((sendsRows as MediaSendRow[] | null) || []).map(mapMediaSend),
      productMedia: ((mediaRows as ProductMediaRow[] | null) || []).map(mapProductMedia),
    });
    if (!cachedCustomerMemories) cachedCustomerMemories = {};
    cachedCustomerMemories[custRow.id] = memory;

    return {
      customer: mapCustomer(custRow, memory),
      conversation: buildConversationRecord(convRow, custRow, convMsgRows, {
        hasPendingFollowups,
        customerMemory: memory,
        lifecycleMeta: cachedLifecycleStates?.[convRow.id] || null,
      }),
    };
  }

  let flowSetting = priceFlowSetting;
  if (!flowSetting) {
    const state = await getActiveProductAndSettings();
    flowSetting = state.settings.priceFlow;
  }
  const resolvedFlow = resolvePriceFlowForNewConversation(flowSetting);
  const createdConv = await insertConversationWithPriceFlow({
    customerId: custRow.id,
    productId: activeProduct.id,
    resolvedFlow,
    now,
  });

  activeSimulatorMemoryConversationId = createdConv.id;
  const freshMemory = createEmptyCustomerMemory({
    customerId: custRow.id,
    name: custRow.name || '',
    confirmedCountry: custRow.country || '',
    interestedProductId: activeProduct.id,
    interestedProductName: activeProduct.name,
    commercialStatus: sanitizeCommercialStatus(custRow.commercial_status),
    updatedAt: now,
  });
  if (!cachedCustomerMemories) cachedCustomerMemories = {};
  cachedCustomerMemories[custRow.id] = freshMemory;

  return {
    customer: mapCustomer(custRow, freshMemory),
    conversation: buildConversationRecord(createdConv, custRow, [], {
      customerMemory: freshMemory,
      lifecycleMeta: cachedLifecycleStates?.[createdConv.id] || null,
    }),
  };
}

export async function updateSimulatorCustomerCountry(
  activeProduct: ProductSheet,
  countryRaw: string,
): Promise<ConversationRecord> {
  const db = requireDb();
  const { customer, conversation } = await getOrCreateSimulatorConversation(activeProduct);
  const now = new Date().toISOString();
  const normalized = normalizeCountryValue(countryRaw);

  const { error } = await db
    .from('customers')
    .update({
      country: normalized || null,
      updated_at: now,
    })
    .eq('id', customer.id);

  if (error) throwMappedDbError(error, 'Error actualizando país del cliente simulador');

  if (cachedCustomerMemories?.[customer.id]) {
    cachedCustomerMemories[customer.id] = {
      ...cachedCustomerMemories[customer.id],
      confirmedCountry: normalized || '',
      updatedAt: now,
    };
    await persistCustomerMemoriesCache();
  }

  const updated = await getConversationById(conversation.id);
  if (!updated) throw new Error('Conversación del simulador no encontrada.');
  return updated;
}

export async function resetSimulatorConversation(
  activeProduct: ProductSheet,
  priceFlowSetting?: PriceFlowSetting,
): Promise<ConversationRecord> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();
  const { customer } = await getOrCreateSimulatorConversation(activeProduct, priceFlowSetting);
  const now = new Date().toISOString();

  const { data: simConvs } = await db
    .from('conversations')
    .select('id')
    .eq('customer_id', customer.id);

  await db
    .from('conversations')
    .update({ needs_human: false })
    .eq('customer_id', customer.id)
    .eq('needs_human', true);

  await db
    .from('scheduled_tasks')
    .update({ status: 'cancelled' })
    .eq('customer_id', customer.id)
    .eq('status', 'pending');

  await db.from('media_sends').delete().eq('customer_id', customer.id);

  if (cachedCustomerMemories) {
    cachedCustomerMemories[customer.id] = createEmptyCustomerMemory({
      customerId: customer.id,
      interestedProductId: activeProduct.id,
      interestedProductName: activeProduct.name,
      commercialStatus: 'nuevo_contacto',
      updatedAt: now,
    });
    await persistCustomerMemoriesCache();
  }

  if (cachedLifecycleStates && Array.isArray(simConvs)) {
    let changed = false;
    for (const c of simConvs as Array<{ id: string }>) {
      if (cachedLifecycleStates[c.id]) {
        delete cachedLifecycleStates[c.id];
        changed = true;
      }
    }
    if (changed) {
      await persistLifecycleStatesCache();
    }
  }

  const { data: updatedCust, error: custErr } = await db
    .from('customers')
    .update({
      name: null,
      city: null,
      country: null,
      commercial_status: 'nuevo_contacto',
      interested_product_id: activeProduct.id,
      ai_active: true,
      opt_out: false,
      internal_notes: '',
      updated_at: now,
    })
    .eq('id', customer.id)
    .select('*')
    .single();
  if (custErr) throwMappedDbError(custErr, 'Error reiniciando cliente simulador');

  let flowSetting = priceFlowSetting;
  if (!flowSetting) {
    const state = await getActiveProductAndSettings();
    flowSetting = state.settings.priceFlow;
  }
  const resolvedFlow = resolvePriceFlowForNewConversation(flowSetting);
  const newConv = await insertConversationWithPriceFlow({
    customerId: customer.id,
    productId: activeProduct.id,
    resolvedFlow,
    now,
  });
  activeSimulatorMemoryConversationId = newConv.id;

  return buildConversationRecord(newConv, updatedCust as CustomerRow, [], {
    customerMemory: cachedCustomerMemories?.[customer.id] || null,
    lifecycleMeta: null,
  });
}

export async function hasSentIntroInfoBefore(params: {
  customerId: string;
  conversationId: string;
  isSimulator: boolean;
}): Promise<boolean> {
  const db = requireDb();

  let msgQuery = db
    .from('messages')
    .select('id')
    .eq('status', 'intro_info')
    .limit(1);

  msgQuery = params.isSimulator
    ? msgQuery.eq('conversation_id', params.conversationId)
    : msgQuery.eq('customer_id', params.customerId);

  const { data: msgData, error: msgErr } = await msgQuery;
  if (msgErr) throwMappedDbError(msgErr, 'Error verificando mensajes intro_info');
  if (msgData && msgData.length > 0) return true;

  let taskQuery = db
    .from('scheduled_tasks')
    .select('id, status')
    .eq('task_type', 'intro_info')
    .in('status', ['completed', 'sent', 'done'])
    .limit(1);

  taskQuery = params.isSimulator
    ? taskQuery.eq('conversation_id', params.conversationId)
    : taskQuery.eq('customer_id', params.customerId);

  const { data: taskData, error: taskErr } = await taskQuery;
  if (taskErr) throwMappedDbError(taskErr, 'Error verificando tareas intro_info enviadas');
  return Boolean(taskData && taskData.length > 0);
}

export async function scheduleIntroInfoTask(params: {
  customerId: string;
  conversationId: string;
  delayMinutes: number;
  isSimulator?: boolean;
}): Promise<ScheduledTaskRecord | null> {
  const db = requireDb();
  const isSimulator = Boolean(params.isSimulator);

  const alreadySent = await hasSentIntroInfoBefore({
    customerId: params.customerId,
    conversationId: params.conversationId,
    isSimulator,
  });
  if (alreadySent) {
    return null;
  }

  let pendingQuery = db
    .from('scheduled_tasks')
    .select('id, customer_id, conversation_id, task_type, run_at, status, attempts')
    .eq('task_type', 'intro_info')
    .eq('status', 'pending')
    .limit(1);

  pendingQuery = isSimulator
    ? pendingQuery.eq('conversation_id', params.conversationId)
    : pendingQuery.eq('customer_id', params.customerId);

  const { data: existingPending, error: pendErr } = await pendingQuery;
  if (pendErr) throwMappedDbError(pendErr, 'Error verificando tareas intro_info pendientes');
  if (existingPending && existingPending.length > 0) {
    return mapScheduledTask(existingPending[0] as ScheduledTaskRow);
  }

  const delayMs = Math.max(1, Math.round(params.delayMinutes)) * 60 * 1000;
  const runAt = new Date(Date.now() + delayMs).toISOString();

  const { data: inserted, error: insErr } = await db
    .from('scheduled_tasks')
    .insert({
      customer_id: params.customerId,
      conversation_id: params.conversationId,
      task_type: 'intro_info',
      run_at: runAt,
      status: 'pending',
      attempts: 0,
    })
    .select('id, customer_id, conversation_id, task_type, run_at, status, attempts')
    .single();

  if (insErr) throwMappedDbError(insErr, 'Error programando tarea intro_info');
  return mapScheduledTask(inserted as ScheduledTaskRow);
}

export async function cancelPendingIntroTasksForCustomer(
  customerId: string,
  conversationId?: string,
): Promise<number> {
  const db = requireDb();

  let query = db
    .from('scheduled_tasks')
    .update({ status: 'cancelled' })
    .eq('customer_id', customerId)
    .eq('task_type', 'intro_info')
    .eq('status', 'pending');

  if (conversationId) {
    query = query.eq('conversation_id', conversationId);
  }

  const { data, error } = await query.select('id');
  if (error) throwMappedDbError(error, 'Error cancelando tareas intro_info pendientes');
  return (data || []).length;
}

export async function cancelPendingFollowupTasksForCustomer(
  customerId: string,
  conversationId?: string,
): Promise<number> {
  const db = requireDb();

  let query = db
    .from('scheduled_tasks')
    .update({ status: 'cancelled' })
    .eq('customer_id', customerId)
    .in('task_type', ['followup_1', 'followup_2', 'followup_3', 'followup_4'])
    .eq('status', 'pending');

  if (conversationId) {
    query = query.eq('conversation_id', conversationId);
  }

  const { data, error } = await query.select('id');
  if (error) throwMappedDbError(error, 'Error cancelando seguimientos pendientes');
  return (data || []).length;
}

export async function cancelAllPendingTasksForCustomer(
  customerId: string,
  conversationId?: string,
): Promise<number> {
  const db = requireDb();

  let query = db
    .from('scheduled_tasks')
    .update({ status: 'cancelled' })
    .eq('customer_id', customerId)
    .eq('status', 'pending');

  if (conversationId) {
    query = query.eq('conversation_id', conversationId);
  }

  const { data, error } = await query.select('id');
  if (error) throwMappedDbError(error, 'Error cancelando tareas pendientes');
  return (data || []).length;
}

export async function hasPendingFollowupsForCustomer(
  customerId: string,
  conversationId?: string,
): Promise<boolean> {
  const db = requireDb();

  let query = db
    .from('scheduled_tasks')
    .select('id')
    .eq('customer_id', customerId)
    .in('task_type', ['followup_1', 'followup_2', 'followup_3', 'followup_4'])
    .eq('status', 'pending')
    .limit(1);

  if (conversationId) {
    query = query.eq('conversation_id', conversationId);
  }

  const { data, error } = await query;
  if (error) throwMappedDbError(error, 'Error verificando seguimientos pendientes');
  return Boolean(data && data.length > 0);
}

export async function markCustomerCommercialStatus(
  customerId: string,
  commercialStatus: CommercialStatus,
): Promise<void> {
  const db = requireDb();
  const { error } = await db
    .from('customers')
    .update({
      commercial_status: commercialStatus,
      updated_at: new Date().toISOString(),
    })
    .eq('id', customerId);
  if (error) throwMappedDbError(error, 'Error actualizando commercial_status del cliente');
}

export async function scheduleFollowupTasksForCustomer(params: {
  customerId: string;
  conversationId: string;
  lastCustomerMessageAtIso?: string;
  settings: PlatformSettings;
  isSimulator?: boolean;
}): Promise<ScheduledTaskRecord[]> {
  const db = requireDb();
  const scopeConvId = params.isSimulator ? params.conversationId : undefined;

  // Cancel previous pending follow-ups for this customer so only the latest silence sequence stays active
  await cancelPendingFollowupTasksForCustomer(params.customerId, scopeConvId);

  const maxFollowups = Math.min(4, Math.max(0, Math.round(params.settings.maxFollowups)));
  if (maxFollowups <= 0) {
    return [];
  }

  const nowMs = Date.now();
  const anchorMs = params.lastCustomerMessageAtIso
    ? new Date(params.lastCustomerMessageAtIso).getTime()
    : nowMs;
  const windowStartMs = Number.isFinite(anchorMs) ? anchorMs : nowMs;
  const maxConfiguredHours = Math.max(params.settings.followup4Hours || 48, 48);
  const windowEndMs = windowStartMs + (maxConfiguredHours + 72) * 60 * 60 * 1000;

  const quietConfig: QuietHoursConfig = {
    start: params.settings.quietHoursStart,
    end: params.settings.quietHoursEnd,
    timeZone: params.settings.quietHoursTimezone,
  };

  const rowsToInsert: Array<{
    customer_id: string;
    conversation_id: string;
    task_type: 'followup_1' | 'followup_2' | 'followup_3' | 'followup_4';
    run_at: string;
    status: string;
    attempts: number;
  }> = [];

  const target1Ms = windowStartMs + Math.max(0.1, params.settings.followup1Hours) * 60 * 60 * 1000;
  const adjusted1Ms = adjustTimestampForQuietHours({
    targetMs: target1Ms,
    windowStartMs,
    windowEndMs,
    nowMs,
    config: quietConfig,
  });

  if (adjusted1Ms !== null) {
    rowsToInsert.push({
      customer_id: params.customerId,
      conversation_id: params.conversationId,
      task_type: 'followup_1',
      run_at: new Date(adjusted1Ms).toISOString(),
      status: 'pending',
      attempts: 0,
    });
  }

  let adjusted2Ms: number | null = null;
  if (maxFollowups >= 2) {
    const rawTarget2Ms =
      windowStartMs + Math.max(0.1, params.settings.followup2Hours) * 60 * 60 * 1000;
    const minGapAnchorMs = adjusted1Ms !== null ? adjusted1Ms + 60 * 60 * 1000 : windowStartMs;
    const effectiveTarget2Ms = Math.max(rawTarget2Ms, minGapAnchorMs);

    adjusted2Ms = adjustTimestampForQuietHours({
      targetMs: effectiveTarget2Ms,
      windowStartMs: adjusted1Ms !== null ? adjusted1Ms + 60 * 60 * 1000 : windowStartMs,
      windowEndMs,
      nowMs,
      config: quietConfig,
    });

    if (adjusted2Ms !== null && (adjusted1Ms === null || adjusted2Ms > adjusted1Ms + 60_000)) {
      rowsToInsert.push({
        customer_id: params.customerId,
        conversation_id: params.conversationId,
        task_type: 'followup_2',
        run_at: new Date(adjusted2Ms).toISOString(),
        status: 'pending',
        attempts: 0,
      });
    }
  }

  let adjusted3Ms: number | null = null;
  if (maxFollowups >= 3) {
    const rawTarget3Ms =
      windowStartMs + Math.max(0.1, params.settings.followup3Hours) * 60 * 60 * 1000;
    const prevAnchor3Ms = adjusted2Ms ?? adjusted1Ms;
    const minGapAnchor3Ms =
      prevAnchor3Ms !== null ? prevAnchor3Ms + 60 * 60 * 1000 : windowStartMs;
    const effectiveTarget3Ms = Math.max(rawTarget3Ms, minGapAnchor3Ms);

    adjusted3Ms = adjustTimestampForQuietHours({
      targetMs: effectiveTarget3Ms,
      windowStartMs: minGapAnchor3Ms,
      windowEndMs,
      nowMs,
      config: quietConfig,
    });

    if (adjusted3Ms !== null && (prevAnchor3Ms === null || adjusted3Ms > prevAnchor3Ms + 60_000)) {
      rowsToInsert.push({
        customer_id: params.customerId,
        conversation_id: params.conversationId,
        task_type: 'followup_3',
        run_at: new Date(adjusted3Ms).toISOString(),
        status: 'pending',
        attempts: 0,
      });
    }
  }

  if (maxFollowups >= 4) {
    const rawTarget4Ms =
      windowStartMs + Math.max(0.1, params.settings.followup4Hours) * 60 * 60 * 1000;
    const prevAnchor4Ms = adjusted3Ms ?? adjusted2Ms ?? adjusted1Ms;
    const minGapAnchor4Ms =
      prevAnchor4Ms !== null ? prevAnchor4Ms + 60 * 60 * 1000 : windowStartMs;
    const effectiveTarget4Ms = Math.max(rawTarget4Ms, minGapAnchor4Ms);

    const adjusted4Ms = adjustTimestampForQuietHours({
      targetMs: effectiveTarget4Ms,
      windowStartMs: minGapAnchor4Ms,
      windowEndMs,
      nowMs,
      config: quietConfig,
    });

    if (adjusted4Ms !== null && (prevAnchor4Ms === null || adjusted4Ms > prevAnchor4Ms + 60_000)) {
      rowsToInsert.push({
        customer_id: params.customerId,
        conversation_id: params.conversationId,
        task_type: 'followup_4',
        run_at: new Date(adjusted4Ms).toISOString(),
        status: 'pending',
        attempts: 0,
      });
    }
  }

  if (rowsToInsert.length === 0) {
    return [];
  }

  const { data: inserted, error: insErr } = await db
    .from('scheduled_tasks')
    .insert(rowsToInsert)
    .select('id, customer_id, conversation_id, task_type, run_at, status, attempts');

  if (insErr) throwMappedDbError(insErr, 'Error programando tareas de seguimiento');
  return ((inserted as ScheduledTaskRow[]) || []).map(mapScheduledTask);
}

export async function getDuePendingTasks(limit = 20): Promise<ScheduledTaskRecord[]> {
  const db = requireDb();
  const nowIso = new Date().toISOString();

  const { data, error } = await db
    .from('scheduled_tasks')
    .select('id, customer_id, conversation_id, task_type, run_at, status, attempts')
    .eq('status', 'pending')
    .lte('run_at', nowIso)
    .order('run_at', { ascending: true })
    .limit(limit);

  if (error) throwMappedDbError(error, 'Error consultando tareas pendientes vencidas');
  return ((data as ScheduledTaskRow[]) || []).map(mapScheduledTask);
}

let cachedProcessingStatusWord: string | null = 'processing';
let cachedCompletedStatusWord: string | null = 'completed';

export async function claimScheduledTaskAtomically(
  task: ScheduledTaskRecord,
): Promise<ScheduledTaskRecord | null> {
  const db = requireDb();
  const nextAttempts = task.attempts + 1;

  const candidateStatuses = cachedProcessingStatusWord
    ? [
        cachedProcessingStatusWord,
        ...['processing', 'running', 'in_progress'].filter((s) => s !== cachedProcessingStatusWord),
      ]
    : ['processing', 'running', 'in_progress'];

  for (const statusWord of candidateStatuses) {
    const { data, error } = await db
      .from('scheduled_tasks')
      .update({
        status: statusWord,
        attempts: nextAttempts,
      })
      .eq('id', task.id)
      .eq('status', 'pending')
      .eq('attempts', task.attempts)
      .select('id, customer_id, conversation_id, task_type, run_at, status, attempts');

    if (!error) {
      cachedProcessingStatusWord = statusWord;
      if (!data || data.length === 0) {
        return null;
      }
      return mapScheduledTask(data[0] as ScheduledTaskRow);
    }

    if (error.code !== '23514') {
      throwMappedDbError(error, 'Error reclamando tarea programada');
    }
  }

  // Fallback if status check constraint only allows pending/completed/sent/cancelled/failed
  const { data: fallbackData, error: fallbackErr } = await db
    .from('scheduled_tasks')
    .update({
      attempts: nextAttempts,
    })
    .eq('id', task.id)
    .eq('status', 'pending')
    .eq('attempts', task.attempts)
    .select('id, customer_id, conversation_id, task_type, run_at, status, attempts');

  if (fallbackErr) throwMappedDbError(fallbackErr, 'Error reclamando tarea programada');
  if (!fallbackData || fallbackData.length === 0) return null;
  return mapScheduledTask(fallbackData[0] as ScheduledTaskRow);
}

export async function markScheduledTaskFinalStatus(params: {
  taskId: string;
  outcome: 'completed' | 'cancelled' | 'failed' | 'retry';
  attempts?: number;
  nextRunAt?: string;
}): Promise<void> {
  const db = requireDb();

  if (params.outcome === 'retry') {
    const { error } = await db
      .from('scheduled_tasks')
      .update({
        status: 'pending',
        run_at: params.nextRunAt || new Date(Date.now() + 30_000).toISOString(),
        ...(typeof params.attempts === 'number' ? { attempts: params.attempts } : {}),
      })
      .eq('id', params.taskId);
    if (error) throwMappedDbError(error, 'Error reprogramando reintento de tarea');
    return;
  }

  if (params.outcome === 'cancelled' || params.outcome === 'failed') {
    const { error } = await db
      .from('scheduled_tasks')
      .update({
        status: params.outcome,
        ...(typeof params.attempts === 'number' ? { attempts: params.attempts } : {}),
      })
      .eq('id', params.taskId);
    if (error) throwMappedDbError(error, `Error marcando tarea como ${params.outcome}`);
    return;
  }

  const doneWords = cachedCompletedStatusWord
    ? [
        cachedCompletedStatusWord,
        ...['completed', 'sent', 'done'].filter((s) => s !== cachedCompletedStatusWord),
      ]
    : ['completed', 'sent', 'done'];

  let lastErr: { code?: string; message?: string } | null = null;
  for (const word of doneWords) {
    const { error } = await db
      .from('scheduled_tasks')
      .update({
        status: word,
        ...(typeof params.attempts === 'number' ? { attempts: params.attempts } : {}),
      })
      .eq('id', params.taskId);

    if (!error) {
      cachedCompletedStatusWord = word;
      return;
    }
    lastErr = error;
    if (error.code !== '23514') {
      throwMappedDbError(error, 'Error marcando tarea como completada');
    }
  }

  throwMappedDbError(lastErr || { message: 'CHECK constraint violation' }, 'Error finalizando tarea');
}

export async function getScheduledTaskExecutionContext(task: ScheduledTaskRecord): Promise<{
  customer: CustomerRecord | null;
  conversation: ConversationRecord | null;
  messages: MessageRecord[];
  alreadySentIntroInfo: boolean;
  customerMemory: CustomerMemoryRecord | null;
}> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();

  const [custRes, convRes, msgRes, sendsRes, mediaRes, prodsRes] = await Promise.all([
    db.from('customers').select('*').eq('id', task.customerId).maybeSingle(),
    db.from('conversations').select('*').eq('id', task.conversationId).maybeSingle(),
    db
      .from('messages')
      .select('*')
      .eq('conversation_id', task.conversationId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true }),
    db.from('media_sends').select('customer_id, media_id, sent_at').eq('customer_id', task.customerId),
    db.from('product_media').select('id, product_id, purpose, title, image_url, caption, when_to_send, is_active, sort_order'),
    db.from('products').select('id, name'),
  ]);

  if (custRes.error) throwMappedDbError(custRes.error, 'Error cargando customer de tarea');
  if (convRes.error) throwMappedDbError(convRes.error, 'Error cargando conversation de tarea');
  if (msgRes.error) throwMappedDbError(msgRes.error, 'Error cargando messages de tarea');

  const custRow = (custRes.data as CustomerRow | null) || null;
  const convRow = (convRes.data as ConversationRow | null) || null;
  const msgRows = (msgRes.data as MessageRow[]) || [];

  if (!custRow || !convRow) {
    return {
      customer: custRow ? mapCustomer(custRow) : null,
      conversation: null,
      messages: msgRows.map(mapMessage),
      alreadySentIntroInfo: false,
      customerMemory: null,
    };
  }

  const isSimulator =
    (custRow.source || '').toLowerCase() === 'simulator' || custRow.phone === 'SIMULADOR';

  const alreadySentIntroInfo = await hasSentIntroInfoBefore({
    customerId: custRow.id,
    conversationId: convRow.id,
    isSimulator,
  });

  const mappedMessages = msgRows.map(mapMessage);
  const mediaSends = ((sendsRes.data as MediaSendRow[] | null) || []).map(mapMediaSend);
  const productMedia = ((mediaRes.data as ProductMediaRow[] | null) || [])
    .map(mapProductMedia)
    .filter((pm) => pm.productId === convRow.product_id);
  const taskProductName =
    ((prodsRes.data as Array<{ id: string; name: string }> | null) || []).find(
      (p) => p.id === convRow.product_id,
    )?.name || '';

  const customerMemory = deriveScopedCustomerMemory({
    isSimulator,
    isLatestSimulatorConversation: !isSimulator || !activeSimulatorMemoryConversationId || activeSimulatorMemoryConversationId === convRow.id,
    conversationId: convRow.id,
    existingMemory: cachedCustomerMemories?.[custRow.id] || null,
    customerId: custRow.id,
    customerName: custRow.name || '',
    customerCity: custRow.city || '',
    customerCountry: custRow.country || '',
    productId: convRow.product_id,
    productName: taskProductName,
    commercialStatus: sanitizeCommercialStatus(custRow.commercial_status),
    linkSent: Boolean(convRow.link_sent),
    messages: mappedMessages,
    mediaSends,
    productMedia,
  });
  if (!cachedCustomerMemories) cachedCustomerMemories = {};
  if (!isSimulator || activeSimulatorMemoryConversationId === convRow.id) {
    cachedCustomerMemories[custRow.id] = customerMemory;
  }

  return {
    customer: mapCustomer(custRow, customerMemory),
    conversation: buildConversationRecord(convRow, custRow, msgRows, {
      customerMemory,
      lifecycleMeta: cachedLifecycleStates?.[convRow.id] || null,
    }),
    messages: mappedMessages,
    alreadySentIntroInfo,
    customerMemory,
  };
}

export async function advanceSimulatorIntroTaskToNow(
  conversationId: string,
): Promise<ScheduledTaskRecord | null> {
  const db = requireDb();

  const { data: pendingRows, error: fetchErr } = await db
    .from('scheduled_tasks')
    .select('id, customer_id, conversation_id, task_type, run_at, status, attempts')
    .eq('conversation_id', conversationId)
    .eq('task_type', 'intro_info')
    .eq('status', 'pending')
    .order('run_at', { ascending: true })
    .limit(1);

  if (fetchErr) throwMappedDbError(fetchErr, 'Error buscando tarea intro_info del simulador');
  if (!pendingRows || pendingRows.length === 0) return null;

  const taskRow = pendingRows[0] as ScheduledTaskRow;
  const dueRunAt = new Date(Date.now() - 1000).toISOString();

  const { data: updated, error: updErr } = await db
    .from('scheduled_tasks')
    .update({ run_at: dueRunAt })
    .eq('id', taskRow.id)
    .eq('status', 'pending')
    .select('id, customer_id, conversation_id, task_type, run_at, status, attempts')
    .maybeSingle();

  if (updErr) throwMappedDbError(updErr, 'Error adelantando run_at de la tarea del simulador');
  return updated ? mapScheduledTask(updated as ScheduledTaskRow) : null;
}

export async function advanceSimulatorFollowupToNow(
  conversationId: string,
): Promise<ScheduledTaskRecord | null> {
  const db = requireDb();

  const { data: pendingRows, error: fetchErr } = await db
    .from('scheduled_tasks')
    .select('id, customer_id, conversation_id, task_type, run_at, status, attempts')
    .eq('conversation_id', conversationId)
    .in('task_type', ['followup_1', 'followup_2', 'followup_3', 'followup_4'])
    .eq('status', 'pending')
    .order('task_type', { ascending: true })
    .order('run_at', { ascending: true })
    .limit(1);

  if (fetchErr) throwMappedDbError(fetchErr, 'Error buscando seguimiento pendiente del simulador');
  if (!pendingRows || pendingRows.length === 0) return null;

  const taskRow = pendingRows[0] as ScheduledTaskRow;
  const dueRunAt = new Date().toISOString();

  const { data: updated, error: updErr } = await db
    .from('scheduled_tasks')
    .update({ run_at: dueRunAt })
    .eq('id', taskRow.id)
    .eq('status', 'pending')
    .select('id, customer_id, conversation_id, task_type, run_at, status, attempts')
    .maybeSingle();

  if (updErr) throwMappedDbError(updErr, 'Error adelantando run_at del seguimiento en simulador');
  return updated ? mapScheduledTask(updated as ScheduledTaskRow) : null;
}

const PRODUCT_MEDIA_BUCKET = 'product-media';
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES_PER_TURN = 3;
const MAX_IMAGES_PER_CONVERSATION = 3;

function detectImageExtensionFromBuffer(buf: Buffer, declaredMime: string): 'jpg' | 'png' | null {
  const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng =
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a;

  if (isJpeg && (declaredMime === 'image/jpeg' || declaredMime === 'image/jpg')) return 'jpg';
  if (isPng && declaredMime === 'image/png') return 'png';
  if (isJpeg) return 'jpg';
  if (isPng) return 'png';
  return null;
}

export function detectInboundImageFormatFromBuffer(
  buf: Buffer,
  declaredMime: string,
): { ext: 'jpg' | 'png' | 'webp'; mimeType: 'image/jpeg' | 'image/png' | 'image/webp' } | null {
  const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng =
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a;
  const isWebp =
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50;

  const cleanMime = (declaredMime || '').toLowerCase().trim();
  if (isJpeg && (cleanMime === 'image/jpeg' || cleanMime === 'image/jpg')) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }
  if (isPng && cleanMime === 'image/png') {
    return { ext: 'png', mimeType: 'image/png' };
  }
  if (isWebp && cleanMime === 'image/webp') {
    return { ext: 'webp', mimeType: 'image/webp' };
  }
  if (isJpeg) return { ext: 'jpg', mimeType: 'image/jpeg' };
  if (isPng) return { ext: 'png', mimeType: 'image/png' };
  if (isWebp) return { ext: 'webp', mimeType: 'image/webp' };
  return null;
}

export async function uploadInboundCustomerImage(params: {
  conversationId: string;
  fileName?: string;
  mimeType: string;
  base64Data?: string;
  buffer?: Buffer;
}): Promise<{ imageUrl: string; mimeType: string; base64Data: string }> {
  const cleanBase64 = (params.base64Data || '').replace(/^data:[^;]+;base64,/, '').trim();
  const buffer = params.buffer ?? (cleanBase64 ? Buffer.from(cleanBase64, 'base64') : Buffer.alloc(0));
  if (buffer.length === 0) {
    throw new Error('La imagen enviada está vacía.');
  }
  if (buffer.length > MAX_MEDIA_BYTES) {
    throw new Error('La imagen supera el límite máximo permitido de 5 MB.');
  }

  const detected = detectInboundImageFormatFromBuffer(buffer, params.mimeType);
  if (!detected) {
    throw new Error('Formato de imagen no compatible: solo se permiten JPG, PNG o WebP.');
  }

  const finalBase64 = cleanBase64 || buffer.toString('base64');
  const db = getSupabaseAdmin();
  if (db) {
    try {
      const safeBaseName =
        (params.fileName || 'cliente')
          .replace(/\.[^.]+$/, '')
          .replace(/[^a-zA-Z0-9_-]/g, '-')
          .slice(0, 40) || 'cliente';
      const storagePath = `customer-inbound/${params.conversationId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeBaseName}.${detected.ext}`;
      const { error: uploadErr } = await db.storage
        .from(PRODUCT_MEDIA_BUCKET)
        .upload(storagePath, buffer, {
          contentType: detected.mimeType,
          upsert: false,
        });
      if (!uploadErr) {
        const { data: urlData } = db.storage.from(PRODUCT_MEDIA_BUCKET).getPublicUrl(storagePath);
        const publicUrl = (urlData?.publicUrl || '').trim();
        if (publicUrl) {
          return {
            imageUrl: publicUrl,
            mimeType: detected.mimeType,
            base64Data: finalBase64,
          };
        }
      }
    } catch {
      // Fallback below to compact data URL preview if Storage upload fails
    }
  }

  return {
    imageUrl: `data:${detected.mimeType};base64,${finalBase64}`,
    mimeType: detected.mimeType,
    base64Data: finalBase64,
  };
}

export async function updateMessageInboundImageAnalysis(params: {
  messageIds: string[];
  analysis: InboundImageAnalysis;
}): Promise<void> {
  const ids = params.messageIds.map((id) => (id || '').trim()).filter(Boolean);
  if (ids.length === 0) return;

  await ensureMemoryAndLifecycleCacheLoaded();
  if (!cachedInboundImages) cachedInboundImages = {};

  const sanitizedSummary = sanitizeVisualAnalysisText(params.analysis.summary || '');
  const cleanAnalysis: InboundImageAnalysis = {
    category: normalizeInboundImageCategory(params.analysis.category),
    isClear: Boolean(params.analysis.isClear),
    isPaymentReceipt: Boolean(params.analysis.isPaymentReceipt),
    relatedProductId: params.analysis.relatedProductId ?? null,
    ...(params.analysis.relatedProductName
      ? { relatedProductName: params.analysis.relatedProductName.slice(0, 180) }
      : {}),
    summary: sanitizedSummary || 'Imagen analizada correctamente.',
    analyzedAt: params.analysis.analyzedAt || new Date().toISOString(),
  };

  let changed = false;
  for (const id of ids) {
    const existing = cachedInboundImages[id];
    if (!existing) continue;
    cachedInboundImages[id] = {
      ...existing,
      analysis: cleanAnalysis,
    };
    changed = true;
  }

  if (changed) {
    await persistInboundImagesCache();
  }
}

export async function uploadProductMedia(params: {
  productId: string;
  fileName: string;
  mimeType: string;
  base64Data: string;
  purpose: MediaPurpose;
  title: string;
  caption: string;
  whenToSend: string;
  isActive: boolean;
  sortOrder?: number;
}): Promise<ProductMediaRecord> {
  const db = requireDb();

  const cleanBase64 = params.base64Data.replace(/^data:[^;]+;base64,/, '').trim();
  if (!cleanBase64) {
    throw new Error('El archivo de imagen está vacío.');
  }

  const buffer = Buffer.from(cleanBase64, 'base64');
  if (buffer.length === 0) {
    throw new Error('No se pudo decodificar la imagen.');
  }
  if (buffer.length > MAX_MEDIA_BYTES) {
    throw new Error('La imagen supera el límite máximo permitido de 5 MB.');
  }

  const ext = detectImageExtensionFromBuffer(buffer, params.mimeType.toLowerCase());
  if (!ext) {
    throw new Error('Formato inválido: solo se permiten imágenes JPG o PNG.');
  }

  const contentType = ext === 'png' ? 'image/png' : 'image/jpeg';
  const safeBaseName = (params.fileName || 'imagen')
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .slice(0, 48) || 'imagen';
  const storagePath = `${params.productId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeBaseName}.${ext}`;

  const { error: uploadErr } = await db.storage
    .from(PRODUCT_MEDIA_BUCKET)
    .upload(storagePath, buffer, {
      contentType,
      upsert: false,
    });

  if (uploadErr) {
    throw new Error(
      `Error subiendo imagen al bucket "${PRODUCT_MEDIA_BUCKET}" de Supabase Storage: ${uploadErr.message}`,
    );
  }

  const { data: urlData } = db.storage.from(PRODUCT_MEDIA_BUCKET).getPublicUrl(storagePath);
  const publicUrl = (urlData?.publicUrl || '').trim();
  if (!publicUrl) {
    throw new Error('No se pudo obtener la URL pública de la imagen en Supabase Storage.');
  }

  let nextSortOrder = params.sortOrder;
  if (typeof nextSortOrder !== 'number' || !Number.isFinite(nextSortOrder)) {
    const { data: existingRows } = await db
      .from('product_media')
      .select('sort_order')
      .eq('product_id', params.productId)
      .order('sort_order', { ascending: false })
      .limit(1);
    const maxSort = existingRows?.[0]?.sort_order;
    nextSortOrder = typeof maxSort === 'number' && Number.isFinite(maxSort) ? maxSort + 1 : 0;
  }

  const { data: inserted, error: insErr } = await db
    .from('product_media')
    .insert({
      product_id: params.productId,
      purpose: sanitizeMediaPurpose(params.purpose),
      title: params.title.trim().slice(0, 150),
      image_url: publicUrl,
      caption: params.caption.trim().slice(0, 1024),
      when_to_send: params.whenToSend.trim().slice(0, 500),
      is_active: Boolean(params.isActive),
      sort_order: Math.max(0, Math.round(nextSortOrder)),
    })
    .select('id, product_id, purpose, title, image_url, caption, when_to_send, is_active, sort_order')
    .single();

  if (insErr) {
    await db.storage.from(PRODUCT_MEDIA_BUCKET).remove([storagePath]).catch(() => undefined);
    throwMappedDbError(insErr, 'Error guardando registro en product_media');
  }

  return mapProductMedia(inserted as ProductMediaRow);
}

export async function updateProductMedia(
  mediaId: string,
  patch: {
    purpose?: MediaPurpose;
    title?: string;
    caption?: string;
    whenToSend?: string;
    isActive?: boolean;
    sortOrder?: number;
  },
): Promise<ProductMediaRecord> {
  const db = requireDb();
  const updatePayload: Record<string, unknown> = {};

  if (typeof patch.purpose === 'string') {
    updatePayload.purpose = sanitizeMediaPurpose(patch.purpose);
  }
  if (typeof patch.title === 'string') {
    updatePayload.title = patch.title.trim().slice(0, 150);
  }
  if (typeof patch.caption === 'string') {
    updatePayload.caption = patch.caption.trim().slice(0, 1024);
  }
  if (typeof patch.whenToSend === 'string') {
    updatePayload.when_to_send = patch.whenToSend.trim().slice(0, 500);
  }
  if (typeof patch.isActive === 'boolean') {
    updatePayload.is_active = patch.isActive;
  }
  if (typeof patch.sortOrder === 'number' && Number.isFinite(patch.sortOrder)) {
    updatePayload.sort_order = Math.max(0, Math.round(patch.sortOrder));
  }

  const { data, error } = await db
    .from('product_media')
    .update(updatePayload)
    .eq('id', mediaId)
    .select('id, product_id, purpose, title, image_url, caption, when_to_send, is_active, sort_order')
    .single();

  if (error) throwMappedDbError(error, 'Error actualizando product_media');
  return mapProductMedia(data as ProductMediaRow);
}

export async function reorderProductMedia(
  productId: string,
  orderedIds: string[],
): Promise<ProductMediaRecord[]> {
  const db = requireDb();

  for (let i = 0; i < orderedIds.length; i++) {
    const { error } = await db
      .from('product_media')
      .update({ sort_order: i })
      .eq('id', orderedIds[i])
      .eq('product_id', productId);
    if (error) throwMappedDbError(error, 'Error reordenando product_media');
  }

  const { data, error } = await db
    .from('product_media')
    .select('id, product_id, purpose, title, image_url, caption, when_to_send, is_active, sort_order')
    .eq('product_id', productId)
    .order('sort_order', { ascending: true })
    .order('title', { ascending: true });

  if (error) throwMappedDbError(error, 'Error leyendo product_media tras reordenar');
  return ((data as ProductMediaRow[]) || []).map(mapProductMedia);
}

export async function deleteProductMedia(mediaId: string): Promise<void> {
  const db = requireDb();

  const { data: existing, error: fetchErr } = await db
    .from('product_media')
    .select('id, image_url')
    .eq('id', mediaId)
    .maybeSingle();

  if (fetchErr) throwMappedDbError(fetchErr, 'Error buscando imagen en product_media');
  if (!existing) return;

  await db.from('media_sends').delete().eq('media_id', mediaId);

  const { error: delErr } = await db.from('product_media').delete().eq('id', mediaId);
  if (delErr) throwMappedDbError(delErr, 'Error eliminando imagen de product_media');

  const imgUrl = String((existing as { image_url?: string | null }).image_url || '');
  const marker = `/storage/v1/object/public/${PRODUCT_MEDIA_BUCKET}/`;
  const idx = imgUrl.indexOf(marker);
  if (idx >= 0) {
    const objectPath = decodeURIComponent(imgUrl.slice(idx + marker.length).split('?')[0]);
    if (objectPath) {
      await db.storage.from(PRODUCT_MEDIA_BUCKET).remove([objectPath]).catch(() => undefined);
    }
  }
}

export async function getEligibleMediaForTurn(params: {
  productId: string;
  customerId: string;
  conversationId: string;
  aiActive: boolean;
  optOut: boolean;
  within24hWindow: boolean;
}): Promise<{
  eligibleMedia: ProductMediaRecord[];
  guaranteeResendMedia: ProductMediaRecord | null;
  portadaResendMedia: ProductMediaRecord | null;
  linkButtonMedia: ProductMediaRecord | null;
  maxMediaForTurn: number;
}> {
  if (!params.aiActive || params.optOut || !params.within24hWindow) {
    return {
      eligibleMedia: [],
      guaranteeResendMedia: null,
      portadaResendMedia: null,
      linkButtonMedia: null,
      maxMediaForTurn: 0,
    };
  }

  const db = requireDb();
  const [mediaRes, sendsRes, sentMsgsRes] = await Promise.all([
    db
      .from('product_media')
      .select('id, product_id, purpose, title, image_url, caption, when_to_send, is_active, sort_order')
      .eq('product_id', params.productId)
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .order('title', { ascending: true }),
    db.from('media_sends').select('media_id').eq('customer_id', params.customerId),
    db
      .from('messages')
      .select('id')
      .eq('conversation_id', params.conversationId)
      .like('status', 'image:%'),
  ]);

  if (mediaRes.error) throwMappedDbError(mediaRes.error, 'Error leyendo product_media elegible');
  if (sendsRes.error) throwMappedDbError(sendsRes.error, 'Error leyendo media_sends del cliente');
  if (sentMsgsRes.error) throwMappedDbError(sentMsgsRes.error, 'Error contando imágenes de conversación');

  const activeMediaRows = ((mediaRes.data as ProductMediaRow[]) || [])
    .map(mapProductMedia)
    .filter((m) => m.isActive && Boolean(m.imageUrl.trim()));

  const linkButtonMedia = activeMediaRows.find((m) => m.purpose === 'enlace') || null;
  const activeGuaranteeMedia = activeMediaRows.find((m) => m.purpose === 'garantia') || null;
  const activePortadaMedia = activeMediaRows.find((m) => m.purpose === 'portada') || null;

  const imagesInConversation = (sentMsgsRes.data || []).length;
  const remainingConversationBudget = Math.max(
    0,
    MAX_IMAGES_PER_CONVERSATION - imagesInConversation,
  );
  if (remainingConversationBudget <= 0) {
    return {
      eligibleMedia: [],
      guaranteeResendMedia: activeGuaranteeMedia,
      portadaResendMedia: activePortadaMedia,
      linkButtonMedia,
      maxMediaForTurn: 0,
    };
  }

  const alreadySentToCustomer = new Set(
    ((sendsRes.data as Array<{ media_id: string }>) || []).map((r) => r.media_id),
  );

  const eligibleMedia = activeMediaRows.filter(
    (m) => m.purpose !== 'enlace' && !alreadySentToCustomer.has(m.id),
  );

  const maxMediaForTurn =
    eligibleMedia.length > 0 ? Math.min(MAX_IMAGES_PER_TURN, remainingConversationBudget) : 0;

  const guaranteeResendMedia =
    activeGuaranteeMedia && !eligibleMedia.some((m) => m.id === activeGuaranteeMedia.id)
      ? activeGuaranteeMedia
      : null;

  const portadaResendMedia =
    activePortadaMedia && !eligibleMedia.some((m) => m.id === activePortadaMedia.id)
      ? activePortadaMedia
      : null;

  return {
    eligibleMedia,
    guaranteeResendMedia,
    portadaResendMedia,
    linkButtonMedia,
    maxMediaForTurn,
  };
}

export async function recordMediaSend(params: {
  customerId: string;
  mediaId: string;
}): Promise<void> {
  await ensureMemoryAndLifecycleCacheLoaded();
  const db = requireDb();
  const now = new Date().toISOString();

  const { error } = await db.from('media_sends').insert({
    customer_id: params.customerId,
    media_id: params.mediaId,
    sent_at: now,
  });

  if (error && error.code !== '23505') {
    throwMappedDbError(error, 'Error registrando envío en media_sends');
  }

  try {
    const { data: mediaRow } = await db
      .from('product_media')
      .select('purpose')
      .eq('id', params.mediaId)
      .maybeSingle();
    if ((mediaRow as { purpose?: string } | null)?.purpose === 'garantia') {
      if (!cachedCustomerMemories) cachedCustomerMemories = {};
      const current =
        cachedCustomerMemories[params.customerId] ||
        createEmptyCustomerMemory({ customerId: params.customerId, updatedAt: now });
      if (!current.receivedGuaranteeImage) {
        const info = current.receivedInfo.includes('Imagen oficial de garantía')
          ? current.receivedInfo
          : [...current.receivedInfo, 'Imagen oficial de garantía'];
        cachedCustomerMemories[params.customerId] = {
          ...current,
          receivedGuaranteeImage: true,
          receivedInfo: info,
          updatedAt: now,
        };
        await persistCustomerMemoriesCache();
      }
    }
  } catch {
    // Non-fatal memory update
  }
}

export async function recordConversationMediaError(params: {
  customerId: string;
  errorText: string;
}): Promise<void> {
  const db = requireDb();
  const now = new Date().toISOString();
  const { data: existing } = await db
    .from('customers')
    .select('internal_notes')
    .eq('id', params.customerId)
    .maybeSingle();

  const prev = String((existing as { internal_notes?: string | null } | null)?.internal_notes || '').trim();
  const noteLine = `[Imagen no enviada]: ${params.errorText.trim()}`;
  const combined = prev ? `${prev}\n${noteLine}` : noteLine;

  const { error } = await db
    .from('customers')
    .update({
      internal_notes: combined.slice(0, 500),
      updated_at: now,
    })
    .eq('id', params.customerId);

  if (error) {
    console.error('No se pudo registrar error de imagen en internal_notes:', error);
  }
}

export async function saveProductPrice(params: {
  id?: string;
  productId: string;
  countryCode: string;
  countryName: string;
  currency: string;
  amount: number | null;
  displayText: string;
  verifiedAt?: string;
}): Promise<ProductPriceRecord> {
  const db = requireDb();
  const cleanCode = params.countryCode.trim().toUpperCase().slice(0, 10);
  const cleanName = params.countryName.trim().slice(0, 120);
  const cleanCurrency = params.currency.trim().toUpperCase().slice(0, 20);
  const cleanDisplay = params.displayText.trim().slice(0, 80);
  const cleanAmount = parseNullableNumber(params.amount);

  let verifiedIso = new Date().toISOString();
  if (params.verifiedAt && params.verifiedAt.trim()) {
    const parsedMs = Date.parse(params.verifiedAt.trim());
    if (Number.isFinite(parsedMs)) {
      verifiedIso = new Date(parsedMs).toISOString();
    }
  }

  const payload = {
    product_id: params.productId,
    country_code: cleanCode,
    country_name: cleanName,
    currency: cleanCurrency,
    amount: cleanAmount,
    display_text: cleanDisplay,
    verified_at: verifiedIso,
  };

  const hasRealUuidId =
    Boolean(params.id) && !String(params.id).includes(':') && /^[0-9a-f-]{16,}$/i.test(String(params.id));

  let savedRow: ProductPriceRow | null = null;
  if (hasRealUuidId && params.id) {
    const { data, error } = await db
      .from('product_prices')
      .update(payload)
      .eq('id', params.id)
      .eq('product_id', params.productId)
      .select('*')
      .maybeSingle();
    if (error) throwMappedDbError(error, 'Error actualizando precio en product_prices');
    savedRow = (data as ProductPriceRow | null) || null;
  }

  if (!savedRow) {
    const { data: existingByCode, error: findErr } = await db
      .from('product_prices')
      .select('*')
      .eq('product_id', params.productId)
      .eq('country_code', cleanCode)
      .limit(1)
      .maybeSingle();

    if (findErr) throwMappedDbError(findErr, 'Error buscando precio en product_prices');

    if (existingByCode) {
      const { data: updated, error: updErr } = await db
        .from('product_prices')
        .update(payload)
        .eq('product_id', params.productId)
        .eq('country_code', cleanCode)
        .select('*')
        .single();
      if (updErr) throwMappedDbError(updErr, 'Error actualizando precio por país');
      savedRow = updated as ProductPriceRow;
    } else {
      const { data: inserted, error: insErr } = await db
        .from('product_prices')
        .insert(payload)
        .select('*')
        .single();
      if (insErr) throwMappedDbError(insErr, 'Error creando precio en product_prices');
      savedRow = inserted as ProductPriceRow;
    }
  }

  invalidateActiveCache();
  return mapProductPrice(savedRow);
}

export async function deleteProductPrice(params: {
  id?: string;
  productId: string;
  countryCode?: string;
}): Promise<void> {
  const db = requireDb();

  const hasRealUuidId =
    Boolean(params.id) && !String(params.id).includes(':') && /^[0-9a-f-]{16,}$/i.test(String(params.id));

  if (hasRealUuidId && params.id) {
    const { error } = await db
      .from('product_prices')
      .delete()
      .eq('id', params.id)
      .eq('product_id', params.productId);
    if (error) throwMappedDbError(error, 'Error eliminando precio en product_prices');
  } else if (params.countryCode && params.countryCode.trim()) {
    const { error } = await db
      .from('product_prices')
      .delete()
      .eq('product_id', params.productId)
      .eq('country_code', params.countryCode.trim().toUpperCase());
    if (error) throwMappedDbError(error, 'Error eliminando precio por país');
  }

  invalidateActiveCache();
}
