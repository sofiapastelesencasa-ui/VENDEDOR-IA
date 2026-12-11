import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { getServerSecrets } from '../config/env.ts';

export interface AuthenticatedRequest extends Request {
  user?: DecodedIdToken;
}

function getFirebaseProjectId(): string | null {
  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (!fs.existsSync(configPath)) return null;
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as { projectId?: string };
    if (!parsed.projectId || parsed.projectId === 'remixed-project-id') {
      return null;
    }
    return parsed.projectId;
  } catch {
    return null;
  }
}

function getFirebaseAdminAuth() {
  const projectId = getFirebaseProjectId();
  if (!projectId) return null;
  const app = getApps().length ? getApp() : initializeApp({ projectId });
  return getAuth(app);
}

export async function requireFirebaseAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const { adminEmail } = getServerSecrets();
  if (!adminEmail) {
    res.status(503).json({
      error:
        'Configuración pendiente: define el secret ADMIN_EMAIL en el servidor para autorizar el acceso al panel.',
      pendingConfig: true,
      missingSecret: 'ADMIN_EMAIL',
    });
    return;
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token) {
    res.status(401).json({ error: 'Sesión no autenticada. Inicia sesión primero.' });
    return;
  }

  const adminAuth = getFirebaseAdminAuth();
  if (!adminAuth) {
    res.status(503).json({ error: 'Configuración de autenticación pendiente en el servidor.' });
    return;
  }

  try {
    const decoded = await adminAuth.verifyIdToken(token);
    if (!decoded.email_verified || !decoded.email) {
      res.status(403).json({ error: 'Se requiere una cuenta con correo verificado.' });
      return;
    }

    if (decoded.email.toLowerCase() !== adminEmail.toLowerCase()) {
      res.status(403).json({
        error: `Acceso restringido: el correo ${decoded.email} no coincide con ADMIN_EMAIL.`,
      });
      return;
    }

    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: 'Token de sesión inválido o expirado.' });
  }
}
