import crypto from 'node:crypto';
import { getServerSecrets } from '../config/env.ts';
import type {
  DownloadedMediaResult,
  SendCtaUrlParams,
  SendTextResult,
  SignatureVerificationResult,
  WhatsAppProvider,
} from './provider.ts';

const MAX_WHATSAPP_DOWNLOAD_BYTES = 8 * 1024 * 1024;

export function isAllowedMetaMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host.endsWith('.fbsbx.com') ||
      host.endsWith('.facebook.com') ||
      host.endsWith('.fbcdn.net') ||
      host.endsWith('.whatsapp.net')
    );
  } catch {
    return false;
  }
}

function detectAllowedWhatsAppImageMime(
  buf: Buffer,
  declaredMime?: string,
): 'image/jpeg' | 'image/png' | 'image/webp' | null {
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

  if (isJpeg) return 'image/jpeg';
  if (isPng) return 'image/png';
  if (isWebp) return 'image/webp';

  const cleanDeclared = (declaredMime || '').split(';')[0].trim().toLowerCase();
  if (cleanDeclared === 'image/jpeg' || cleanDeclared === 'image/jpg') return 'image/jpeg';
  if (cleanDeclared === 'image/png') return 'image/png';
  if (cleanDeclared === 'image/webp') return 'image/webp';
  return null;
}

export class MetaWhatsAppProvider implements WhatsAppProvider {
  public readonly providerName = 'Meta WhatsApp Cloud API';

  public isConfigured(): boolean {
    return this.getMissingCredentials().length === 0;
  }

  public getMissingCredentials(): string[] {
    const cfg = getServerSecrets();
    const missing: string[] = [];
    if (!cfg.whatsappToken) missing.push('WHATSAPP_TOKEN');
    if (!cfg.whatsappPhoneNumberId) missing.push('WHATSAPP_PHONE_NUMBER_ID');
    return missing;
  }

  public verifyWebhookSignature(
    rawBody: Buffer | undefined,
    signatureHeader?: string,
  ): SignatureVerificationResult {
    const { whatsappAppSecret } = getServerSecrets();

    if (!whatsappAppSecret) {
      return { valid: true, skippedNoSecret: true };
    }

    if (!rawBody) {
      return { valid: false, reason: 'Cuerpo crudo ausente para verificar firma.' };
    }

    if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
      return { valid: false, reason: 'Encabezado X-Hub-Signature-256 faltante o con formato inválido.' };
    }

    const receivedHex = signatureHeader.slice('sha256='.length).trim();
    const expectedHex = crypto
      .createHmac('sha256', whatsappAppSecret)
      .update(rawBody)
      .digest('hex');

    const receivedBuf = Buffer.from(receivedHex, 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');

    if (receivedBuf.length !== expectedBuf.length) {
      return { valid: false, reason: 'Firma HMAC inválida.' };
    }

    const match = crypto.timingSafeEqual(receivedBuf, expectedBuf);
    return match
      ? { valid: true }
      : { valid: false, reason: 'La firma HMAC no coincide con WHATSAPP_APP_SECRET.' };
  }

  public async sendTextMessage(to: string, body: string): Promise<SendTextResult> {
    const cfg = getServerSecrets();
    const missing = this.getMissingCredentials();

    if (missing.length > 0) {
      return {
        sent: false,
        pendingConfig: true,
        error: `Configuración pendiente: faltan ${missing.join(', ')} en Secrets.`,
      };
    }

    const cleanPhone = to.replace(/[^\d]/g, '');
    if (!cleanPhone) {
      return {
        sent: false,
        error: 'Número de teléfono destino inválido.',
      };
    }

    const endpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(cfg.whatsappPhoneNumberId)}/messages`;

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.whatsappToken}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: cleanPhone,
          type: 'text',
          text: {
            preview_url: false,
            body: body.slice(0, 4000),
          },
        }),
      });

      const payload = (await response.json().catch(() => ({}))) as {
        messages?: Array<{ id?: string }>;
        error?: { message?: string; code?: number };
      };

      if (!response.ok) {
        return {
          sent: false,
          error: payload.error?.message || `Meta Cloud API respondió HTTP ${response.status}.`,
        };
      }

      return {
        sent: true,
        messageId: payload.messages?.[0]?.id,
      };
    } catch (err) {
      return {
        sent: false,
        error: err instanceof Error ? err.message : 'Error de red enviando mensaje a Meta Cloud API.',
      };
    }
  }

  public async sendImageMessage(
    to: string,
    imageUrl: string,
    caption?: string,
  ): Promise<SendTextResult> {
    const cfg = getServerSecrets();
    const missing = this.getMissingCredentials();

    if (missing.length > 0) {
      return {
        sent: false,
        pendingConfig: true,
        error: `Configuración pendiente: faltan ${missing.join(', ')} en Secrets.`,
      };
    }

    const cleanPhone = to.replace(/[^\d]/g, '');
    if (!cleanPhone) {
      return {
        sent: false,
        error: 'Número de teléfono destino inválido.',
      };
    }

    const cleanUrl = (imageUrl || '').trim();
    if (!/^https?:\/\//i.test(cleanUrl)) {
      return {
        sent: false,
        error: 'La URL pública de la imagen no es válida.',
      };
    }

    const endpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(cfg.whatsappPhoneNumberId)}/messages`;
    const cleanCaption = (caption || '').trim().slice(0, 1024);

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.whatsappToken}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: cleanPhone,
          type: 'image',
          image: {
            link: cleanUrl,
            ...(cleanCaption ? { caption: cleanCaption } : {}),
          },
        }),
      });

      const payload = (await response.json().catch(() => ({}))) as {
        messages?: Array<{ id?: string }>;
        error?: { message?: string; code?: number };
      };

      if (!response.ok) {
        return {
          sent: false,
          error: payload.error?.message || `Meta Cloud API respondió HTTP ${response.status} al enviar imagen.`,
        };
      }

      return {
        sent: true,
        messageId: payload.messages?.[0]?.id,
      };
    } catch (err) {
      return {
        sent: false,
        error: err instanceof Error ? err.message : 'Error de red enviando imagen a Meta Cloud API.',
      };
    }
  }

  public async sendCtaUrlMessage(params: SendCtaUrlParams): Promise<SendTextResult> {
    const cfg = getServerSecrets();
    const missing = this.getMissingCredentials();

    if (missing.length > 0) {
      return {
        sent: false,
        pendingConfig: true,
        error: `Configuración pendiente: faltan ${missing.join(', ')} en Secrets.`,
      };
    }

    const cleanPhone = params.to.replace(/[^\d]/g, '');
    if (!cleanPhone) {
      return {
        sent: false,
        error: 'Número de teléfono destino inválido.',
      };
    }

    const cleanBody = (params.bodyText || '').trim().slice(0, 1024);
    const cleanDisplayText = (params.buttonDisplayText || 'Inscribirme ahora').trim().slice(0, 20);
    const cleanButtonUrl = (params.buttonUrl || '').trim();
    const cleanHeaderUrl = (params.headerImageUrl || '').trim();
    const cleanFooter = (params.footerText || '').trim().slice(0, 60);

    if (!cleanBody) {
      return {
        sent: false,
        error: 'El cuerpo del mensaje interactivo está vacío.',
      };
    }
    if (!/^https?:\/\//i.test(cleanButtonUrl)) {
      return {
        sent: false,
        error: 'La URL del botón de inscripción no es válida.',
      };
    }
    if (cleanHeaderUrl && !/^https?:\/\//i.test(cleanHeaderUrl)) {
      return {
        sent: false,
        error: 'La URL de la imagen de cabecera no es válida.',
      };
    }

    const interactive: Record<string, unknown> = {
      type: 'cta_url',
      body: {
        text: cleanBody,
      },
      action: {
        name: 'cta_url',
        parameters: {
          display_text: cleanDisplayText,
          url: cleanButtonUrl,
        },
      },
    };

    if (cleanHeaderUrl) {
      interactive.header = {
        type: 'image',
        image: {
          link: cleanHeaderUrl,
        },
      };
    }

    if (cleanFooter) {
      interactive.footer = {
        text: cleanFooter,
      };
    }

    const endpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(cfg.whatsappPhoneNumberId)}/messages`;

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.whatsappToken}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: cleanPhone,
          type: 'interactive',
          interactive,
        }),
      });

      const payload = (await response.json().catch(() => ({}))) as {
        messages?: Array<{ id?: string }>;
        error?: { message?: string; code?: number };
      };

      if (!response.ok) {
        return {
          sent: false,
          error:
            payload.error?.message ||
            `Meta Cloud API respondió HTTP ${response.status} al enviar botón cta_url.`,
        };
      }

      return {
        sent: true,
        messageId: payload.messages?.[0]?.id,
      };
    } catch (err) {
      return {
        sent: false,
        error:
          err instanceof Error
            ? err.message
            : 'Error de red enviando botón cta_url a Meta Cloud API.',
      };
    }
  }

  public async downloadMedia(mediaId: string): Promise<DownloadedMediaResult> {
    const cfg = getServerSecrets();
    if (!cfg.whatsappToken) {
      return {
        ok: false,
        pendingConfig: true,
        error: 'Configuración pendiente: falta WHATSAPP_TOKEN para descargar imágenes de WhatsApp.',
      };
    }

    const cleanId = (mediaId || '').trim();
    if (!cleanId || !/^[A-Za-z0-9_.-]{3,160}$/.test(cleanId)) {
      return {
        ok: false,
        error: 'Identificador de imagen de WhatsApp inválido.',
      };
    }

    const metadataEndpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(cleanId)}`;
    try {
      const metaRes = await fetch(metadataEndpoint, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${cfg.whatsappToken}`,
        },
        signal: AbortSignal.timeout(12_000),
      });

      const metaJson = (await metaRes.json().catch(() => ({}))) as {
        url?: string;
        mime_type?: string;
        sha256?: string;
        error?: { message?: string };
      };

      if (!metaRes.ok || !metaJson.url) {
        return {
          ok: false,
          error:
            metaJson.error?.message ||
            `Meta Cloud API devolvió HTTP ${metaRes.status} al consultar el archivo multimedia.`,
        };
      }

      if (!isAllowedMetaMediaUrl(metaJson.url)) {
        return {
          ok: false,
          error: 'La URL de descarga devuelta por Meta no pertenece a un host permitido.',
        };
      }

      const binRes = await fetch(metaJson.url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${cfg.whatsappToken}`,
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (binRes.url && !isAllowedMetaMediaUrl(binRes.url)) {
        return {
          ok: false,
          error: 'La redirección de descarga no pertenece a un host confiable de Meta.',
        };
      }

      if (!binRes.ok) {
        return {
          ok: false,
          error: `Error descargando imagen desde Meta CDN (HTTP ${binRes.status}).`,
        };
      }

      const arr = await binRes.arrayBuffer();
      if (arr.byteLength === 0) {
        return { ok: false, error: 'El archivo de imagen descargado está vacío.' };
      }
      if (arr.byteLength > MAX_WHATSAPP_DOWNLOAD_BYTES) {
        return { ok: false, error: 'La imagen recibida supera el límite de 8 MB.' };
      }

      const buffer = Buffer.from(arr);
      const detectedMime = detectAllowedWhatsAppImageMime(
        buffer,
        metaJson.mime_type || binRes.headers.get('content-type') || '',
      );
      if (!detectedMime) {
        return {
          ok: false,
          error: 'El archivo recibido no es una imagen JPG, PNG o WebP compatible.',
        };
      }

      return {
        ok: true,
        buffer,
        base64Data: buffer.toString('base64'),
        mimeType: detectedMime,
        sha256: metaJson.sha256,
      };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : 'Error de red descargando imagen desde WhatsApp Cloud API.',
      };
    }
  }
}
