/**
 * Contratos de Identidad, Roles, Membresías y Autenticación
 */

export type UserRole = 'admin' | 'docente' | 'estudiante';
export type UserAccessState =
  | 'LOCAL_READY'
  | 'SSO_LINKED'
  | 'INVITATION_PENDING'
  | 'ACCESS_PENDING';

export type AuthProviderType = 'OIDC' | 'OAuth 2.0' | 'Custom';

export interface AuthProviderConfigDto {
  id: string;
  name: string;
  type: AuthProviderType;
  enabled: boolean;
  connected: boolean;
  clientId: string;
  issuerUrl: string;
  domainRestriction?: string;
  defaultRole: UserRole;
}

export interface UserDto {
  id: string;
  tenantId: string;
  email: string;
  name: string;
  role: UserRole;
  provider: string;
  status: 'ACTIVE' | 'INVITED' | 'INACTIVE';
  createdAt: number;
  accessState?: UserAccessState;
}

export interface UserMembershipDto {
  userId: string;
  tenantId: string;
  role: UserRole;
  assignedSections: string[];
}
