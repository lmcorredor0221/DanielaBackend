import crypto from 'node:crypto';
import * as argon2 from '@node-rs/argon2';
import type { PgPlatformProvisioningRepository } from '../../infrastructure/pg/platform-provisioning.repo.js';

export interface ProvisionTenantInput {
  idempotencyKey: string; slug: string; name: string; adminUsername: string; adminName: string;
}

function id(prefix: string): string { return `${prefix}_${crypto.randomBytes(16).toString('hex')}`; }
function randomToken(): string { return crypto.randomBytes(32).toString('base64url'); }
function hashToken(value: string): string { return crypto.createHash('sha256').update(value).digest('hex'); }

export class PlatformTenantProvisioningService {
  constructor(private readonly repository: PgPlatformProvisioningRepository) {}

  async provision(actorId: string, input: ProvisionTenantInput): Promise<Record<string, unknown>> {
    const slug = input.slug.trim().toLowerCase();
    const username = input.adminUsername.trim().normalize('NFKC').toLowerCase();
    const adminLogin = `${username}@${slug}.invalid`;
    const name = input.name.trim();
    const adminName = input.adminName.trim();
    const requestHash = crypto.createHash('sha256')
      .update(JSON.stringify({ slug, name, adminUsername: username, adminName })).digest('hex');
    const now = Date.now();
    return this.repository.provisionInitialAdmin({
      actorId, operationId: id('pop'), idempotencyKey: input.idempotencyKey.trim(), requestHash,
      tenantId: id('tenant'), slug, name, adminId: id('usr'), adminLogin, adminName,
      invitationId: id('pinv'), tokenHash: hashToken(randomToken()), expiresAt: now + 48 * 60 * 60_000, now
    });
  }

  async issueInitialAdminLink(actorId: string, tenantId: string, password: string, origin: string): Promise<Record<string, unknown>> {
    try {
      const passwordHash = await this.repository.localPasswordHash(actorId);
      if (!passwordHash || !(await argon2.verify(passwordHash, password))) {
        const error = new Error('REAUTHENTICATION_REQUIRED'); (error as any).code = 'REAUTHENTICATION_REQUIRED'; throw error;
      }
    } finally {
      password = '';
    }
    const token = randomToken();
    const expiresAt = Date.now() + 48 * 60 * 60_000;
    const issued = await this.repository.issueInitialAdminLink({
      actorId, tenantId, invitationId: id('pinv'), tokenHash: hashToken(token), expiresAt, now: Date.now()
    });
    if (issued.status !== 'ISSUED') return issued;
    return { ...issued, activationUrl: `${origin}/platform-admin.html#/platform/activate?token=${encodeURIComponent(token)}` };
  }

  async activateInitialAdmin(token: string, password: string): Promise<Record<string, unknown>> {
    const passwordHash = await argon2.hash(password);
    try {
      return await this.repository.activateInitialAdmin({
        tokenHash: hashToken(token), identityId: id('ident'), passwordHash, now: Date.now()
      });
    } finally {
      password = '';
    }
  }
}
