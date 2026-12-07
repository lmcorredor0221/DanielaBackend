import { Router } from 'express';
import { defineRoute } from './route-registry.js';
import { LtiAdvantageService, LtiPlatformConfig } from '@plataforma/integrations';
import { getDbPool } from '../db/pool.js';
import { LtiSyncService, LtiSyncError } from '../application/integrations/lti-sync.service.js';

export const ltiRouter = Router();

// Cache en memoria para plataformas LTI registradas (o consulta de BD)
const ltiPlatforms = new Map<string, LtiPlatformConfig>();

export function registerLtiPlatform(issuer: string, config: LtiPlatformConfig) {
  ltiPlatforms.set(issuer, config);
}

export function clearLtiPlatforms() {
  ltiPlatforms.clear();
}

// 1. POST /lti/launch - Validar LTI 1.3 Resource Link Request
defineRoute(ltiRouter, {
  method: 'post',
  path: '/launch',
  fullPath: '/api/v1/lti/launch',
  summary: 'Manejar LTI 1.3 Resource Link Request con verificación JWKS',
  permission: 'public',
  handler: async (req, res, next) => {
    try {
      const { id_token, state } = req.body || {};

      if (!id_token) {
        res.status(400).json({ error: 'id_token es requerido para el launch LTI 1.3.' });
        return;
      }

      // Decodificar encabezado para obtener issuer sin verificar todavía
      let unverifiedIssuer: string | null = null;
      try {
        const parts = id_token.split('.');
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        unverifiedIssuer = payload.iss;
      } catch {
        res.status(400).json({ error: 'Formato de id_token inválido.' });
        return;
      }

      if (!unverifiedIssuer || !ltiPlatforms.has(unverifiedIssuer)) {
        res.status(404).json({ error: `Plataforma LMS emisora no registrada: ${unverifiedIssuer}` });
        return;
      }

      const platformConfig = ltiPlatforms.get(unverifiedIssuer)!;

      // Validar firma criptográfica, nonce, audiencia y claims obligatorios
      let claims;
      try {
        claims = await LtiAdvantageService.validateLaunchToken(id_token, platformConfig);
      } catch (valErr: any) {
        res.status(401).json({ error: valErr.message || 'Verificación de token LTI fallida.' });
        return;
      }

      res.json({
        success: true,
        launch: {
          issuer: claims.issuer,
          userId: claims.userId,
          roles: claims.roles,
          contextId: claims.contextId,
          resourceLinkId: claims.resourceLinkId,
          lineItemId: claims.lineItemId,
          targetLinkUri: claims.targetLinkUri
        }
      });
    } catch (err) {
      next(err);
    }
  }
});

// 2. POST /lti/sync-grade - Sincronizar sólo una revisión oficial vigente
defineRoute(ltiRouter, {
  method: 'post',
  path: '/sync-grade',
  fullPath: '/api/v1/lti/sync-grade',
  summary: 'Sincronizar revisión oficial publicada con LMS LTI 1.3 AGS',
  permission: 'lti:sync',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || '';
      const gradeRevisionId = typeof req.body?.gradeRevisionId === 'string' ? req.body.gradeRevisionId : '';
      if (!tenantId || !gradeRevisionId) {
        res.status(400).json({ error: 'Se requiere gradeRevisionId de una calificación oficial publicada.' });
        return;
      }
      const result = await new LtiSyncService(getDbPool()).syncCurrentPublishedRevision(tenantId, gradeRevisionId, req.body?.timeoutMs);
      res.json({ success: result.success, replayed: result.replayed, delivery: result.delivery });
    } catch (err) {
      if (err instanceof LtiSyncError) {
        res.status(err.httpStatus && err.httpStatus >= 400 ? err.httpStatus : 502).json({ error: err.message, code: err.code, retryable: err.retryable });
        return;
      }
      next(err);
    }
  }
});
