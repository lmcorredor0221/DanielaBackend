/**
 * Errores de Dominio Estandarizados
 */

export class DomainError extends Error {
  constructor(message: string, public readonly code: string = 'DOMAIN_ERROR') {
    super(message);
    this.name = 'DomainError';
  }
}

export class TenantIsolationError extends DomainError {
  constructor(message: string = 'Violación de aislamiento multi-institución (Cross-Tenant Access Denied)') {
    super(message, 'TENANT_ISOLATION_ERROR');
    this.name = 'TenantIsolationError';
  }
}

export class AuthorizationError extends DomainError {
  constructor(message: string = 'Acceso no autorizado al recurso solicitado') {
    super(message, 'AUTHORIZATION_ERROR');
    this.name = 'AuthorizationError';
  }
}

export class ValidationError extends DomainError {
  constructor(message: string) {
    super(message, 'VALIDATION_ERROR');
    this.name = 'ValidationError';
  }
}

export class ConcurrencyConflictError extends DomainError {
  constructor(message: string = 'Conflicto de concurrencia: el recurso fue modificado por otra transacción') {
    super(message, 'CONCURRENCY_CONFLICT');
    this.name = 'ConcurrencyConflictError';
  }
}

export class ImmutableVersionError extends DomainError {
  constructor(message: string = 'Una versión publicada o inmutable no puede ser modificada') {
    super(message, 'IMMUTABLE_VERSION_ERROR');
    this.name = 'ImmutableVersionError';
  }
}
