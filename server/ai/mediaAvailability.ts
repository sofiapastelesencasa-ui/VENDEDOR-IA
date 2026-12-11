import net from 'node:net';

export interface PublicImageAvailabilityResult {
  accessible: boolean;
  statusCode?: number;
  reason?: string;
}

export type PublicImageCheckFn = (imageUrl: string) => Promise<PublicImageAvailabilityResult>;

const DEFAULT_CHECK_TIMEOUT_MS = 4000;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab]/i.test(normalized)) return true; // Link-local fe80::/10
  if (normalized.startsWith('::ffff:')) {
    const mappedV4 = normalized.slice('::ffff:'.length);
    if (net.isIPv4(mappedV4)) {
      return isPrivateIpv4(mappedV4);
    }
  }
  return false;
}

export function isPrivateOrDisallowedHostname(hostname: string): boolean {
  const host = (hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    return isPrivateIpv4(host);
  }
  if (ipVersion === 6) {
    return isPrivateIpv6(host);
  }

  return false;
}

function isDisallowedContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (!mime) return false;
  if (mime.startsWith('image/')) return false;
  if (mime === 'application/octet-stream' || mime === 'binary/octet-stream') return false;
  return true;
}

export async function checkPublicImageUrlAccessible(
  imageUrl: string,
  options?: {
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<PublicImageAvailabilityResult> {
  const trimmed = (imageUrl || '').trim();
  if (!trimmed) {
    return { accessible: false, reason: 'La URL de la imagen está vacía.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { accessible: false, reason: 'La URL de la imagen no es válida.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      accessible: false,
      reason: 'La URL de la imagen debe usar protocolo HTTP o HTTPS público.',
    };
  }

  if (parsed.username || parsed.password) {
    return {
      accessible: false,
      reason: 'La URL de la imagen no debe contener credenciales incrustadas.',
    };
  }

  if (isPrivateOrDisallowedHostname(parsed.hostname)) {
    return {
      accessible: false,
      reason: 'La URL de la imagen apunta a una dirección privada o local no accesible públicamente.',
    };
  }

  const fetchImpl = options?.fetchFn ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;

  const tryFetch = async (method: 'HEAD' | 'GET', headers?: Record<string, string>) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(parsed.toString(), {
        method,
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });
      await res.body?.cancel?.().catch(() => undefined);
      return res;
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let res = await tryFetch('HEAD');
    if (res.status === 405 || res.status === 501 || res.status === 403) {
      res = await tryFetch('GET', { Range: 'bytes=0-0' });
    }

    if (res.url) {
      try {
        const finalUrl = new URL(res.url);
        if (
          (finalUrl.protocol !== 'http:' && finalUrl.protocol !== 'https:') ||
          isPrivateOrDisallowedHostname(finalUrl.hostname)
        ) {
          return {
            accessible: false,
            statusCode: res.status,
            reason: 'La URL final redirigida de la imagen no es pública.',
          };
        }
      } catch {
        return {
          accessible: false,
          statusCode: res.status,
          reason: 'La URL final de la imagen es inválida.',
        };
      }
    }

    if (!res.ok) {
      return {
        accessible: false,
        statusCode: res.status,
        reason: `La URL de la imagen no está disponible públicamente (HTTP ${res.status}).`,
      };
    }

    const contentType = res.headers?.get?.('content-type') ?? null;
    if (isDisallowedContentType(contentType)) {
      return {
        accessible: false,
        statusCode: res.status,
        reason: `La URL no devolvió una imagen válida (Content-Type: ${contentType}).`,
      };
    }

    return { accessible: true, statusCode: res.status };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Error de red verificando disponibilidad de la imagen.';
    return {
      accessible: false,
      reason: `No se pudo verificar el acceso público a la imagen: ${message}`,
    };
  }
}
