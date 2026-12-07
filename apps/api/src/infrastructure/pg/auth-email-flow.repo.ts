import type pg from 'pg';

export interface CreateAuthEmailFlowInput {
  flowId: string;
  contextId: string;
  normalizedEmail: string;
  channel: 'EMAIL_OTP' | 'EMAIL_LINK';
  challengeMac: string;
  challengeKeyId: string;
  browserNonceHash: string;
  tenantHint?: string | null;
  now: number;
  expiresAt: number;
}

export interface VerifyAuthEmailFlowInput {
  flowId: string;
  contextId: string;
  channel: 'EMAIL_OTP' | 'EMAIL_LINK';
  challengeMac: string;
  browserNonceHash: string;
  proofTicketHash: string;
  proofKeyId: string;
  now: number;
}

export interface VerifiedMembershipInput {
  flowId: string;
  contextId: string;
  proofTicketHash: string;
  browserNonceHash: string;
  now: number;
}

export interface ClaimVerifiedMembershipInput extends VerifiedMembershipInput {
  tenantId: string;
}

export interface AuthEmailFlowResult extends Record<string, unknown> {
  status: string;
}

type Queryable = pg.Pool | pg.PoolClient;

/**
 * Persistence adapter for the pre-tenant email proof flow.
 * Raw email and proof digests are only sent as parameterized DB arguments;
 * this repository never logs them or returns them in its result DTOs.
 */
export class PgAuthEmailFlowRepository {
  constructor(private readonly pool: pg.Pool) {}

  async create(input: CreateAuthEmailFlowInput): Promise<AuthEmailFlowResult> {
    return this.withClient(this.pool, async client => {
      return this.createInTransaction(client, input);
    });
  }

  /** Reuses the caller's transaction so flow creation and delivery enqueue commit together. */
  async createInTransaction(client: pg.PoolClient, input: CreateAuthEmailFlowInput): Promise<AuthEmailFlowResult> {
    const auth = await this.authSchema(client);
    const result = await client.query<{ result: AuthEmailFlowResult }>(
      `SELECT ${auth}.create_email_flow($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result`,
      [input.flowId, input.contextId, input.normalizedEmail, input.channel, input.challengeMac,
        input.challengeKeyId, input.browserNonceHash, input.tenantHint ?? null, input.now, input.expiresAt]
    );
    return result.rows[0]?.result ?? { status: 'UNAVAILABLE' };
  }

  async verify(input: VerifyAuthEmailFlowInput): Promise<AuthEmailFlowResult> {
    return this.withClient(this.pool, async client => {
      const auth = await this.authSchema(client);
      const result = await client.query<{ result: AuthEmailFlowResult }>(
        `SELECT ${auth}.verify_email_flow($1,$2,$3,$4,$5,$6,$7,$8) AS result`,
        [input.flowId, input.contextId, input.channel, input.challengeMac, input.browserNonceHash,
          input.proofTicketHash, input.proofKeyId, input.now]
      );
      return result.rows[0]?.result ?? { status: 'UNAVAILABLE' };
    });
  }

  async listMemberships(input: VerifiedMembershipInput): Promise<AuthEmailFlowResult> {
    return this.withClient(this.pool, async client => {
      const auth = await this.authSchema(client);
      const result = await client.query<{ result: AuthEmailFlowResult }>(
        `SELECT ${auth}.list_verified_memberships($1,$2,$3,$4,$5) AS result`,
        [input.flowId, input.contextId, input.proofTicketHash, input.browserNonceHash, input.now]
      );
      return result.rows[0]?.result ?? { status: 'UNAVAILABLE', memberships: [] };
    });
  }

  /**
   * Must run on the caller's existing transaction client before session creation.
   * It deliberately does not BEGIN/COMMIT: flow consumption must commit atomically
   * with the session and audit receipt created by the calling application service.
   */
  async claimMembershipInTransaction(
    client: pg.PoolClient,
    input: ClaimVerifiedMembershipInput
  ): Promise<AuthEmailFlowResult> {
    const auth = await this.authSchema(client);
    const result = await client.query<{ result: AuthEmailFlowResult }>(
      `SELECT ${auth}.claim_verified_membership($1,$2,$3,$4,$5,$6) AS result`,
      [input.flowId, input.contextId, input.proofTicketHash, input.browserNonceHash, input.tenantId, input.now]
    );
    return result.rows[0]?.result ?? { status: 'UNAVAILABLE' };
  }

  private async authSchema(client: pg.PoolClient): Promise<string> {
    const result = await client.query<{ schema_name: string | null }>('SELECT current_schema() AS schema_name');
    const appSchema = result.rows[0]?.schema_name;
    if (!appSchema || appSchema.length > 63) throw new Error('Auth access schema is unavailable.');
    const authSchema = `${appSchema}_auth_access`;
    if (authSchema.length > 63) throw new Error('Auth access schema is unavailable.');
    return this.quoteIdentifier(authSchema);
  }

  private quoteIdentifier(value: string): string {
    return `"${value.replace(/"/g, '""')}"`;
  }

  private async withClient<T>(source: Queryable, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const isPool = 'connect' in source && typeof (source as pg.Pool).connect === 'function';
    const client = isPool ? await (source as pg.Pool).connect() : source as pg.PoolClient;
    try {
      return await fn(client);
    } finally {
      if (isPool) client.release();
    }
  }
}
