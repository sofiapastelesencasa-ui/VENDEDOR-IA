import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getServerSecrets } from '../config/env.ts';

let cachedClient: SupabaseClient | null = null;
let cachedKeySignature = '';

export function normalizeSupabaseOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.origin;
  } catch {
    return trimmed.replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
  }
}

export function isSupabaseConfigured(): boolean {
  const { supabaseUrl, supabaseServiceRoleKey } = getServerSecrets();
  return Boolean(normalizeSupabaseOrigin(supabaseUrl) && supabaseServiceRoleKey);
}

export function getSupabaseAdmin(): SupabaseClient | null {
  const { supabaseUrl, supabaseServiceRoleKey } = getServerSecrets();
  const normalizedUrl = normalizeSupabaseOrigin(supabaseUrl);
  if (!normalizedUrl || !supabaseServiceRoleKey) {
    return null;
  }

  const sig = `${normalizedUrl}::${supabaseServiceRoleKey.length}`;
  if (cachedClient && cachedKeySignature === sig) {
    return cachedClient;
  }

  cachedClient = createClient(normalizedUrl, supabaseServiceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  cachedKeySignature = sig;
  return cachedClient;
}

export async function verifySupabaseConnection(): Promise<{
  connected: boolean;
  error?: string;
  needsGrantSql?: boolean;
}> {
  const db = getSupabaseAdmin();
  if (!db) {
    return {
      connected: false,
      error: 'Configuración pendiente: faltan SUPABASE_URL y/o SUPABASE_SERVICE_ROLE_KEY en Secrets.',
    };
  }

  try {
    const { error } = await db.from('products').select('id').limit(1);
    if (!error) {
      return { connected: true };
    }
    const isPermissionError =
      error.code === '42501' || /permission denied/i.test(error.message || '');
    return {
      connected: false,
      needsGrantSql: isPermissionError,
      error: isPermissionError
        ? 'PostgreSQL rechazó la consulta del rol service_role (código 42501: permission denied). Falta otorgar privilegios GRANT al rol service_role en Supabase.'
        : error.message,
    };
  } catch (err) {
    return {
      connected: false,
      error: err instanceof Error ? err.message : 'Error conectando con Supabase.',
    };
  }
}
