import { ValidationError } from '../errors.js';
import type { UserDto, UserRole } from '@plataforma/contracts';

export class User {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public email: string,
    public name: string,
    public role: UserRole,
    public provider: string,
    public status: 'ACTIVE' | 'INVITED' | 'INACTIVE',
    public readonly createdAt: number
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID de usuario es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.email || !this.email.includes('@')) throw new ValidationError('Correo electrónico inválido.');
    if (!this.name || !this.name.trim()) throw new ValidationError('El nombre es obligatorio.');
  }

  static create(params: Omit<UserDto, 'createdAt'>): User {
    return new User(
      params.id,
      params.tenantId,
      params.email,
      params.name,
      params.role,
      params.provider,
      params.status,
      Date.now()
    );
  }

  toDto(): UserDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      email: this.email,
      name: this.name,
      role: this.role,
      provider: this.provider,
      status: this.status,
      createdAt: this.createdAt
    };
  }
}
