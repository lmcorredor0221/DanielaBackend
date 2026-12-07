import * as openidClient from 'openid-client';

export class OidcError extends Error {
  constructor(message: string, public readonly code: string = 'OIDC_ERROR', public readonly cause?: unknown) {
    super(message);
    this.name = 'OidcError';
  }
}

export function issuerForUse(rawIssuer: string): URL {
  let issuer: URL;
  try { issuer = new URL(rawIssuer); } catch { throw new OidcError('El issuer OIDC no es una URL válida.', 'OIDC_PROVIDER_UNAVAILABLE'); }
  if (issuer.username || issuer.password || issuer.search || issuer.hash || !['https:', 'http:'].includes(issuer.protocol)) {
    throw new OidcError('El issuer OIDC tiene un formato no permitido.', 'OIDC_PROVIDER_UNAVAILABLE');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(issuer.hostname.toLowerCase());
  if (issuer.protocol !== 'https:' && !(loopback && process.env.NODE_ENV !== 'production')) {
    throw new OidcError('El issuer OIDC debe usar HTTPS fuera de un IdP loopback de desarrollo/prueba.', 'OIDC_PROVIDER_UNAVAILABLE');
  }
  issuer.hash = '';
  return issuer;
}

export async function discoverOidc(issuerUrl: string, clientId: string, clientSecret: string): Promise<openidClient.Configuration> {
  const issuer = issuerForUse(issuerUrl);
  try {
    const configuration = await openidClient.discovery(
      issuer,
      clientId,
      { client_secret: clientSecret },
      openidClient.ClientSecretPost(clientSecret),
      {
        timeout: 5,
        execute: [
          openidClient.enableNonRepudiationChecks,
          ...(issuer.protocol === 'http:' ? [openidClient.allowInsecureRequests] : [])
        ]
      }
    );
    if (configuration.serverMetadata().issuer !== issuerUrl) {
      throw new OidcError('El issuer publicado por el proveedor no coincide con el configurado.', 'INVALID_ISSUER');
    }
    const metadata = configuration.serverMetadata();
    if (!metadata.authorization_endpoint || !metadata.token_endpoint || !metadata.jwks_uri) {
      throw new OidcError('El proveedor no publica los endpoints OIDC requeridos.', 'OIDC_METADATA_INVALID');
    }
    return configuration;
  } catch (error: any) {
    if (error instanceof OidcError) throw error;
    throw new OidcError('No fue posible verificar la metadata del proveedor OIDC.', 'OIDC_DISCOVERY_FAILED', error);
  }
}

/** Valida metadatos OIDC sin autenticar personas ni probar credenciales del cliente. */
export async function validateOidcProviderMetadata(issuerUrl: string, clientId: string): Promise<{ issuer: string; hasAuthorization: boolean; hasToken: boolean; hasJwks: boolean }> {
  const configuration = await discoverOidc(issuerUrl, clientId, 'metadata-validation-placeholder');
  const metadata = configuration.serverMetadata();
  return {
    issuer: String(metadata.issuer || ''),
    hasAuthorization: Boolean(metadata.authorization_endpoint),
    hasToken: Boolean(metadata.token_endpoint),
    hasJwks: Boolean(metadata.jwks_uri)
  };
}
