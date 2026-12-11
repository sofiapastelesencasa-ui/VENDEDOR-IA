import type { IntegrationsStatusResponse } from '../../shared/types.ts';

export interface ServerSecretsConfig {
  geminiApiKey: string;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  adminEmail: string;
  whatsappToken: string;
  whatsappPhoneNumberId: string;
  whatsappVerifyToken: string;
  whatsappAppSecret: string;
  appUrl: string;
}

export function getServerSecrets(): ServerSecretsConfig {
  return {
    geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
    supabaseUrl: (process.env.SUPABASE_URL || '').trim(),
    supabaseServiceRoleKey: (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
    adminEmail: (process.env.ADMIN_EMAIL || '').trim(),
    whatsappToken: (process.env.WHATSAPP_TOKEN || '').trim(),
    whatsappPhoneNumberId: (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim(),
    whatsappVerifyToken: (process.env.WHATSAPP_VERIFY_TOKEN || '').trim(),
    whatsappAppSecret: (process.env.WHATSAPP_APP_SECRET || '').trim(),
    appUrl: (process.env.APP_URL || '').trim(),
  };
}

function isRealSecret(value: string, placeholders: string[]): boolean {
  if (!value) return false;
  return !placeholders.includes(value);
}

export function buildIntegrationStatus(
  requestOrigin: string | undefined,
  supabaseCheck: { connected: boolean; error?: string; needsGrantSql?: boolean },
): IntegrationsStatusResponse {
  const cfg = getServerSecrets();

  const geminiReady = isRealSecret(cfg.geminiApiKey, ['MY_GEMINI_API_KEY', 'YOUR_GEMINI_API_KEY']);
  const supabaseUrlReady = Boolean(cfg.supabaseUrl);
  const supabaseKeyReady = Boolean(cfg.supabaseServiceRoleKey);
  const adminEmailConfigured = Boolean(cfg.adminEmail);
  const whatsappTokenReady = Boolean(cfg.whatsappToken);
  const whatsappPhoneReady = Boolean(cfg.whatsappPhoneNumberId);
  const whatsappVerifyReady = Boolean(cfg.whatsappVerifyToken);
  const signatureValidationReady = Boolean(cfg.whatsappAppSecret);

  const baseUrl = isRealSecret(cfg.appUrl, ['MY_APP_URL'])
    ? cfg.appUrl.replace(/\/+$/, '')
    : (requestOrigin || '').replace(/\/+$/, '');

  const webhookUrl = baseUrl ? `${baseUrl}/webhook/whatsapp` : '/webhook/whatsapp';

  return {
    webhookUrl,
    webhookVerifyReady: whatsappVerifyReady,
    whatsappSendReady: whatsappTokenReady && whatsappPhoneReady,
    geminiReady,
    supabaseReady: supabaseUrlReady && supabaseKeyReady,
    supabaseConnected: supabaseCheck.connected,
    supabaseConnectionError: supabaseCheck.error,
    supabaseNeedsGrantSql: supabaseCheck.needsGrantSql,
    adminEmailConfigured,
    signatureValidationReady,
    secrets: [
      {
        key: 'SUPABASE_URL',
        label: 'Supabase URL',
        requiredFor: 'Conexión del servidor a PostgreSQL en Supabase',
        configured: supabaseUrlReady,
      },
      {
        key: 'SUPABASE_SERVICE_ROLE_KEY',
        label: 'Supabase Service Role Key',
        requiredFor: 'Lectura/escritura autónoma del servidor sin exponer clave al navegador',
        configured: supabaseKeyReady,
      },
      {
        key: 'ADMIN_EMAIL',
        label: 'Admin Email',
        requiredFor: 'Único correo autorizado para acceder al panel',
        configured: adminEmailConfigured,
      },
      {
        key: 'GEMINI_API_KEY',
        label: 'Gemini API Key',
        requiredFor: 'Motor de respuestas IA en servidor',
        configured: geminiReady,
      },
      {
        key: 'WHATSAPP_TOKEN',
        label: 'WhatsApp Access Token',
        requiredFor: 'Envío de mensajes salientes vía Meta Cloud API',
        configured: whatsappTokenReady,
      },
      {
        key: 'WHATSAPP_PHONE_NUMBER_ID',
        label: 'WhatsApp Phone Number ID',
        requiredFor: 'Identificador del número emisor en Meta',
        configured: whatsappPhoneReady,
      },
      {
        key: 'WHATSAPP_VERIFY_TOKEN',
        label: 'WhatsApp Verify Token',
        requiredFor: 'Verificación GET /webhook/whatsapp en Meta',
        configured: whatsappVerifyReady,
      },
      {
        key: 'WHATSAPP_APP_SECRET',
        label: 'WhatsApp App Secret',
        requiredFor: 'Validación de firma HMAC X-Hub-Signature-256 (recomendado)',
        configured: signatureValidationReady,
      },
    ],
  };
}
