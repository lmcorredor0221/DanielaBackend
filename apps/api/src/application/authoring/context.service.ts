import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';
import type { DraftActor } from './draft-service.js';
import { RetrievalPolicyService } from '../knowledge/retrieval-policy.js';
import { HybridSearchService } from '../knowledge/hybrid-search.js';

export interface AuthorizedAuthoringContext {
  tenantId: string;
  offeringId: string | null;
  scopeResolution: 'RESOLVED' | 'LEGACY_TEMPLATE' | 'UNRESOLVED';
  institutionName: string;
  teacherId: string;
  teacherName: string;
  subjectId: string;
  subjectName: string;
  gradeLevel: string;
  competencies: Array<{ id: string; name: string }>;
  tutorRules: Array<{ kind: string; rule: string }>;
  knowledgeSources: Array<{ id: string; title: string; type: string; reference?: string; verified: boolean }>;
  knowledgeMode: string;
  curriculum?: {
    learningObjectives: Array<{ id: string; competencyIds: string[]; conceptIds: string[]; text: string }>;
    concepts: Array<{ id: string; competencyIds: string[]; name: string; description: string }>;
    curriculumCriteria: Array<{ id: string; competencyIds: string[]; objectiveIds: string[]; conceptIds: string[]; contextConceptIds: string[]; text: string }>;
  };
  sourceExcerpts?: Array<{ sourceId: string; sourceTitle: string; chunkIndex: number; title: string; content: string }>;
  missingFields: string[];
  sourceRetrieval?: {strategy:string;query:string};
}

export interface AuthoringContextOptions {
  offeringId?: string | null;
  scopeResolution?: 'RESOLVED' | 'LEGACY_TEMPLATE' | 'UNRESOLVED';
  includeCurriculum?: boolean;
  includeSourceExcerpts?: boolean;
  workshopDraftId?: string;
  retrievalQuery?:string;
  frozenContext?:AuthorizedAuthoringContext;
}

export class AuthoringContextService {
  constructor(private readonly pool: pg.Pool) {}

  async resolveAuthorizedContext(
    actor: DraftActor,
    subjectId: string,
    requestedSourceIds: string[] = [],
    options: AuthoringContextOptions = {}
  ): Promise<AuthorizedAuthoringContext> {
    const context:AuthorizedAuthoringContext=await withTenant(this.pool, actor.tenantId, async (client) => {
      // 1. Validar institución
      const institutionRes = await client.query('SELECT id, name FROM tenants WHERE id = $1', [actor.tenantId]);
      if (!institutionRes.rowCount) {
        throw Object.assign(new Error('Institución no encontrada o inactiva.'), { status: 404, code: 'TENANT_NOT_FOUND' });
      }
      const institutionName = institutionRes.rows[0].name;

      // 2. Validar docente y titularidad
      const teacherRes = await client.query(
        'SELECT id, name, role FROM users WHERE tenant_id = $1 AND id = $2 AND status = $3',
        [actor.tenantId, actor.userId, 'ACTIVE']
      );
      if (!teacherRes.rowCount) {
        throw Object.assign(new Error('Docente no encontrado o inactivo.'), { status: 404, code: 'TEACHER_NOT_FOUND' });
      }
      const teacherName = teacherRes.rows[0].name;
      const isAdmin = actor.role === 'admin' || actor.isSuperAdmin === true;

      // Resolve the edition from persisted authoring context. In ACTIVE mode a
      // subject alone is ambiguous and must never select another period's data.
      const modeRes = await client.query(
        "SELECT offering_mode FROM academic_tenant_settings WHERE tenant_id=$1",
        [actor.tenantId]
      );
      const offeringMode = modeRes.rows[0]?.offering_mode || 'LEGACY';
      const offeringId = options.offeringId || null;
      if (options.scopeResolution === 'UNRESOLVED' && !offeringId) {
        throw Object.assign(new Error('El borrador histórico debe asociarse a una edición académica antes de generar o recuperar una propuesta.'), {
          status: 409, code: 'ACADEMIC_CONTEXT_REQUIRED'
        });
      }
      if (offeringMode === 'ACTIVE' && !offeringId) {
        throw Object.assign(new Error('Selecciona la edición académica para continuar.'), {
          status: 409, code: 'ACADEMIC_CONTEXT_REQUIRED'
        });
      }
      let offering: any = null;
      if (offeringId) {
        offering = (await client.query(
          `SELECT id,subject_id,period_id,status FROM subject_offerings
           WHERE tenant_id=$1 AND id=$2 AND subject_id=$3`,
          [actor.tenantId, offeringId, subjectId]
        )).rows[0];
        if (!offering) throw Object.assign(new Error('La edición académica no coincide con la materia.'), {
          status: 409, code: 'ACADEMIC_CONTEXT_REQUIRED'
        });
        if (offeringMode === 'ACTIVE' && offering.status !== 'ACTIVE') {
          throw Object.assign(new Error('La edición académica no está activa para autoría.'), {
            status: 409, code: 'OFFERING_NOT_ACTIVE'
          });
        }
      }

      // 3. Validar asignatura autorizada y titularidad de sección
      const subjectRes = await client.query(
        `SELECT s.id, s.name, s.tutor_config, s.grade_level
         FROM subjects s
         WHERE s.tenant_id = $1 AND s.id = $2
           AND ($3 OR EXISTS (
             SELECT 1 FROM class_sections c
             WHERE c.tenant_id = s.tenant_id AND c.subject_id = s.id AND c.teacher_id = $4
               AND ($5::varchar IS NULL OR c.period_id=$6)
               AND (($5::varchar IS NULL AND c.offering_id IS NULL AND c.scope_resolution='LEGACY_TEMPLATE')
                 OR ($5::varchar IS NOT NULL AND (c.offering_id=$5 OR (c.offering_id IS NULL AND c.scope_resolution='LEGACY_TEMPLATE'))))
           ))`,
        [actor.tenantId, subjectId, isAdmin, actor.userId, offeringId, offering?.period_id || null]
      );
      if (!subjectRes.rowCount) {
        throw Object.assign(new Error('Asignatura no autorizada para el docente en este periodo.'), {
          status: 404,
          code: 'SUBJECT_NOT_AUTHORIZED'
        });
      }
      const subjectRow = subjectRes.rows[0];
      const subjectName = subjectRow.name;
      const tutorConfig = typeof subjectRow.tutor_config === 'string'
        ? JSON.parse(subjectRow.tutor_config || '{}')
        : (subjectRow.tutor_config || {});
      const gradeLevel = subjectRow.grade_level?.trim() || '';

      // 4. Cargar competencias autorizadas
      const offeringScopeKey=offeringId?`OFFER:${offeringId}`:'NULL:LEGACY_TEMPLATE';
      const compRes = await client.query(
        `SELECT id, name FROM competencies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND retired_at IS NULL ORDER BY name ASC`,
        [actor.tenantId, subjectId, offeringScopeKey]
      );
      const competencies = compRes.rows.map((r: any) => ({ id: r.id, name: r.name }));

      let curriculum: AuthorizedAuthoringContext['curriculum'];
      if (options.includeCurriculum) {
        const objectivesRes = await client.query(
          `SELECT o.id,o.text,COALESCE(array_agg(DISTINCT c.competency_id) FILTER(WHERE c.status='ACTIVE'),ARRAY[]::varchar[]) AS competency_ids,
             COALESCE(array_agg(DISTINCT k.concept_id) FILTER(WHERE k.status='ACTIVE'),ARRAY[]::varchar[]) AS concept_ids
           FROM learning_objectives o LEFT JOIN objective_competencies c ON c.tenant_id=o.tenant_id AND c.subject_id=o.subject_id AND c.offering_scope_key=o.offering_scope_key AND c.objective_id=o.id
           LEFT JOIN objective_concepts k ON k.tenant_id=o.tenant_id AND k.subject_id=o.subject_id AND k.offering_scope_key=o.offering_scope_key AND k.objective_id=o.id
           WHERE o.tenant_id=$1 AND o.subject_id=$2 AND o.offering_scope_key=$3 AND o.retired_at IS NULL GROUP BY o.id ORDER BY o.id`,
          [actor.tenantId, subjectId, offeringScopeKey]
        );
        const conceptsRes = await client.query(
          `SELECT c.id,c.name,c.description,COALESCE(array_agg(DISTINCT r.competency_id) FILTER(WHERE r.status='ACTIVE'),ARRAY[]::varchar[]) AS competency_ids
           FROM concepts c LEFT JOIN competency_concepts r ON r.tenant_id=c.tenant_id AND r.subject_id=c.subject_id AND r.offering_scope_key=c.offering_scope_key AND r.concept_id=c.id
           WHERE c.tenant_id=$1 AND c.subject_id=$2 AND c.offering_scope_key=$3 AND c.retired_at IS NULL GROUP BY c.id ORDER BY c.id`,
          [actor.tenantId, subjectId, offeringScopeKey]
        );
        const criteriaRes = await client.query(
          `SELECT c.id,c.text,COALESCE(array_agg(DISTINCT cc.competency_id) FILTER(WHERE cc.status='ACTIVE'),ARRAY[]::varchar[]) AS competency_ids,
             COALESCE(array_agg(DISTINCT co.objective_id) FILTER(WHERE co.status='ACTIVE'),ARRAY[]::varchar[]) AS objective_ids,
             COALESCE(array_agg(DISTINCT cn.concept_id) FILTER(WHERE cn.status='ACTIVE' AND cn.relation_role='LEARNING_ASSESSMENT'),ARRAY[]::varchar[]) AS concept_ids,
             COALESCE(array_agg(DISTINCT cn.concept_id) FILTER(WHERE cn.status='ACTIVE' AND cn.relation_role='CONTEXT'),ARRAY[]::varchar[]) AS context_concept_ids
           FROM curriculum_criteria c LEFT JOIN criterion_competencies cc ON cc.tenant_id=c.tenant_id AND cc.subject_id=c.subject_id AND cc.offering_scope_key=c.offering_scope_key AND cc.criterion_id=c.id
           LEFT JOIN criterion_objectives co ON co.tenant_id=c.tenant_id AND co.subject_id=c.subject_id AND co.offering_scope_key=c.offering_scope_key AND co.criterion_id=c.id
           LEFT JOIN criterion_concepts cn ON cn.tenant_id=c.tenant_id AND cn.subject_id=c.subject_id AND cn.offering_scope_key=c.offering_scope_key AND cn.criterion_id=c.id
           WHERE c.tenant_id=$1 AND c.subject_id=$2 AND c.offering_scope_key=$3 AND c.retired_at IS NULL GROUP BY c.id ORDER BY c.id`,
          [actor.tenantId, subjectId, offeringScopeKey]
        );
        curriculum = {
          learningObjectives: objectivesRes.rows.map((row:any) => ({id:String(row.id),competencyIds:row.competency_ids||[],conceptIds:row.concept_ids||[],text:String(row.text||'').slice(0,500)})),
          concepts: conceptsRes.rows.map((row:any) => ({id:String(row.id),competencyIds:row.competency_ids||[],name:String(row.name||'').slice(0,200),description:String(row.description||'').slice(0,400)})),
          curriculumCriteria: criteriaRes.rows.map((row:any) => ({id:String(row.id),competencyIds:row.competency_ids||[],objectiveIds:row.objective_ids||[],conceptIds:row.concept_ids||[],contextConceptIds:row.context_concept_ids||[],text:String(row.text||'').slice(0,500)}))
        };
      }

      // 5. Cargar reglas socráticas institucionales de la asignatura
      const tutorRules = Array.isArray(tutorConfig.tutorRules)
        ? tutorConfig.tutorRules.map((r: any) => ({ kind: r.kind || 'Regla', rule: r.rule }))
        : [];

      // 6. Cargar fuentes de conocimiento verificadas solicitadas
      const uniqueSourceIds = [...new Set(requestedSourceIds)].filter(Boolean);
      let knowledgeSources: any[] = [];
      if (uniqueSourceIds.length > 0) {
        const bindingJoin=options.workshopDraftId
          ? `JOIN knowledge_source_bindings b ON b.tenant_id=ks.tenant_id AND b.subject_id=ks.subject_id AND b.source_id=ks.id
              AND b.draft_id=$4 AND b.binding_type='REFERENCE' AND b.binding_status='ACTIVE'
              AND (($5::varchar IS NULL AND b.offering_id IS NULL) OR (b.offering_id=$5 AND b.pinned_content_hash=ks.content_hash))`
          : offeringId
            ? `JOIN knowledge_source_bindings b ON b.tenant_id=ks.tenant_id AND b.subject_id=ks.subject_id AND b.source_id=ks.id
                AND b.offering_id=$4 AND b.binding_type='REFERENCE' AND b.binding_status='ACTIVE' AND b.pinned_content_hash=ks.content_hash
                AND b.draft_id IS NULL AND b.tutor_profile_id IS NULL AND b.use_purpose<>'PRIVATE_REFERENCE'`
            : '';
        const sourceParams=options.workshopDraftId?[actor.tenantId,subjectId,uniqueSourceIds,options.workshopDraftId,offeringId]
          : offeringId?[actor.tenantId,subjectId,uniqueSourceIds,offeringId]:[actor.tenantId,subjectId,uniqueSourceIds];
        const sourcesRes = await client.query(`SELECT ks.id,ks.title,ks.type,ks.reference,ks.verified FROM knowledge_sources ks
              ${bindingJoin}
              WHERE ks.tenant_id=$1 AND ks.subject_id=$2 AND ks.verified=TRUE AND ks.source_status='ACTIVE' AND ks.id=ANY($3::varchar[]) ORDER BY ks.id ASC`,sourceParams);
        if (sourcesRes.rowCount !== uniqueSourceIds.length) {
          throw Object.assign(new Error(options.workshopDraftId?'Revisa la asociación explícita de las fuentes seleccionadas con este borrador.':'Revisa la asignatura y verifica que las fuentes seleccionadas estén disponibles.'), {
            status: 422, code: 'DRAFT_REFERENCE_INVALID',
            issues: [{ path: 'config.knowledgeSourceIds', message: 'Hay una fuente ausente o asociada a otro contexto.' }]
          });
        }
        knowledgeSources = sourcesRes.rows;
      }

      let sourceExcerpts: AuthorizedAuthoringContext['sourceExcerpts'];
      if (options.includeSourceExcerpts && uniqueSourceIds.length > 0 && !options.frozenContext?.sourceRetrieval) {
        const excerptBindingJoin=options.workshopDraftId
          ? `JOIN knowledge_source_bindings b ON b.tenant_id=s.tenant_id AND b.subject_id=s.subject_id AND b.source_id=s.id AND b.draft_id=$4
              AND b.binding_type='REFERENCE' AND b.binding_status='ACTIVE' AND (($5::varchar IS NULL AND b.offering_id IS NULL) OR (b.offering_id=$5 AND b.pinned_content_hash=s.content_hash))`
          : offeringId
            ? `JOIN knowledge_source_bindings b ON b.tenant_id=s.tenant_id AND b.subject_id=s.subject_id AND b.source_id=s.id AND b.offering_id=$4
                AND b.binding_type='REFERENCE' AND b.binding_status='ACTIVE' AND b.pinned_content_hash=s.content_hash AND b.draft_id IS NULL
                AND b.tutor_profile_id IS NULL AND b.use_purpose<>'PRIVATE_REFERENCE'`
            : '';
        const excerptParams=options.workshopDraftId?[actor.tenantId,subjectId,uniqueSourceIds,options.workshopDraftId,offeringId]
          : offeringId?[actor.tenantId,subjectId,uniqueSourceIds,offeringId]:[actor.tenantId,subjectId,uniqueSourceIds];
        const excerpts = await client.query(
          `SELECT c.source_id, s.title AS source_title, c.chunk_index, c.title, left(c.content,1200) AS content
           FROM knowledge_chunks c
           JOIN knowledge_sources s ON s.tenant_id=c.tenant_id AND s.id=c.source_id
           ${excerptBindingJoin}
           WHERE c.tenant_id=$1 AND s.subject_id=$2 AND s.verified=TRUE AND s.source_status='ACTIVE' AND c.source_id=ANY($3::varchar[])
           ORDER BY c.source_id,c.chunk_index LIMIT 12`,
          excerptParams
        );
        sourceExcerpts = excerpts.rows.map((row:any) => ({
          sourceId:row.source_id,sourceTitle:row.source_title,chunkIndex:Number(row.chunk_index),
          title:String(row.title||'').slice(0,200),content:String(row.content||'').slice(0,1200)
        }));
      }

      // 7. Evaluar campos obligatorios faltantes explícitamente
      const missingFields: string[] = [];
      if (!gradeLevel.trim()) missingFields.push('gradeLevel');
      if (competencies.length === 0) missingFields.push('competencies');

      return {
        tenantId: actor.tenantId,
        offeringId,
        scopeResolution: options.scopeResolution || (offeringId ? 'RESOLVED' : (options.workshopDraftId ? 'UNRESOLVED' : 'LEGACY_TEMPLATE')),
        institutionName,
        teacherId: actor.userId,
        teacherName,
        subjectId,
        subjectName,
        gradeLevel,
        competencies,
        tutorRules,
        knowledgeSources,
        knowledgeMode: tutorConfig.knowledgeMode || 'HYBRID',
        ...(curriculum?{curriculum}:{}),
        ...(sourceExcerpts?{sourceExcerpts}:{}),
        missingFields
      };
    });
    if(options.frozenContext?.sourceRetrieval){
      // Resume uses the exact authorized excerpts saved by the original operation.
      const frozen=options.frozenContext;
      await withTenant(this.pool,actor.tenantId,async c=>{
        for(const excerpt of frozen.sourceExcerpts||[]){
          if(!context.knowledgeSources.some(s=>s.id===excerpt.sourceId))throw Object.assign(new Error('Cambió una fuente de la operación.'),{code:'AUTHORING_RESUME_CONTEXT_CHANGED',status:409});
          const rows=(await c.query('SELECT content FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2 AND position($3 in content)>0 LIMIT 1',[actor.tenantId,excerpt.sourceId,excerpt.content])).rows;
          if(!rows.length)throw Object.assign(new Error('Cambió el texto documental guardado para la operación.'),{code:'AUTHORING_RESUME_CONTEXT_CHANGED',status:409});
        }
      });
      return {...context,sourceExcerpts:frozen.sourceExcerpts,sourceRetrieval:frozen.sourceRetrieval};
    }
    if(process.env.KNOWLEDGE_HYBRID_ENABLED==='true'&&options.includeSourceExcerpts&&options.retrievalQuery&&context.knowledgeSources.length){
      const policy=await new RetrievalPolicyService(this.pool).resolve(actor.tenantId,subjectId,undefined,'AUTHORING',context.offeringId||undefined);
      if(policy.strategy==='HYBRID_V1'){
        const query=options.retrievalQuery.slice(0,4000);
        const result=await new HybridSearchService(this.pool).search({tenantId:actor.tenantId,subjectId,offeringId:context.offeringId||undefined,draftId:options.workshopDraftId,
          sourceIds:context.knowledgeSources.map(s=>s.id),purpose:'AUTHORING',actorId:actor.userId},query,policy);
        context.sourceExcerpts=result.chunks.map(c=>({sourceId:c.sourceId,sourceTitle:c.sourceTitle,chunkIndex:0,title:c.title,content:c.content}));
        context.sourceRetrieval={strategy:result.mode,query};
      }
    }
    return context;
  }
}
