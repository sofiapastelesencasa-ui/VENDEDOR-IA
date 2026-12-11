import { GoogleGenAI, Type } from '@google/genai';
import type {
  CommercialStatus,
  InboundImageAnalysis,
  InboundImageAttachment,
  InboundImageCategory,
  ProductSheet,
} from '../../shared/types.ts';
import { getServerSecrets } from '../config/env.ts';

const ALLOWED_INBOUND_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_RECOVERY_IMAGE_FETCH_BYTES = 5 * 1024 * 1024;
const DEFAULT_IMAGE_ANALYSIS_MODEL = 'gemini-3.1-flash-lite';

export function normalizeInboundImageCategory(
  raw: unknown,
  fallback: InboundImageCategory = 'otro',
): InboundImageCategory {
  if (
    raw === 'comprobante_pago' ||
    raw === 'captura_pantalla' ||
    raw === 'producto_relacionado' ||
    raw === 'borrosa_ilegible' ||
    raw === 'otro'
  ) {
    return raw;
  }
  return fallback;
}

/**
 * Redacts sensitive personal or financial identifiers before persisting visual analysis
 * into conversation history or reusing it across turns.
 */
export function sanitizeVisualAnalysisText(rawText: string): string {
  let out = (rawText || '').replace(/\s+/g, ' ').trim();
  if (!out) return '';

  // Mask email addresses
  out = out.replace(
    /\b([a-zA-Z0-9._%+-]{1,3})[a-zA-Z0-9._%+-]*@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g,
    (_m, prefix: string, domain: string) => `${prefix[0] || '*'}***@${domain}`,
  );

  // Mask CVV / security codes if mentioned
  out = out.replace(
    /\b(cvv|cvc|c[oó]digo\s+de\s+seguridad|pin)\s*[:#-]?\s*\d{3,6}\b/gi,
    (_m, label: string) => `${label}: [oculto]`,
  );

  // Mask long card / account / CCI / CLABE / document numeric sequences (7+ digits with optional separators)
  out = out.replace(/\b(?:\d[\s-]?){7,22}\d\b/g, (match) => {
    const digits = match.replace(/[^\d]/g, '');
    if (digits.length < 8) return match;
    const last4 = digits.slice(-4);
    return `****${last4}`;
  });

  // Mask alphanumeric document / transaction IDs labeled as DNI/CC/CURP/RFC/NIT/RUC/operación
  out = out.replace(
    /\b(dni|c[eé]dula|curp|rfc|pasaporte|documento|cuenta|clabe|cci|tarjeta|n[uú]mero\s+de\s+operaci[oó]n|referencia)\s*[:#-]?\s*[A-Za-z0-9-]{6,24}\b/gi,
    (_m, label: string) => `${label}: [protegido]`,
  );

  return out.slice(0, 420);
}

export function isPaymentReceiptHintInText(messages: string[]): boolean {
  const joined = (messages || []).join(' ');
  return /\b(?:comprobante|voucher|baucher|recibo|transferencia|dep[oó]sito|captura\s+(?:de\s+)?(?:pago|transferencia|dep[oó]sito|compra)|constancia\s+de\s+pago|ya\s+pagu[eé]\s+mira|mira\s+mi\s+(?:pago|comprobante))\b/i.test(
    joined,
  );
}

export function buildImageInlineDataParts(
  attachments: InboundImageAttachment[],
): Array<{ inlineData: { mimeType: string; data: string } }> {
  const parts: Array<{ inlineData: { mimeType: string; data: string } }> = [];
  for (const item of attachments) {
    const cleanBase64 = (item.base64Data || '')
      .replace(/^data:[^;]+;base64,/, '')
      .trim();
    const mimeType = (item.mimeType || 'image/jpeg').toLowerCase().trim();
    if (!cleanBase64 || !ALLOWED_INBOUND_MIMES.has(mimeType)) continue;
    parts.push({
      inlineData: {
        mimeType,
        data: cleanBase64,
      },
    });
  }
  return parts;
}

function isSafeStorageFetchUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    const configuredSupabaseUrl = process.env.SUPABASE_URL?.trim();
    let configuredSupabaseHost = '';
    if (configuredSupabaseUrl) {
      try {
        configuredSupabaseHost = new URL(configuredSupabaseUrl).hostname.toLowerCase();
      } catch {
        configuredSupabaseHost = '';
      }
    }
    if (configuredSupabaseHost && host === configuredSupabaseHost) {
      return true;
    }
    return host.endsWith('.supabase.co') || host.endsWith('.supabase.in');
  } catch {
    return false;
  }
}

export async function resolveInboundImageInlineData(
  attachments: InboundImageAttachment[],
  fetchFn: typeof fetch = fetch,
): Promise<InboundImageAttachment[]> {
  const resolved: InboundImageAttachment[] = [];

  for (const item of attachments) {
    if (item.base64Data && item.base64Data.trim()) {
      const cleanBase64 = item.base64Data.replace(/^data:[^;]+;base64,/, '').trim();
      resolved.push({
        ...item,
        mimeType: ALLOWED_INBOUND_MIMES.has((item.mimeType || '').toLowerCase())
          ? item.mimeType.toLowerCase()
          : 'image/jpeg',
        base64Data: cleanBase64,
      });
      continue;
    }

    const url = (item.imageUrl || '').trim();
    if (!url) {
      resolved.push(item);
      continue;
    }

    const dataUriMatch = url.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (dataUriMatch) {
      resolved.push({
        ...item,
        mimeType: dataUriMatch[1].toLowerCase(),
        base64Data: dataUriMatch[2].replace(/\s+/g, ''),
      });
      continue;
    }

    if (!isSafeStorageFetchUrl(url)) {
      resolved.push(item);
      continue;
    }

    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) {
        resolved.push(item);
        continue;
      }
      const arr = await res.arrayBuffer();
      if (arr.byteLength === 0 || arr.byteLength > MAX_RECOVERY_IMAGE_FETCH_BYTES) {
        resolved.push(item);
        continue;
      }
      const contentTypeHeader = (res.headers.get('content-type') || item.mimeType || 'image/jpeg')
        .split(';')[0]
        .trim()
        .toLowerCase();
      const safeMime = ALLOWED_INBOUND_MIMES.has(contentTypeHeader)
        ? contentTypeHeader
        : 'image/jpeg';
      resolved.push({
        ...item,
        mimeType: safeMime,
        base64Data: Buffer.from(arr).toString('base64'),
      });
    } catch {
      resolved.push(item);
    }
  }

  return resolved;
}

export function buildMultimodalPromptInstruction(params: {
  product: ProductSheet;
  otherProducts?: ProductSheet[];
  attachments: InboundImageAttachment[];
  currentStatus: CommercialStatus;
}): string {
  const count = params.attachments.length;
  const downloadFailedCount = params.attachments.filter((a) => a.downloadError || !a.base64Data).length;
  const catalogNames = [params.product, ...(params.otherProducts || [])]
    .filter((p) => p.isActive)
    .map((p) => `"${p.name}"`)
    .join(', ');

  if (downloadFailedCount > 0 && downloadFailedCount === count) {
    return `\nATENCIÓN MULTIMODAL (IMAGEN NO DISPONIBLE):
- El cliente envió una imagen por WhatsApp, pero no pudo descargarse correctamente para visualizarla en este momento.
- PROHIBIDO inventar qué había en la imagen.
- Pídele amablemente que vuelva a enviarla o que te cuente por texto qué necesita para ayudarle enseguida.
- En el JSON: marca imageCategory = "borrosa_ilegible", imageIsClear = false, imageIsPaymentReceipt = false y imageObservationSummary = "Imagen no pudo descargarse ni visualizarse claramente; se pidió reenvío al cliente.".`;
  }

  return `\nCAPACIDAD MULTIMODAL — ANÁLISIS REAL DE IMÁGENES ENVIADAS POR EL CLIENTE:
- El cliente adjuntó ${count} imagen(es) en este turno. Obsérvalas directamente y analízalas con honestidad y precisión.
- Productos activos en el catálogo: ${catalogNames || `"${params.product.name}"`}.
- Clasifica la imagen en uno de estos valores en "imageCategory":
  * "comprobante_pago": captura o foto de voucher, transferencia, recibo o comprobante de pago de Hotmart/banco.
  * "captura_pantalla": captura de pantalla de error de checkout, página del curso, mensaje o duda técnica.
  * "producto_relacionado": foto real relacionada con alguno de los cursos del catálogo (por ejemplo postres, ingredientes, materiales, trabajo hecho por el cliente, portada).
  * "borrosa_ilegible": foto borrosa, oscura, pixelada, cortada o imposible de interpretar con seguridad.
  * "otro": cualquier otra imagen comprensible.
- REGLAS OBLIGATORIAS SOBRE IMÁGENES:
  1. HONESTIDAD VISUAL (PROHIBIDO INVENTAR): Describe o comenta ÚNICAMENTE lo que realmente se distingue en la imagen. Si un dato no se lee, dilo o no lo inventes.
  2. IMÁGENES BORROSAS O POCO CLARAS (imageIsClear = false): Si la imagen está borrosa, muy oscura, cortada o no se distingue con claridad qué es o qué dice, marca imageIsClear = false y imageCategory = "borrosa_ilegible", NO adivines datos y pídele amablemente al cliente que envíe otra fotografía más clara o nítida para poder ayudarle bien.
  3. COMPROBANTES DE PAGO (REGLA CRÍTICA):
     - Si la imagen parece un comprobante/voucher/transferencia/recibo de pago, marca imageIsPaymentReceipt = true y imageCategory = "comprobante_pago".
     - NUNCA marques suggestedStatus = "compra_confirmada" ni afirmes que la compra ya quedó confirmada o aprobada únicamente por recibir una imagen de comprobante.
     - La confirmación real de compra requiere verificación real de Hotmart (${params.currentStatus === 'compra_confirmada' ? 'el estado ya estaba confirmado previamente en sistema' : 'marca suggestedStatus = "compra_reportada" y needsHumanReview = true'}).
     - Agradécele con calidez haberlo compartido, explícale amablemente que una imagen por sí sola no confirma automáticamente el pago porque la inscripción requiere verificación en Hotmart, e indícale que nuestro equipo revisará/validará la operación y que cualquier acceso oficial siempre llega al correo registrado en Hotmart (sin pedirle contraseñas ni datos privados de tarjetas).
  4. PRIVACIDAD: En "imageObservationSummary" (historial interno), resume de forma útil y breve lo observado SIN copiar números completos de tarjeta, cuentas bancarias, CVV, documentos de identidad ni correos personales.
  5. TONO NATURAL Y PERSUASIVO: Responde de forma cálida, natural y consultiva teniendo en cuenta el producto activo (*${params.product.name}*) y el contexto de la conversación.`;
}

export async function analyzeCustomerImagesWithGemini(params: {
  attachments: InboundImageAttachment[];
  customerCaption?: string;
  product: ProductSheet;
  otherProducts?: ProductSheet[];
  apiKey?: string;
  model?: string;
  aiClient?: Pick<GoogleGenAI, 'models'>;
}): Promise<InboundImageAnalysis> {
  const readyAttachments = await resolveInboundImageInlineData(params.attachments);
  const parts = buildImageInlineDataParts(readyAttachments);
  const nowIso = new Date().toISOString();

  if (parts.length === 0) {
    return {
      category: 'borrosa_ilegible',
      isClear: false,
      isPaymentReceipt: isPaymentReceiptHintInText([params.customerCaption || '']),
      relatedProductId: params.product.id,
      relatedProductName: params.product.name,
      summary: 'Imagen recibida sin contenido legible disponible para análisis visual.',
      analyzedAt: nowIso,
    };
  }

  const resolvedApiKey = params.apiKey ?? getServerSecrets().geminiApiKey;
  const ai = params.aiClient || (resolvedApiKey ? new GoogleGenAI({ apiKey: resolvedApiKey }) : null);
  if (!ai) {
    throw new Error('GEMINI_API_KEY no configurada para análisis multimodal.');
  }

  const catalogList = [params.product, ...(params.otherProducts || [])].filter((p) => p.isActive);
  const catalogDesc = catalogList
    .map((p) => `- id: ${p.id} | nombre: ${p.name}`)
    .join('\n');

  const response = await ai.models.generateContent({
    model: DEFAULT_IMAGE_ANALYSIS_MODEL,
    contents: {
      role: 'user',
      parts: [
        ...parts,
        {
          text: [
            `Texto/comentario del cliente junto a la imagen: "${(params.customerCaption || '').trim() || '(sin texto)'}"`,
            `Catálogo activo:\n${catalogDesc || `- id: ${params.product.id} | nombre: ${params.product.name}`}`,
            'Analiza objetivamente la(s) imagen(es) y devuelve el JSON.',
          ].join('\n\n'),
        },
      ],
    },
    config: {
      systemInstruction:
        'Eres un analizador visual estricto para atención al cliente en WhatsApp. Nunca inventes texto ni números no visibles. Si la imagen es borrosa o ilegible, marca isClear = false y category = "borrosa_ilegible". Si es un comprobante/voucher/recibo de pago, marca isPaymentReceipt = true y category = "comprobante_pago". Nunca incluyas números completos de tarjetas, cuentas, documentos o correos completos en summary.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          category: { type: Type.STRING },
          isClear: { type: Type.BOOLEAN },
          isPaymentReceipt: { type: Type.BOOLEAN },
          relatedProductId: { type: Type.STRING },
          summary: { type: Type.STRING },
        },
        required: ['category', 'isClear', 'isPaymentReceipt', 'summary'],
      },
    },
  });

  const parsed = JSON.parse((response.text || '{}').trim()) as {
    category?: string;
    isClear?: boolean;
    isPaymentReceipt?: boolean;
    relatedProductId?: string;
    summary?: string;
  };

  const category = normalizeInboundImageCategory(parsed.category);
  const isClear =
    typeof parsed.isClear === 'boolean' ? parsed.isClear : category !== 'borrosa_ilegible';
  const isPaymentReceipt = Boolean(parsed.isPaymentReceipt) || category === 'comprobante_pago';
  const matchedProduct =
    catalogList.find((p) => p.id === (parsed.relatedProductId || '').trim()) || params.product;

  return {
    category: isPaymentReceipt ? 'comprobante_pago' : !isClear ? 'borrosa_ilegible' : category,
    isClear,
    isPaymentReceipt,
    relatedProductId: matchedProduct?.id || params.product.id,
    relatedProductName: matchedProduct?.name || params.product.name,
    summary:
      sanitizeVisualAnalysisText(parsed.summary || '') ||
      'Imagen analizada correctamente.',
    analyzedAt: nowIso,
  };
}
