import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AuditEventDto } from '@plataforma/contracts';
import { PgAuditRepository } from '../../infrastructure/pg/audit.repo.js';
import { withTenant } from '../../db/tenant-context.js';
import { isWorkshopLanguage } from '@plataforma/contracts';

export interface TenantBrandingUpdate {
  tenantId: string;
  actorId: string;
  actorRole: AuditEventDto['actorRole'];
  expectedVersion: number;
  name?: string;
  branding?: Record<string, unknown>;
  regional?: Record<string, unknown>;
  correlationId: string;
  now?: number;
}

export class TenantBrandingService {
  private readonly audit: PgAuditRepository;

  constructor(private readonly pool: pg.Pool) {
    this.audit = new PgAuditRepository(pool);
  }

  async update(input: TenantBrandingUpdate) {
    const now = input.now ?? Date.now();
    const grouping = input.branding?.academicGrouping;
    if (grouping !== undefined && grouping !== 'FACULTY' && grouping !== 'GRADE') {
      throw Object.assign(new Error('Selecciona Facultad o Grado.'), { status: 422, code: 'ACADEMIC_GROUPING_INVALID' });
    }
    const brandingPatch={...(input.branding||{})};
    if(Object.hasOwn(brandingPatch,'workshopLanguages')||Object.hasOwn(brandingPatch,'workshopLang')||Object.hasOwn(brandingPatch,'defaultWorkshopLang')){
      const requested=brandingPatch.workshopLanguages;
      const requestedLanguages=Array.isArray(requested)?requested:null;
      const workshopLanguages=requestedLanguages?[...new Set(requestedLanguages.filter(isWorkshopLanguage))]:null;
      if(!requestedLanguages||!workshopLanguages||!workshopLanguages.length||workshopLanguages.length!==requestedLanguages.length){
        throw Object.assign(new Error('Habilita al menos un idioma de contenido válido para los talleres.'),{status:422,code:'WORKSHOP_LANGUAGES_INVALID'});
      }
      const candidate=brandingPatch.workshopLang??brandingPatch.defaultWorkshopLang??(workshopLanguages.includes('es')?'es':workshopLanguages[0]);
      if(!isWorkshopLanguage(candidate)||!workshopLanguages.includes(candidate)){
        throw Object.assign(new Error('El idioma predeterminado debe estar habilitado para los talleres.'),{status:422,code:'WORKSHOP_DEFAULT_LANGUAGE_INVALID'});
      }
      brandingPatch.workshopLanguages=workshopLanguages;
      brandingPatch.workshopLang=candidate;
      brandingPatch.defaultWorkshopLang=candidate;
    }
    return withTenant(this.pool, input.tenantId, async client => {
      const result = await client.query(
        `UPDATE tenants
         SET name = COALESCE($1, name),
             branding = COALESCE(branding, '{}'::jsonb) || COALESCE($2::jsonb, '{}'::jsonb),
             regional = COALESCE(regional, '{}'::jsonb) || COALESCE($3::jsonb, '{}'::jsonb),
             updated_at = $4,
             control_version = control_version + 1
         WHERE id = $5 AND control_version = $6
         RETURNING id, name, domain, branding, regional, control_version;`,
        [input.name || null, input.branding ? JSON.stringify(brandingPatch) : null,
          input.regional ? JSON.stringify(input.regional) : null, now, input.tenantId, input.expectedVersion]
      );

      if (!result.rowCount) {
        const exists = await client.query('SELECT id FROM tenants WHERE id = $1;', [input.tenantId]);
        if (!exists.rowCount) throw Object.assign(new Error('La institución no existe.'), { status: 404, code: 'NOT_FOUND' });
        throw Object.assign(new Error('La configuración cambió en otra sesión. Recarga los datos antes de volver a guardar.'), {
          status: 409, code: 'TENANT_CONFIGURATION_CONFLICT'
        });
      }

      const row = result.rows[0];
      await this.audit.appendWithinTransaction(client, {
        id: `aud_${randomUUID()}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        actorRole: input.actorRole,
        action: 'TENANT_CONFIGURATION_UPDATED',
        entity: 'tenant',
        entityId: input.tenantId,
        correlationId: input.correlationId,
        timestamp: now,
        metadata: {
          version: row.control_version,
          fields: [
            ...(input.name ? ['name'] : []),
            ...(input.branding ? ['branding'] : []),
            ...(input.regional ? ['regional'] : [])
          ]
        }
      });

      return {
        name: row.name,
        domain: row.domain,
        branding: row.branding || {},
        regional: row.regional || {},
        controlVersion: row.control_version
      };
    });
  }
}
