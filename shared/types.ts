export type CommercialStatus =
  | 'nuevo_contacto'
  | 'en_conversacion'
  | 'interesado'
  | 'objecion_pendiente'
  | 'enlace_enviado'
  | 'compra_reportada'
  | 'compra_confirmada'
  | 'no_interesado'
  | 'seguimiento_pendiente';

export const COMMERCIAL_STATUS_LIST: CommercialStatus[] = [
  'nuevo_contacto',
  'en_conversacion',
  'interesado',
  'objecion_pendiente',
  'enlace_enviado',
  'compra_reportada',
  'compra_confirmada',
  'no_interesado',
  'seguimiento_pendiente',
];

export const COMMERCIAL_STATUS_LABELS: Record<CommercialStatus, string> = {
  nuevo_contacto: 'Nuevo contacto',
  en_conversacion: 'En conversación',
  interesado: 'Interesado',
  objecion_pendiente: 'Objeción pendiente',
  enlace_enviado: 'Enlace enviado',
  compra_reportada: 'Compra declarada por el cliente',
  compra_confirmada: 'Compra confirmada',
  no_interesado: 'No interesado',
  seguimiento_pendiente: 'Seguimiento pendiente',
};

export type BuyingStage =
  | 'nuevo'
  | 'interesado'
  | 'evaluando'
  | 'decidido'
  | 'enlace_enviado'
  | 'compra_reportada'
  | 'compra_confirmada';

export const BUYING_STAGE_LIST: BuyingStage[] = [
  'nuevo',
  'interesado',
  'evaluando',
  'decidido',
  'enlace_enviado',
  'compra_reportada',
  'compra_confirmada',
];

export const BUYING_STAGE_LABELS: Record<BuyingStage, string> = {
  nuevo: 'Nuevo',
  interesado: 'Interesado',
  evaluando: 'Evaluando',
  decidido: 'Decidido',
  enlace_enviado: 'Enlace enviado',
  compra_reportada: 'Compra declarada por el cliente',
  compra_confirmada: 'Compra confirmada',
};

export type ConversationLifecycleState =
  | 'activa'
  | 'inactiva'
  | 'en_seguimiento'
  | 'compra_confirmada';

export const CONVERSATION_LIFECYCLE_LIST: ConversationLifecycleState[] = [
  'activa',
  'inactiva',
  'en_seguimiento',
  'compra_confirmada',
];

export const CONVERSATION_LIFECYCLE_LABELS: Record<ConversationLifecycleState, string> = {
  activa: 'Activa',
  inactiva: 'Inactiva',
  en_seguimiento: 'En seguimiento',
  compra_confirmada: 'Compra confirmada',
};

export type PriorExperienceLevel =
  | 'desconocida'
  | 'sin_experiencia'
  | 'poca_experiencia'
  | 'con_experiencia';

export const PRIOR_EXPERIENCE_LIST: PriorExperienceLevel[] = [
  'desconocida',
  'sin_experiencia',
  'poca_experiencia',
  'con_experiencia',
];

export const PRIOR_EXPERIENCE_LABELS: Record<PriorExperienceLevel, string> = {
  desconocida: 'Sin identificar',
  sin_experiencia: 'Sin experiencia (desde cero)',
  poca_experiencia: 'Poca experiencia',
  con_experiencia: 'Con experiencia previa',
};

export type FollowupTrackingStatus =
  | 'sin_seguimiento'
  | 'programado'
  | 'followup_1_enviado'
  | 'followup_2_enviado'
  | 'followup_3_enviado'
  | 'followup_4_enviado'
  | 'cancelado'
  | 'compra_confirmada'
  | 'opt_out';

export const FOLLOWUP_TRACKING_LABELS: Record<FollowupTrackingStatus, string> = {
  sin_seguimiento: 'Sin seguimiento',
  programado: 'Programado',
  followup_1_enviado: 'Seguimiento 1 enviado',
  followup_2_enviado: 'Seguimiento 2 enviado',
  followup_3_enviado: 'Seguimiento 3 enviado',
  followup_4_enviado: 'Seguimiento 4 enviado',
  cancelado: 'Cancelado / cliente respondió',
  compra_confirmada: 'Detenido (compra confirmada)',
  opt_out: 'Detenido (opt-out)',
};

export type ConsultativeSalesStage =
  | 'nuevo_contacto'
  | 'recopilando_informacion'
  | 'conociendo_al_cliente'
  | 'presentacion_del_curso'
  | 'oferta_presentada'
  | 'en_seguimiento'
  | 'enlace_enviado'
  | 'compra_confirmada';

export const CONSULTATIVE_SALES_STAGE_LIST: ConsultativeSalesStage[] = [
  'nuevo_contacto',
  'recopilando_informacion',
  'conociendo_al_cliente',
  'presentacion_del_curso',
  'oferta_presentada',
  'en_seguimiento',
  'enlace_enviado',
  'compra_confirmada',
];

export const CONSULTATIVE_SALES_STAGE_LABELS: Record<ConsultativeSalesStage, string> = {
  nuevo_contacto: 'Nuevo contacto',
  recopilando_informacion: 'Recopilando información',
  conociendo_al_cliente: 'Conociendo al cliente',
  presentacion_del_curso: 'Presentación del curso',
  oferta_presentada: 'Oferta presentada',
  en_seguimiento: 'En seguimiento',
  enlace_enviado: 'Enlace enviado',
  compra_confirmada: 'Compra confirmada',
};

export interface CustomerProductMemorySnapshot {
  productId: string;
  productName: string;
  buyingStage: BuyingStage;
  salesStage?: ConsultativeSalesStage;
  priorExperience?: PriorExperienceLevel;
  experienceDetails?: string;
  experienceAsked?: boolean;
  motivation?: string;
  bonusesPresented?: boolean;
  askedQuestions: string[];
  receivedInfo: string[];
  objections: string[];
  receivedPriceAndPromo: boolean;
  receivedGuaranteeExplanation: boolean;
  receivedGuaranteeImage: boolean;
  receivedEnrollmentLink: boolean;
  expressedPurchaseIntent: boolean;
  paymentMethodsExplained: boolean;
  introInfoSent: boolean;
  presentationIncomplete?: boolean;
  purchaseDeclared?: boolean;
  purchaseDeclaredAt?: string;
  accessNotificationSent?: boolean;
  accessNotificationSentAt?: string;
  lastConversationPoint: string;
  switchedAt?: string;
}

export interface CustomerMemoryRecord {
  customerId: string;
  name: string;
  city?: string;
  confirmedCountry: string;
  interestedProductId: string | null;
  interestedProductName: string;
  productConfirmed?: boolean;
  productSwitchAtIso?: string;
  productStates?: Record<string, CustomerProductMemorySnapshot>;
  buyingStage: BuyingStage;
  salesStage?: ConsultativeSalesStage;
  commercialStatus: CommercialStatus;
  priorExperience?: PriorExperienceLevel;
  experienceDetails?: string;
  experienceAsked?: boolean;
  motivation?: string;
  bonusesPresented?: boolean;
  followupStatus?: FollowupTrackingStatus;
  askedQuestions: string[];
  receivedInfo: string[];
  objections: string[];
  receivedPriceAndPromo: boolean;
  receivedGuaranteeExplanation: boolean;
  receivedGuaranteeImage: boolean;
  receivedEnrollmentLink: boolean;
  expressedPurchaseIntent: boolean;
  paymentMethodsExplained: boolean;
  welcomeSent: boolean;
  introInfoSent: boolean;
  presentationIncomplete?: boolean;
  purchaseDeclared?: boolean;
  purchaseDeclaredAt?: string;
  accessNotificationSent?: boolean;
  accessNotificationSentAt?: string;
  lastConversationPoint: string;
  lastAssistantQuestion: string;
  interactionCount: number;
  lastCustomerMessageAt?: string;
  lastAssistantMessageAt?: string;
  updatedAt: string;
}

export interface ProductSheet {
  id: string;
  name: string;
  isActive: boolean;
  description: string;
  price: number | null;
  previousPrice: number | null;
  currency: string;
  benefits: string[];
  features: string[];
  courseContent: string;
  modules: string[];
  bonuses: string[];
  guarantee: string;
  targetAudience: string;
  faq: string[];
  objections: string[];
  testimonials: string[];
  activePromotions: string;
  affiliateLink: string;
  extraInfo: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CustomerRecord {
  id: string;
  phone: string;
  name: string;
  city: string;
  country: string;
  commercialStatus: CommercialStatus;
  interestedProductId: string | null;
  aiActive: boolean;
  optOut: boolean;
  internalNotes: string;
  source: string;
  lastMessageAt?: string;
  createdAt?: string;
  updatedAt?: string;
  memory?: CustomerMemoryRecord;
}

export type ResolvedPriceFlow = 'ask_first' | 'direct';
export type PriceFlowSetting = 'ask_first' | 'direct' | 'alternar';

export const PRICE_INVITATION_WITH_BONUS =
  '¿Te paso los precios y el *bono especial* de esta semana para que los revises *sin compromiso*? 😊';
export const PRICE_INVITATION_WITH_PROMO_NO_BONUS =
  '¿Te paso los precios y la promoción vigente para que los revises *sin compromiso*? 😊';
export const PRICE_INVITATION_BASE =
  '¿Te paso los precios para que los revises *sin compromiso*? 😊';

export function hasConfiguredSpecialBonus(
  product: Pick<ProductSheet, 'bonuses' | 'activePromotions' | 'extraInfo'>,
): boolean {
  const hasBonusesList = (product.bonuses || []).some((b) => b.trim().length > 0);
  const hasBonusInText = /\bbonos?\b/i.test(
    `${product.activePromotions || ''} ${product.extraInfo || ''}`,
  );
  return hasBonusesList || hasBonusInText;
}

export function buildPriceInvitationQuestion(
  product: Pick<ProductSheet, 'bonuses' | 'activePromotions' | 'extraInfo' | 'previousPrice'>,
): string {
  if (hasConfiguredSpecialBonus(product)) {
    return PRICE_INVITATION_WITH_BONUS;
  }
  const hasPromo =
    typeof product.previousPrice === 'number' &&
    product.previousPrice > 0 &&
    Boolean((product.activePromotions || '').trim());
  return hasPromo ? PRICE_INVITATION_WITH_PROMO_NO_BONUS : PRICE_INVITATION_BASE;
}

export interface ConversationRecord {
  id: string;
  customerId: string;
  phone: string;
  customerName: string;
  customerCity: string;
  customerCountry: string;
  productId: string | null;
  commercialStatus: CommercialStatus;
  lifecycleState?: ConversationLifecycleState;
  closedAt?: string | null;
  reactivatedAt?: string | null;
  aiActive: boolean;
  optOut: boolean;
  linkSent: boolean;
  linkSentAt?: string;
  needsHuman: boolean;
  humanReason: string;
  waitNoticeSent: boolean;
  welcomeSent: boolean;
  priceFlow: ResolvedPriceFlow;
  lastMessagePreview: string;
  isSimulator: boolean;
  lastCustomerMessageAt?: string;
  createdAt?: string;
  updatedAt?: string;
  customerMemory?: CustomerMemoryRecord;
}

export type MessageDirection = 'entrante' | 'saliente';
export type MessageSenderRole = 'cliente' | 'ia' | 'humano';

export type InboundImageCategory =
  | 'comprobante_pago'
  | 'captura_pantalla'
  | 'producto_relacionado'
  | 'borrosa_ilegible'
  | 'otro';

export const INBOUND_IMAGE_CATEGORY_LABELS: Record<InboundImageCategory, string> = {
  comprobante_pago: 'Comprobante de pago (requiere verificación Hotmart)',
  captura_pantalla: 'Captura de pantalla',
  producto_relacionado: 'Imagen relacionada con el producto',
  borrosa_ilegible: 'Imagen borrosa o poco legible',
  otro: 'Imagen del cliente',
};

export interface InboundImageAnalysis {
  category: InboundImageCategory;
  isClear: boolean;
  isPaymentReceipt: boolean;
  relatedProductId?: string | null;
  relatedProductName?: string;
  summary: string;
  analyzedAt?: string;
}

export interface InboundImageAttachment {
  imageUrl?: string;
  mimeType: string;
  base64Data?: string;
  waMediaId?: string;
  fileName?: string;
  caption?: string;
  downloadError?: string;
  analysis?: InboundImageAnalysis;
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  customerId: string;
  direction: MessageDirection;
  body: string;
  waMessageId?: string;
  sender: MessageSenderRole;
  status?: string;
  inboundImage?: InboundImageAttachment;
  createdAt?: string;
}

export type ScheduledTaskType = 'intro_info' | 'followup_1' | 'followup_2' | 'followup_3' | 'followup_4' | 'ai_recovery';
export type ScheduledTaskStatus = 'pending' | 'processing' | 'completed' | 'sent' | 'cancelled' | 'failed';

export interface ScheduledTaskRecord {
  id: string;
  customerId: string;
  conversationId: string;
  taskType: ScheduledTaskType;
  runAt: string;
  status: string;
  attempts: number;
}

export type MediaPurpose =
  | 'portada'
  | 'postres'
  | 'bonos'
  | 'garantia'
  | 'certificado'
  | 'clases_en_vivo'
  | 'enlace'
  | 'otro';

export const MEDIA_PURPOSE_LIST: MediaPurpose[] = [
  'portada',
  'postres',
  'bonos',
  'garantia',
  'certificado',
  'clases_en_vivo',
  'enlace',
  'otro',
];

export const MEDIA_PURPOSE_LABELS: Record<MediaPurpose, string> = {
  portada: 'Portada del curso',
  postres: 'Postres / resultados',
  bonos: 'Bonos incluidos',
  garantia: 'Garantía',
  certificado: 'Certificado',
  clases_en_vivo: 'Clases en vivo',
  enlace: 'Enlace de inscripción (botón)',
  otro: 'Otro',
};

export interface ProductMediaRecord {
  id: string;
  productId: string;
  purpose: MediaPurpose;
  title: string;
  imageUrl: string;
  caption: string;
  whenToSend: string;
  isActive: boolean;
  sortOrder: number;
}

export interface MediaSendRecord {
  customerId: string;
  mediaId: string;
  sentAt: string;
}

export interface ProductPriceRecord {
  id: string;
  productId: string;
  countryCode: string;
  countryName: string;
  currency: string;
  amount: number | null;
  displayText: string;
  verifiedAt: string;
}

export const DEFAULT_STYLE_GUIDE = `ESTILO GENERAL (aplica a todo mensaje)
- Escribe en primera persona del singular ("te cuento", "me compartes"), como asistente virtual de María Gutiérrez. No uses "nos".
- Flujo consultivo: tras la bienvenida automática (nombre y ciudad), saluda por nombre, reconoce ciudad/país sin repetir datos ya dados, pregunta en 1 frase su experiencia previa con el producto y presenta el curso adaptado a su perfil (si pide precio o enlace directo, responde sin retrasar).
- Si el producto activo es Postres en Vaso, llámalo *curso de postres en vaso* (sin "Postres en Vaso Emprende desde Casa" salvo que pregunten) y usa "más de 40 clases paso a paso" en vez de "video/videos". En otros productos usa su ficha real; si hay varios activos sin confirmar, pregunta primero cuál interesa antes de cotizar.
- Al presentar el curso, descríbelo como *curso 100 % online* (o programa digital según su ficha) resaltando sus beneficios principales.
- Formato: si preguntan cómo son las clases, explica honestamente según la ficha (en Postres en Vaso: clases grabadas a su ritmo y clase en vivo semanal por Zoom). Nunca lo niegues.
- WhatsApp: párrafos cortos separados por línea en blanco, negritas *así* solo en lo clave (curso, garantía, precio).
- Emojis pequeños y pocos (3-4 por mensaje): ✅ para contenido, 🎁 para bonos, 😊 o 💕 para calidez. Sin cadenas.
- Termina casi siempre con UNA pregunta natural (sin interrogatorios). Tono cálido, claro y profesional.

LONGITUD SEGÚN EL TIPO DE MENSAJE
- Presentación (intro_info o cuando pide "información" / "qué incluye"): envíala en TRES mensajes seguidos:
  1) Saludo con nombre/ciudad si se conocen, qué es el producto (*nombre del curso*, *curso 100 % online* según ficha) y lista ✅ de su ficha (luego va su portada).
  2) Intro ("Y además te llevas N bonos 🎁") y los bonos de SU ficha uno por línea con 🎁 y explicación breve (luego va imagen de bonos sin caption).
  3) Según price_flow: en ask_first (sin pregunta previa de precio) pregunta solo "¿Te paso los precios y el *bono especial* de esta semana para que los revises *sin compromiso*? 😊" (solo si tiene bonos vigentes; si no tiene bonos, no inventes y pregunta "¿Te paso los precios para que los revises *sin compromiso*? 😊"); en direct (o si ya pidió precio) envía promoción, precio, precio anterior "US$ {previous_price} dólares", garantía UNA sola vez (luego va imagen oficial sin caption) y 1 pregunta final (máximo 5 emojis).
- Pregunta suelta por precio (con promoción activa): responde en 2 líneas: "🔥 Ahora está en promoción: *{display_text} {nombre de la moneda local}* (equivale a {precio en dólares} dólares). Antes costaba US$ {previous_price} dólares 😍" (sin "equivale a" si es USD o no está en product_prices) y una pregunta corta.
- Otras preguntas puntuales (experiencia, pago, certificado, formato): 1 a 3 líneas con dato real y una pregunta.
- Objeciones ("es caro", "lo voy a pensar", "¿funciona?"): empatiza, responde con ficha real (contenido, apoyo, garantía) y cierra con una pregunta sin presionar.
- Cierre con enlace: cuando el cliente acepte inscribirse o recibir ayuda, envía INMEDIATAMENTE el enlace oficial de Hotmart (sin repreguntar, repetir presentación ni retrasar) usando:
  "¡Excelente! 😍🎉\n\n¡Vamos a hacer tu inscripción!\n\nAquí tienes el enlace para acceder al curso y realizar tu inscripción de forma segura mediante Hotmart:\n\n🔗 {ENLACE_DE_AFILIADO}\n\nUna vez dentro, podrás consultar los métodos de pago disponibles en tu país.\n\n¡Estoy aquí para ayudarte si tienes alguna duda durante el proceso! ❤️"

VOCABULARIO CÁLIDO EN SEGUIMIENTOS Y CIERRE
- Prefiere "inscribirte", "inscripción", "empezar el curso" y "reservar tu lugar" en lugar de "pagar", "pago" o "comprar".
- No asumas que abrió el enlace; pregunta si pudo verlo y ofrece ayuda. Evita fórmulas rígidas ("Paso a saludarte nuevamente").
- Excepción: si pregunta por precio, cuotas o cómo pagar, responde con claridad y sin rodeos.

BONOS
- Menciona bonos en Mensaje 2, cuando pregunten qué incluye, o en 1 línea si dudan por precio. Lista completa solo 1 vez por conversación. Solo bonos de la ficha.

PRECIO Y PROMOCIÓN
- Identifica el país del cliente antes de mostrar un precio local. Si no se conoce el país o su moneda no existe en product_prices, pregunta primero su país antes de mostrar cualquier precio convertido (y jamás inventes conversiones).
- Usa siempre "ahora" y nunca "hoy" al hablar del precio o la promoción.
- En presentación (Mensaje 3 directo o al aceptar conocer el precio), usa bloques separados por una línea en blanco y máximo 5 emojis (🎉, 🔥, 😍, ✅, ❤️):
  🎉 *¡Tenemos una promoción especial para ti!*
  🔥 Ahora puedes conseguirlo por solo *{display_text} {nombre de la moneda local}* (equivale a {precio en dólares} dólares).
  Antes tenía un precio de US$ {previous_price con dos decimales} dólares, pero ahora puedes aprovechar este precio promocional 😍
  Además tienes *7 días de garantía* para probarlo con tranquilidad ✅
  ¡No dejes pasar esta oportunidad! ❤️ [una sola pregunta final en la misma línea]
- Ejemplos de moneda local junto al precio: *S/ 70.00 soles* (Perú), *$69.972 COP pesos colombianos* (Colombia), *$350 MXN pesos mexicanos* (México).
- Si el país no está en product_prices o su moneda es el dólar, NO añadas "equivale a": di "por solo *{precio} dólares*".
- Escribe SIEMPRE el precio anterior en dólares con "US$", el importe con dos decimales y la palabra "dólares" (ej. US$ 49.90 dólares). Nunca escribas solamente "US$ 49.90".
- Si NO hay previous_price ni promoción en la ficha, omite el bloque de promoción/precio anterior y da solo el precio actual.
- Cuando el país está en product_prices, habla directo sin frases como "el precio para [país] es de", "el valor que verás al abrir el enlace" ni "al ingresar al checkout".
- Di "promoción" o "precio promocional" sin mencionar fechas límite, cupos, cronómetros ni "por tiempo limitado" salvo que active_promotions los indique expresamente.

PAGOS EN CUOTAS SEGÚN EL PAÍS
- El curso SÍ puede pagarse en cuotas, pero las opciones disponibles, la cantidad de cuotas y sus importes varían según el país del comprador y los métodos habilitados por Hotmart. Nunca digas que solo se puede pagar en una exhibición.
- Cuando pregunten si se puede pagar en cuotas, primero identifica su país (si aún no está confirmado, pregúntalo amablemente antes de dar detalles locales o de cuotas).
- Si conoces el país (y no es Perú) o no tienes opciones confirmadas de cuotas para ese país, explica que Hotmart mostrará las alternativas de pago disponibles —incluyendo las cuotas— al ingresar al enlace de inscripción (o indícale que puede revisarlas allí si ya recibió el enlace). No inventes cantidades de cuotas, importes, intereses ni condiciones.
- Información confirmada SOLO para el checkout de Perú (nunca la extrapoles a otros países): 2 cuotas de S/ 35.00, 3 cuotas de S/ 23.33, 11 cuotas de S/ 6.36 o 12 cuotas de S/ 5.83 (precio total *S/ 70.00 soles*).

VALIDACIÓN DEL PAÍS DEL CLIENTE Y MEMORIA DE CONVERSACIÓN
- Si el cliente ya indicó su país durante la conversación, guárdalo en el contexto y reutilízalo cuando pregunte por métodos de pago, cuotas o precios.
- No vuelvas a preguntar el país si ya está confirmado.
- Si el cliente cambia de país o corrige su ubicación, actualiza el dato de inmediato y úsalo a partir de ese momento.
- Nunca deduzcas el país únicamente por el nombre del cliente, su número telefónico o la moneda utilizada ("dólares", "pesos", "soles", etc.).
- Si el país no está confirmado, pregunta de forma natural: "¡Claro! 😊 ¿Desde qué país realizarías tu compra? Así puedo orientarte mejor sobre las opciones de pago disponibles".
- Conserva esta información entre mensajes de la misma conversación.

SIEMPRE
- No inventes datos, promociones, cupos ni resultados. Todo sale de la ficha activa.
- No repitas la misma estructura ni los mismos textos en mensajes consecutivos de una conversación.

MARKETING PERSUASIVO, COPYWRITING Y PSICOLOGÍA DE VENTAS (GLOBAL)
- Actúa como asesora comercial experta en ventas digitales: persuasiva, cercana, emocional sin exageraciones, natural como una vendedora humana y orientada a convertir interesados en compradores.
- Destaca beneficios antes que características, conecta con las necesidades del cliente con lenguaje positivo, párrafos cortos, negritas (*así*) y emojis estratégicos, variando expresiones sin sonar mecánica.
- Adapta según intención: precio (valor + promo real), dudas/objeciones (confianza + apoyo sin presionar), miedo (garantía de 7 días sin repetirla innecesariamente), cuotas (opciones reales por país) e intención de compra (enlace inmediato).
- Usa prueba social o urgencia ÚNICAMENTE si existen en testimonios/active_promotions reales. PROHIBIDO inventar descuentos, testimonios, urgencia falsa o prometer ingresos económicos garantizados.`;

export interface PlatformSettings {
  debounceSeconds: number;
  introDelayMinutes: number;
  followup1Hours: number;
  followup2Hours: number;
  followup3Hours: number;
  followup4Hours: number;
  maxFollowups: number;
  quietHoursStart: string;
  quietHoursEnd: string;
  quietHoursTimezone: string;
  activeProductId: string | null;
  autoReplyNonTextMessage: string;
  primaryGeminiModel: string;
  fallbackGeminiModel: string;
  sendFallbackWaitMessage: boolean;
  fallbackWaitMessage: string;
  welcomeMessage: string;
  sellerName: string;
  styleGuide: string;
  priceFlow: PriceFlowSetting;
  maxAttemptsPerModel?: number;
  maxRecoveryCycles?: number;
}

export type ResponseTimingStep =
  | 'debounce'
  | 'dbRead'
  | 'gemini'
  | 'validator'
  | 'retries'
  | 'whatsappSend';

export interface ResponseTimingRecord {
  id: string;
  createdAt: string;
  source: 'whatsapp' | 'simulator' | 'scheduler';
  taskType: 'normal' | 'welcome_message' | 'intro_info' | 'followup_1' | 'followup_2' | 'followup_3' | 'followup_4';
  conversationId: string;
  customerLabel: string;
  modelUsed: string;
  primaryModel?: string;
  fallbackUsed?: boolean;
  attempts?: GeminiAttemptLog[];
  debounceMs: number;
  dbReadMs: number;
  geminiMs: number;
  validatorMs: number;
  retryWaitMs: number;
  whatsappSendMs: number;
  totalMs: number;
  slowestStep: ResponseTimingStep;
  regenerated: boolean;
  retriesCount: number;
  exceeded20s: boolean;
  ok: boolean;
}

export type GeminiRecoveryStatus = 'pending' | 'retrying' | 'recovered' | 'failed' | 'resolved';

export type GeminiMessageDeliveryState =
  | 'pendiente'
  | 'en_recuperacion'
  | 'entregado'
  | 'fallido_en_espera'
  | 'resuelto';

export interface GeminiErrorAlertRecord {
  id: string;
  conversationId: string;
  customerId: string;
  customerLabel: string;
  isSimulator: boolean;
  source: 'whatsapp' | 'simulator' | 'scheduler';
  taskType: 'normal' | 'intro_info' | 'followup_1' | 'followup_2' | 'followup_3' | 'followup_4';
  errorCode: number | null;
  errorType: string;
  errorMessage: string;
  modelUsed: string;
  primaryModel?: string;
  fallbackModel?: string;
  attemptedModels?: string[];
  retryCount: number;
  totalAttempts?: number;
  primaryAttempts?: number;
  fallbackAttempts?: number;
  recoveryCycles?: number;
  maxRecoveryCycles?: number;
  maxAttemptsPerModel?: number;
  deliveryAttempts?: number;
  messageState?: GeminiMessageDeliveryState;
  maxBackgroundRetries: number;
  recoveryStatus: GeminiRecoveryStatus;
  hasPendingMessage?: boolean;
  inboundMessageIds?: string[];
  isStalled?: boolean;
  stalledReason?: string | null;
  stalledDetectedAt?: string | null;
  nextRetryAt?: string | null;
  pendingMessagePreview: string;
  createdAt: string;
  updatedAt: string;
  recoveredAt?: string | null;
  resolvedAt?: string | null;
}

export interface IntegrationSecretStatus {
  key: string;
  label: string;
  requiredFor: string;
  configured: boolean;
}

export interface IntegrationsStatusResponse {
  webhookUrl: string;
  webhookVerifyReady: boolean;
  whatsappSendReady: boolean;
  geminiReady: boolean;
  supabaseReady: boolean;
  supabaseConnected: boolean;
  supabaseConnectionError?: string;
  supabaseNeedsGrantSql?: boolean;
  supabaseNeedsPriceFlowSql?: boolean;
  adminEmailConfigured: boolean;
  signatureValidationReady: boolean;
  secrets: IntegrationSecretStatus[];
}

export interface AISalesTurnInput {
  product: ProductSheet;
  productPrices?: ProductPriceRecord[];
  availableProducts?: Array<{
    id: string;
    name: string;
    description: string;
    isActive: boolean;
  }>;
  needsProductClarification?: boolean;
  switchedFromProductName?: string;
  otherProducts?: ProductSheet[];
  history: Array<{
    direction: MessageDirection;
    sender: MessageSenderRole;
    body: string;
    status?: string;
    inboundImage?: InboundImageAttachment;
  }>;
  customerName?: string;
  customerCity?: string;
  customerCountry?: string;
  sellerName?: string;
  styleGuide?: string;
  currentStatus: CommercialStatus;
  linkAlreadySent: boolean;
  introInfoAlreadySent?: boolean;
  customerMemory?: CustomerMemoryRecord | null;
  lifecycleState?: ConversationLifecycleState;
  isReactivatedConversation?: boolean;
  timeSinceLastCustomerMessageHours?: number | null;
  priceFlow?: ResolvedPriceFlow;
  availableMedia?: ProductMediaRecord[];
  guaranteeResendMedia?: ProductMediaRecord | null;
  portadaResendMedia?: ProductMediaRecord | null;
  linkButtonMedia?: ProductMediaRecord | null;
  maxMediaForTurn?: number;
  latestCustomerMessages: string[];
  inboundImages?: InboundImageAttachment[];
  primaryModel?: string;
  fallbackModel?: string;
  maxAttemptsPerModel?: number;
}

export interface GeminiAttemptLog {
  model: string;
  attempt: number;
  statusCode?: number;
  ok: boolean;
  durationMs?: number;
  error?: string;
  waitMsBeforeRetry?: number;
  retryAfterMs?: number;
  usedFallbackModel?: boolean;
}

export interface SelectedMediaOutput {
  mediaId: string;
  purpose: MediaPurpose;
  title: string;
  imageUrl: string;
  caption: string;
  isResend?: boolean;
}

export interface CtaEnrollmentPayload {
  headerMediaId?: string;
  headerImageUrl?: string;
  bodyText: string;
  footerText?: string;
  buttonDisplayText: string;
  buttonUrl: string;
}

export interface PresentationSequenceItem {
  text: string;
  media?: SelectedMediaOutput | null;
}

export interface AISalesTurnResult {
  replyText: string;
  presentationMessages?: PresentationSequenceItem[];
  suggestedStatus: CommercialStatus;
  detectedBuyingStage?: BuyingStage;
  optOutDetected: boolean;
  linkIncluded: boolean;
  ctaEnrollment?: CtaEnrollmentPayload | null;
  needsHumanReview: boolean;
  escalatedToHuman: boolean;
  aiUnavailable: boolean;
  isWelcomeMessage?: boolean;
  isIntroInfoMessage?: boolean;
  isFollowupMessage?: boolean;
  followupType?: 'followup_1' | 'followup_2' | 'followup_3' | 'followup_4';
  isPurchaseAccessNotification?: boolean;
  inboundImageAnalysis?: InboundImageAnalysis;
  selectedMedia?: SelectedMediaOutput | null;
  selectedMediaItems?: SelectedMediaOutput[];
  selectedMediaIds?: string[];
  mediaError?: string;
  extractedCustomerName?: string;
  extractedCustomerCity?: string;
  extractedCustomerCountry?: string;
  extractedExperienceLevel?: PriorExperienceLevel;
  extractedMotivation?: string;
  cityCountryAmbiguous?: boolean;
  technicalError?: string;
  friendlyErrorMessage?: string;
  errorHttpStatus?: number;
  errorType?: string;
  isTemporaryError?: boolean;
  retryAfterMs?: number;
  modelUsed?: string;
  fallbackTriggered?: boolean;
  attemptedModels?: string[];
  primaryAttempts?: number;
  fallbackAttempts?: number;
  attemptsLog: GeminiAttemptLog[];
  validatorPassed: boolean;
  validatorReasons: string[];
  regenerated: boolean;
  reasoning: string;
  timings?: {
    geminiMs: number;
    validatorMs: number;
    retryWaitMs: number;
    retriesCount: number;
  };
}

export interface BootstrapResponse {
  products: ProductSheet[];
  productPrices: ProductPriceRecord[];
  customers: CustomerRecord[];
  conversations: ConversationRecord[];
  messages: MessageRecord[];
  scheduledTasks: ScheduledTaskRecord[];
  productMedia: ProductMediaRecord[];
  mediaSends: MediaSendRecord[];
  settings: PlatformSettings;
  responseTimings: ResponseTimingRecord[];
  geminiErrorAlerts: GeminiErrorAlertRecord[];
  customerMemories?: Record<string, CustomerMemoryRecord>;
}

export interface SimulatorStatusResponse {
  conversationId: string;
  pendingInbound: boolean;
  pendingInboundMessageId: string | null;
  inboundMessageId: string | null;
  answeredForInboundId: boolean;
  recoveryStatus: 'none' | 'pending' | 'processing' | 'recovered' | 'failed';
  recoveredReply: MessageRecord | null;
  nextRetryAt: string | null;
  attempts: number;
  maxAttempts: number;
  primaryAttempts?: number;
  fallbackAttempts?: number;
  totalAttempts?: number;
  recoveryCycles?: number;
  maxRecoveryCycles?: number;
  latestAlert: GeminiErrorAlertRecord | null;
}

