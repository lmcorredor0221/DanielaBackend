import type { GradeDto } from '@plataforma/contracts';
import * as jose from 'jose';

export interface LmsGradeSyncPayload {
  userId: string;
  scoreGiven: number;
  scoreMaximum: number;
  comment?: string;
  timestamp: string;
  activityProgress: 'Completed' | 'InProgress';
  gradingProgress: 'FullyGraded' | 'PendingManual';
}

export interface LtiPlatformConfig {
  issuer: string;
  clientId: string;
  deploymentId: string;
  authEndpoint: string;
  tokenEndpoint: string;
  jwksUrl: string;
  lineItemsUrl: string;
}

export interface LtiLaunchClaims {
  issuer: string;
  deploymentId: string;
  targetLinkUri: string;
  userId: string;
  roles: string[];
  contextId?: string;
  resourceLinkId?: string;
  lineItemId?: string;
}

export class LtiAdvantageService {
  /**
   * Adapta una calificación final confirmada de la plataforma a la especificación
   * oficial de LTI 1.3 Assignment and Grade Services (AGS) para Moodle y Canvas.
   */
  static buildAgsPayload(grade: GradeDto, studentLmsId: string): LmsGradeSyncPayload {
    return {
      userId: studentLmsId,
      scoreGiven: grade.score,
      scoreMaximum: 5.0, // Escala estándar colombiana e institucional
      comment: 'Calificación verificada y publicada en la plataforma adaptativa.',
      timestamp: new Date(grade.publishedAt).toISOString(),
      activityProgress: 'Completed',
      gradingProgress: 'FullyGraded'
    };
  }

  /**
   * Valida un id_token de LTI 1.3 Launch contra la clave pública del LMS
   */
  static async validateLaunchToken(
    token: string,
    platform: LtiPlatformConfig,
    expectedNonce?: string
  ): Promise<LtiLaunchClaims> {
    const jwks = jose.createRemoteJWKSet(new URL(platform.jwksUrl));
    const { payload } = await jose.jwtVerify(token, jwks, {
      issuer: platform.issuer,
      audience: platform.clientId,
      algorithms: ['RS256']
    });

    if (expectedNonce && payload.nonce !== expectedNonce) {
      throw new Error('LTI_INVALID_NONCE: Replay attack detectado');
    }

    const messageType = payload['https://purl.imsglobal.org/spec/lti/claim/message_type'];
    if (messageType !== 'LtiResourceLinkRequest') {
      throw new Error(`LTI_INVALID_MESSAGE_TYPE: ${messageType}`);
    }

    const ltiVersion = payload['https://purl.imsglobal.org/spec/lti/claim/version'];
    if (ltiVersion !== '1.3.0') {
      throw new Error(`LTI_UNSUPPORTED_VERSION: ${ltiVersion}`);
    }

    const deploymentId = payload['https://purl.imsglobal.org/spec/lti/claim/deployment_id'];
    if (deploymentId !== platform.deploymentId) {
      throw new Error(`LTI_DEPLOYMENT_MISMATCH: ${deploymentId}`);
    }

    const rolesClaim = payload['https://purl.imsglobal.org/spec/lti/claim/roles'] || [];
    const roles = Array.isArray(rolesClaim) ? rolesClaim.map(String) : [];

    const agsClaim = (payload['https://purl.imsglobal.org/spec/lti-ags/claim/endpoint'] as any) || {};
    const lineItemId = agsClaim.lineitem || agsClaim.lineitems;

    return {
      issuer: payload.iss as string,
      deploymentId: deploymentId as string,
      targetLinkUri: (payload['https://purl.imsglobal.org/spec/lti/claim/target_link_uri'] as string) || '',
      userId: payload.sub as string,
      roles,
      contextId: (payload['https://purl.imsglobal.org/spec/lti/claim/context'] as any)?.id,
      resourceLinkId: (payload['https://purl.imsglobal.org/spec/lti/claim/resource_link'] as any)?.id,
      lineItemId
    };
  }

  /**
   * Sincroniza calificación de forma remota contra el endpoint AGS del LMS.
   * Requiere acuse remoto (status 200/204) para considerarse exitoso.
   */
  static async sendGradeToLms(
    lineItemUrl: string,
    agsPayload: LmsGradeSyncPayload,
    accessToken: string
  ): Promise<{ success: boolean; statusCode: number; remoteResponse?: any }> {
    const targetUrl = lineItemUrl.endsWith('/scores') ? lineItemUrl : `${lineItemUrl.replace(/\/+$/, '')}/scores`;

    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/vnd.ims.lis.v1.score+json',
        Authorization: `Bearer ${accessToken}`
      },
      body: JSON.stringify(agsPayload)
    });

    let bodyData: any = null;
    try {
      bodyData = await res.json();
    } catch {
      // algunos LMS responden 204 sin body
    }

    if (res.status === 200 || res.status === 204) {
      return { success: true, statusCode: res.status, remoteResponse: bodyData };
    }

    return { success: false, statusCode: res.status, remoteResponse: bodyData };
  }
}
