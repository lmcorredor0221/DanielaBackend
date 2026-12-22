import { ZodError } from 'zod';
import crypto from 'node:crypto';
import type pg from 'pg';
import {hasTrustedReviewUnitCheckpoint,sealReviewUnitCheckpoint,AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,reviewUnitCheckpointKey} from './review-quality.service.js';
import {authoringBudgetHash} from './execution-budget.js';
import {mergeRecoveredDesignIntoDraft,mergeRecoveredQuestionIntoDraft,recoveredQuestionFromCheckpoint,recoveredQuestionFromReviewUnitCheckpoint} from './recovery-adoption.js';
import {questionRecoveryCodes} from './question-recovery.js';
import {canonicalAuthoringJson,authoringIntegrityFindings,authoringIntegrityDeltaFindings,diagnoseWorkshopAuthoring,ensureDraftItemIds,mergeWorkshopConfigPatch,normalizeDraftContent,ValidationError,workshopAuthoringPatchFields} from '@plataforma/domain';
import {withTenant} from '../../db/tenant-context.js';
import {PublishWorkshopUseCase,type PublishWorkshopCommand} from '../publish-workshop.js';
import {PgAssessmentPolicyRepository} from '../../infrastructure/pg/assessment-policy.repo.js';
import {currentPedagogicalWelcome,pedagogicalWelcomeSourceHash} from '@plataforma/domain';
import {AUTHORING_REVIEW_CONTRACT_VERSION,resolveAssessmentPolicy,isWorkshopLanguage,resolveWorkshopLanguage,WORKSHOP_LANGUAGES,type WorkshopLanguage} from '@plataforma/contracts';
import {generatedReviewMatchesSnapshot,hasTrustedPedagogicalReview,hasTrustedPartialPedagogicalReview,pedagogicalReviewRequired,refreshPedagogicalReview,sealPedagogicalReview,teacherPedagogicalReview} from './review-quality.service.js';
import {pedagogicalContentHash} from '@plataforma/domain';
import {PgAuthoringOperationRepository} from '../../infrastructure/pg/authoring-operation.repo.js';
import type {SecurityPrincipal} from '@plataforma/domain';
import {AcademicOfferingAccessService} from '../academic/subject-offering-access.service.js';
import {mapWorkshopToOffering, type WorkshopInheritanceMaps, type WorkshopInheritanceSource, type WorkshopInheritanceTarget} from '../academic/workshop-inheritance-mapper.js';
import {bindKnowledgeSourceToOffering} from '../../infrastructure/pg/knowledge.repo.js';

export interface DraftActor {tenantId:string;userId:string;role:string;isSuperAdmin?:boolean}
const admin=(p:DraftActor)=>p.role==='admin'||p.isSuperAdmin===true;
const conflict=(message:string,code='DRAFT_REVISION_CONFLICT')=>Object.assign(new Error(message),{status:409,code});
const missing=(message='Borrador o contexto no encontrado.')=>Object.assign(new Error(message),{status:404,code:'NOT_FOUND'});
const hash=(value:unknown)=>crypto.createHash('sha256').update(canonicalAuthoringJson(value)).digest('hex');
async function workshopLanguageSettings(client:pg.PoolClient,tenantId:string):Promise<{enabled:WorkshopLanguage[];defaultLanguage:WorkshopLanguage}> {
  const row=(await client.query('SELECT branding,regional FROM tenants WHERE id=$1',[tenantId])).rows[0];
  const branding=typeof row?.branding==='string'?JSON.parse(row.branding):row?.branding||{};
  const regional=typeof row?.regional==='string'?JSON.parse(row.regional):row?.regional||{};
  const configured=Array.isArray(branding.workshopLanguages)?branding.workshopLanguages.filter(isWorkshopLanguage):[...WORKSHOP_LANGUAGES];
  const enabled=[...new Set<WorkshopLanguage>(configured)];
  const languages=enabled.length?enabled:(Array.isArray(branding.workshopLanguages)?['es' as const]:[...WORKSHOP_LANGUAGES]);
  const requested=branding.workshopLang??branding.defaultWorkshopLang??regional.workshopLang;
  const candidate=isWorkshopLanguage(requested)?requested:'es';
  const defaultLanguage=languages.includes(candidate)?candidate:(languages.includes('es')?'es':languages[0]);
  return {enabled:languages,defaultLanguage};
}
function configWithWorkshopLanguage(input:any,language:WorkshopLanguage):any {
  const config=input?.config&&typeof input.config==='object'&&!Array.isArray(input.config)?input.config:{};
  return {...input,config:{...config,language:config.language??config.lang??language}};
}
const configuredIds=(value:unknown,label:string):string[]=>{
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.some(id=>typeof id!=='string'||!id.trim()||id.length>64)) throw new ValidationError(`${label}: se requiere una lista de identificadores válidos.`);
  return value;
};
type ItemPosition=[number,number];
export type CandidateTeacherEdits={title?:string;objective?:string;questions?:{id:string;text:string}[]};
// Only modify the copy used for this application. Never edit the operation, its AI output or the original draft.
function applyTeacherEdits(patch:any,edits:CandidateTeacherEdits,locked:string[]){
  const reject=()=>{throw Object.assign(new Error('Revisa la selección. Solo se pueden editar campos propuestos, marcados y sin bloqueo.'),
    {status:422,code:'AUTHORING_CANDIDATE_EDITS_INVALID'});};
  if(!Object.keys(edits).length||Object.keys(edits).some(k=>!['title','objective','questions'].includes(k)))reject();
  for(const key of ['title','objective'] as const){
    const text=edits[key];
    if(text===undefined)continue;
    if(locked.includes(key)||typeof patch[key]!=='string'||!text.trim()||text.length>(key==='title'?500:8000))reject();
    patch[key]=text.trim();
  }
  if(!edits.questions)return;
  if(locked.includes('phases')||!edits.questions.length||edits.questions.length>100)reject();
  const seen=new Set<string>();
  const items=(patch.phases||[]).flatMap((phase:any)=>(phase.items||[]).map((item:any)=>({item,phase})));
  for(const {id,text} of edits.questions){
    const matches=items.filter((row:any)=>row.item.id===id);
    if(!id||seen.has(id)||matches.length!==1||!text.trim()||text.length>8000)reject();
    seen.add(id);
    const {item,phase}=matches[0];
    // A linked graph must go through the existing joint formula and support editor.
    if(item.supportPlan?.type==='FUNCTION_GRAPH'||phase.supportPlan?.plan?.type==='FUNCTION_GRAPH')reject();
    item.question=text.trim();
    for(const alias of ['q','prompt'])if(Object.hasOwn(item,alias))item[alias]=item.question;
    if(item.curriculum||item.activityPlan?.curriculum)item.curriculumReview='Enunciado editado por el docente';
    if(item.provenance)item.sourceEdited=true;
    if(item.assessmentSpec){
      item.assessmentSpecNeedsReview={spec:item.assessmentSpec,reason:'Cambió el enunciado propuesto. Revisa la evaluación.'};
      delete item.assessmentSpec;
    }
  }
}

type HintChoice={questionId:string;index:number};
const invalidHintChoice=()=>Object.assign(new Error('Selecciona pistas válidas de una pregunta vigente sin repetirlas.'),{status:422,code:'AUTHORING_HINT_SELECTION_INVALID'});

// Only server-owned strings from this operation are eligible. Never merge a
// whole candidate phase or its review when the teacher accepts one hint.
function selectedHintPatch(config:any,proposal:any,choices:HintChoice[],locked:string[]){
  if(locked.includes('phases')||locked.includes('hints'))throw invalidHintChoice();
  const phases=structuredClone(config.phases||[]);
  const items=(list:any[])=>list.flatMap(phase=>phase.items||[]);
  const originals=items(phases),offered=items(proposal.phases||[]);
  for(const {questionId,index} of choices){
    const matches=originals.filter(item=>item.id===questionId);
    const sources=offered.filter(item=>item.id===questionId);
    if(matches.length!==1||sources.length!==1)throw invalidHintChoice();
    const item=matches[0],hint=sources[0].hints?.[index];
    if(!Array.isArray(sources[0].hints)||typeof hint!=='string'||!hint.trim())throw invalidHintChoice();
    item.hints??=[];
    if(!Array.isArray(item.hints)||index>item.hints.length)throw invalidHintChoice();
    item.hints[index]=hint;
  }
  return {phases};
}
/** Remove only IDs introduced by draft normalization, and only when the same normalization recreates them. */
function withoutGeneratedCandidateItemIds(configInput:any,positions:ItemPosition[]) {
  if(!positions.length)return null;
  const config=JSON.parse(canonicalAuthoringJson(configInput));
  for(const [phaseIndex,itemIndex] of positions){
    const item=config.phases?.[phaseIndex]?.items?.[itemIndex];
    if(!item||typeof item.id!=='string')return null;
    delete item.id;
  }
  const normalized=ensureDraftItemIds(config,config.schemaVersion);
  for(const [phaseIndex,itemIndex] of positions){
    if(normalized.phases?.[phaseIndex]?.items?.[itemIndex]?.id!==configInput.phases?.[phaseIndex]?.items?.[itemIndex]?.id)return null;
  }
  return config;
}
function positionsWithoutCandidateIds(candidate:any,config:any):ItemPosition[] {
  const positions:ItemPosition[]=[];
  for(const [phaseIndex,phase] of (candidate?.phases||[]).entries())for(const [itemIndex,item] of (phase?.items||[]).entries()){
    if(item?.id===undefined&&config?.phases?.[phaseIndex]?.items?.[itemIndex]?.id!==undefined)positions.push([phaseIndex,itemIndex]);
  }
  return positions;
}
function requireRevision(row:any,revision:number) {
  if(!Number.isInteger(revision)||revision!==Number(row.version)) throw conflict('El borrador cambió; recarga su revisión actual.');
}
export function sameEditableDraftContent(incoming:any,persisted:any):boolean {
  const current=normalizeDraftContent({title:persisted.title,subjectId:persisted.subjectId,config:persisted.config,publication:persisted.publication||{}});
  const projection=(value:any)=>{
    const config=structuredClone(value.config);delete config.pedagogicalReview;
    const publication=structuredClone(value.publication||{});
    if(Array.isArray(publication.recipientStudentIds)&&publication.recipientStudentIds.length===0)delete publication.recipientStudentIds;
    return {title:value.title,subjectId:value.subjectId,config,publication};
  };
  return canonicalAuthoringJson(projection(incoming))===canonicalAuthoringJson(projection(current));
}
export function draftDto(row:any) {
  const config=typeof row.config==='string'?JSON.parse(row.config):row.config||{};
  const title=row.title||'';
  return {id:row.id,tenantId:row.tenant_id,teacherId:row.teacher_id,subjectId:row.subject_id,
    offeringId:row.offering_id||null,scopeResolution:row.scope_resolution||'UNRESOLVED',title,config,
    publication:row.publication||{},revision:Number(row.version),version:Number(row.version),status:row.deleted_at?'DELETED':row.status||'DRAFT',
    deletedAt:row.deleted_at==null?null:Number(row.deleted_at),deletedById:row.deleted_by_id||null,
    deletedFromStatus:row.deleted_at?(row.status||'DRAFT'):null,previewCount:Number(row.preview_count||0),
    contentHash:row.content_hash||null,contextSnapshot:row.context_snapshot||null,
    pedagogicalReviewState:!pedagogicalReviewRequired(config)?'NOT_REQUIRED':hasTrustedPedagogicalReview(config,row.tenant_id,row.id)?'CURRENT':hasTrustedPartialPedagogicalReview(config,row.tenant_id,row.id)?'PARTIAL':config.pedagogicalReview?'STALE':'MISSING',
    approval:row.approved_by_id?{
      draftRevision:Number(row.version),contentHash:row.content_hash,approvedById:row.approved_by_id,approvedAt:Number(row.approved_at)}:null,
    publishedResult:row.published_result||null,sourceWorkshopId:row.source_workshop_id||null,basePublishedVersion:row.base_published_version==null?null:Number(row.base_published_version),
    diagnostics:diagnoseWorkshopAuthoring(config,title),
    createdAt:Number(row.created_at),updatedAt:Number(row.updated_at)};
}

// Convert only errors from parsing a teacher's submitted configuration.
// Persisted versions and unexpected runtime failures retain their original handling.
function normalizeSubmittedDraft(input: Parameters<typeof normalizeDraftContent>[0]) {
  try {
    return normalizeDraftContent(input);
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    const issues = error.issues.map(issue => ({
      path: ['config', ...issue.path].join('.'),
      message: issue.message
    }));
    throw Object.assign(new ValidationError(issues[0]?.message || 'Revisa la configuración del borrador.'), { issues });
  }
}

export class AuthoringDraftService {
  private readonly operations:PgAuthoringOperationRepository;
  constructor(private readonly pool:pg.Pool){this.operations=new PgAuthoringOperationRepository(pool);}
  async listSources(p:DraftActor,id:string) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const draft=await this.load(client,p,id);
      const sources=(await client.query(`SELECT ks.id,ks.subject_id AS "subjectId",ks.tutor_profile_id AS "tutorId",
          ks.owner_draft_id AS "ownerDraftId",ks.title,ks.type,ks.reference,ks.verified,
          count(kc.id)::int AS "chunkCount"
        FROM knowledge_source_bindings b
        JOIN knowledge_sources ks ON ks.tenant_id=b.tenant_id AND ks.subject_id=b.subject_id AND ks.id=b.source_id
        LEFT JOIN knowledge_chunks kc ON kc.tenant_id=ks.tenant_id AND kc.source_id=ks.id
        WHERE b.tenant_id=$1 AND b.subject_id=$2 AND b.draft_id=$3 AND b.binding_type='REFERENCE' AND ks.verified=TRUE AND ks.source_status='ACTIVE'
          AND b.binding_status='ACTIVE' AND (b.offering_id IS NULL OR (b.offering_id=$4 AND b.pinned_content_hash=ks.content_hash))
        GROUP BY ks.id ORDER BY ks.title,ks.id`,[p.tenantId,draft.subject_id,id,draft.offering_id||null])).rows;
      return {draftId:id,subjectId:draft.subject_id,revision:Number(draft.version),sources};
    });
  }
  private async load(client:pg.PoolClient,p:DraftActor,id:string,lock=false,includeDeleted=false) {
    const row=(await client.query(`SELECT d.*,(SELECT count(*)::int FROM authoring_preview_sessions ps
        WHERE ps.tenant_id=d.tenant_id AND ps.draft_id=d.id) AS preview_count,a.approved_by_id,a.approved_at FROM workshop_drafts d
      LEFT JOIN workshop_approvals a ON a.tenant_id=d.tenant_id AND a.draft_id=d.id AND a.draft_revision=d.version AND a.content_hash=d.content_hash
      WHERE d.tenant_id=$1 AND d.id=$2 AND (d.teacher_id=$3 OR $4 OR (
        d.source_workshop_id IS NOT NULL AND d.offering_id IS NOT NULL AND EXISTS(
          SELECT 1 FROM class_sections cs JOIN subject_offerings so
            ON so.tenant_id=cs.tenant_id AND so.id=cs.offering_id AND so.subject_id=cs.subject_id AND so.period_id=cs.period_id
          WHERE cs.tenant_id=d.tenant_id AND cs.subject_id=d.subject_id AND cs.offering_id=d.offering_id AND cs.teacher_id=$3
        )
      )) AND ($5 OR d.deleted_at IS NULL)${lock?' FOR UPDATE OF d':''}`,
      [p.tenantId,id,p.userId,admin(p),includeDeleted])).rows[0];
    if(!row) throw missing();return row;
  }
  private async subject(client:pg.PoolClient,p:DraftActor,id:string) {
    const subject=(await client.query(`SELECT id,name,tutor_config,grade_level FROM subjects s WHERE s.tenant_id=$1 AND s.id=$2
      AND ($3 OR EXISTS(SELECT 1 FROM class_sections c WHERE c.tenant_id=s.tenant_id AND c.subject_id=s.id AND c.teacher_id=$4))`,[p.tenantId,id,admin(p),p.userId])).rows[0];
    if(!subject) throw missing();
    subject.grade_level = subject.grade_level?.trim() || '';
    return subject;
  }
  private async resolveScope(client:pg.PoolClient,p:DraftActor,subjectId:string,requestedOfferingId?:string|null,existingRow?:any,allowPreparingRead=false):Promise<{
    offeringId:string|null;scopeResolution:'RESOLVED'|'LEGACY_TEMPLATE'|'UNRESOLVED';periodId:string|null
  }> {
    const mode=(await client.query('SELECT offering_mode FROM academic_tenant_settings WHERE tenant_id=$1',[p.tenantId])).rows[0]?.offering_mode||'LEGACY';
    const persistedOfferingId=existingRow?.offering_id||null;
    const requested=requestedOfferingId||null;
    if(persistedOfferingId&&requested&&persistedOfferingId!==requested)
      throw conflict('El borrador ya pertenece a otra edición académica y no puede trasladarse.','ACADEMIC_CONTEXT_MISMATCH');
    if(existingRow?.source_workshop_id&&existingRow?.scope_resolution==='UNRESOLVED'&&requested)
      throw conflict('La edición publicada de origen no tiene un período verificable; no se puede asignar este borrador a otro período.','PUBLISHED_BASE_SCOPE_UNRESOLVED');
    const offeringId=persistedOfferingId||requested;
    if(mode==='ACTIVE'&&!offeringId)
      throw conflict('Selecciona una edición académica para crear, editar o recuperar este borrador.','ACADEMIC_CONTEXT_REQUIRED');
    if(!offeringId){
      if(existingRow?.scope_resolution==='UNRESOLVED')
        throw conflict('El borrador histórico requiere que se resuelva su edición académica antes de editarlo.','ACADEMIC_CONTEXT_REQUIRED');
      return {offeringId:null,scopeResolution:existingRow?.scope_resolution==='UNRESOLVED'?'UNRESOLVED':'LEGACY_TEMPLATE',periodId:null};
    }
    const offering=(await client.query(`SELECT id,subject_id,period_id,status FROM subject_offerings
      WHERE tenant_id=$1 AND id=$2 AND subject_id=$3`,[p.tenantId,offeringId,subjectId])).rows[0];
    if(!offering)throw conflict('La edición académica no coincide con la materia del borrador.','ACADEMIC_CONTEXT_MISMATCH');
    if(mode==='ACTIVE'&&offering.status!=='ACTIVE'&&!(allowPreparingRead&&offering.status==='PREPARING'))throw conflict('La edición académica no está activa para autoría.','OFFERING_NOT_ACTIVE');
    if(!admin(p)){
      const assigned=(await client.query(`SELECT 1 FROM class_sections cs WHERE cs.tenant_id=$1 AND cs.subject_id=$2
        AND cs.period_id=$3 AND cs.teacher_id=$4 AND (cs.offering_id=$5 OR (cs.offering_id IS NULL AND cs.scope_resolution='LEGACY_TEMPLATE')) LIMIT 1`,
        [p.tenantId,subjectId,offering.period_id,p.userId,offeringId])).rowCount===1;
      if(!assigned)throw missing('No tienes asignación docente para esta materia y edición académica.');
    }
    return {offeringId,scopeResolution:'RESOLVED' as const,periodId:offering.period_id};
  }
  private async context(client:pg.PoolClient,p:DraftActor,content:any,draftId?:string,requireBindings=false,scope?:{offeringId:string|null;scopeResolution:'RESOLVED'|'LEGACY_TEMPLATE'|'UNRESOLVED';periodId:string|null}) {
    const resolved=scope||await this.resolveScope(client,p,content.subjectId);
    const subject=await this.subject(client,p,content.subjectId);
    const institution=(await client.query('SELECT id,name FROM tenants WHERE id=$1',[p.tenantId])).rows[0];
    const publication=content.publication||{};
    const sections=(await client.query(`SELECT id,group_name,subject_id,teacher_id FROM class_sections WHERE tenant_id=$1 AND id=ANY($2::varchar[])
      AND ($3::varchar IS NULL OR period_id=$4)
      AND (($3::varchar IS NULL AND offering_id IS NULL AND scope_resolution='LEGACY_TEMPLATE')
        OR ($3::varchar IS NOT NULL AND (offering_id=$3 OR (offering_id IS NULL AND scope_resolution='LEGACY_TEMPLATE')))) ORDER BY id`,
      [p.tenantId,publication.targetSectionIds||[],resolved.offeringId,resolved.periodId])).rows;
    if(sections.length!==(publication.targetSectionIds||[]).length||sections.some(row=>row.subject_id!==content.subjectId||(!admin(p)&&row.teacher_id!==p.userId))) throw missing();
    const sourceIds=[...new Set<string>(content.config.knowledgeSourceIds||[])].sort();
    const privateSourceIds=sourceIds.filter(id=>content.config.knowledgeSourceRoles?.[id]==='PRIVATE_REFERENCE');
    const sources=sourceIds.length?(await client.query(`SELECT ks.id,ks.title,ks.type,ks.reference,ks.verified,ks.source_status,ks.tutor_profile_id,ks.owner_draft_id,ks.content_hash
      FROM knowledge_sources ks
      WHERE ks.tenant_id=$1 AND ks.subject_id=$2 AND ks.verified=TRUE AND ks.source_status='ACTIVE'
        AND ks.id=ANY($3::varchar[]) AND (ks.id=ANY($4::varchar[]) OR NOT EXISTS(
          SELECT 1 FROM knowledge_source_bindings private_use WHERE private_use.tenant_id=ks.tenant_id AND private_use.subject_id=ks.subject_id
            AND private_use.source_id=ks.id AND private_use.binding_type='REFERENCE' AND private_use.use_purpose='PRIVATE_REFERENCE'))
        AND ($5::varchar IS NULL OR EXISTS(SELECT 1 FROM knowledge_source_bindings scoped WHERE scoped.tenant_id=ks.tenant_id AND scoped.subject_id=ks.subject_id
          AND scoped.source_id=ks.id AND scoped.binding_type='REFERENCE' AND scoped.offering_id=$5 AND scoped.binding_status='ACTIVE'
          AND scoped.pinned_content_hash=ks.content_hash AND (scoped.draft_id=$6 OR (scoped.draft_id IS NULL AND scoped.tutor_profile_id IS NULL))))
      ORDER BY ks.id`,
      [p.tenantId,content.subjectId,sourceIds,privateSourceIds,resolved.offeringId,draftId||null])).rows:[];
    if(sources.length!==sourceIds.length) throw Object.assign(
      new Error('Revisa las fuentes seleccionadas: cada documento debe pertenecer al repositorio verificado y activo de esta asignatura.'),
      {status:422,code:'DRAFT_REFERENCE_INVALID',issues:[{path:'config.knowledgeSourceIds',message:'Hay una fuente ausente o asociada a otro contexto.'}]}
    );
    if(requireBindings&&draftId&&sourceIds.length){
      const bindings=await client.query(`SELECT b.source_id FROM knowledge_source_bindings b JOIN knowledge_sources s ON s.tenant_id=b.tenant_id AND s.subject_id=b.subject_id AND s.id=b.source_id
        WHERE b.tenant_id=$1 AND b.subject_id=$2 AND b.draft_id=$3 AND b.binding_type='REFERENCE' AND b.source_id=ANY($4::varchar[])
          AND s.verified=TRUE AND s.source_status='ACTIVE' AND b.binding_status='ACTIVE'
          AND (($5::varchar IS NULL AND b.offering_id IS NULL) OR (b.offering_id=$5 AND b.pinned_content_hash=s.content_hash))`,[p.tenantId,content.subjectId,draftId,sourceIds,resolved.offeringId]);
      if(bindings.rowCount!==sourceIds.length)throw Object.assign(new Error('Algún documento dejó de estar asociado explícitamente a este borrador. Vuelve a seleccionarlo en el editor.'),
        {status:422,code:'DRAFT_SOURCE_BINDING_REQUIRED',issues:[{path:'config.knowledgeSourceIds',message:'Falta una asociación documental explícita con este taller.'}]});
    }
    const frozen=[];
    for(const source of sources) {
      const chunks=(await client.query('SELECT id,chunk_index,title,content FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2 ORDER BY chunk_index,id',[p.tenantId,source.id])).rows;
      frozen.push({...source,contentHash:source.content_hash?.trim()||hash({source,chunks}),chunks});
    }
    const selected={
      competencyIds:new Set<string>([...configuredIds(content.config.competencyIds,'Competencias'),...configuredIds(content.config.compIds,'Competencias')]),
      learningObjectiveIds:new Set<string>(),
      conceptIds:new Set<string>(),
      curriculumCriterionIds:new Set<string>()
    };
    const focus=content.config.curriculumFocus||{};
    for(const key of Object.keys(selected) as Array<keyof typeof selected>)for(const id of focus[key]||[])selected[key].add(id);
    for(const phase of content.config.phases||[]) for(const item of phase.items||[]) for(const key of Object.keys(selected) as Array<keyof typeof selected>)
      for(const id of item.curriculum?.[key]||[]) selected[key].add(id);
    const offeringScopeKey=resolved.offeringId?`OFFER:${resolved.offeringId}`:'NULL:LEGACY_TEMPLATE';
    const scopeSql='AND offering_scope_key=$4';
    const competencies=await client.query(`SELECT id,name,description FROM competencies WHERE tenant_id=$1 AND subject_id=$2 AND id=ANY($3::varchar[]) ${scopeSql} AND retired_at IS NULL ORDER BY id`,[p.tenantId,content.subjectId,[...selected.competencyIds],offeringScopeKey]);
    const objectives=await client.query(`SELECT o.id,o.text,COALESCE(array_agg(DISTINCT r.competency_id) FILTER(WHERE r.status='ACTIVE'),ARRAY[]::varchar[]) competency_ids,
      COALESCE(array_agg(DISTINCT c.concept_id) FILTER(WHERE c.status='ACTIVE'),ARRAY[]::varchar[]) concept_ids
      FROM learning_objectives o LEFT JOIN objective_competencies r ON r.tenant_id=o.tenant_id AND r.subject_id=o.subject_id AND r.offering_scope_key=o.offering_scope_key AND r.objective_id=o.id
      LEFT JOIN objective_concepts c ON c.tenant_id=o.tenant_id AND c.subject_id=o.subject_id AND c.offering_scope_key=o.offering_scope_key AND c.objective_id=o.id
      WHERE o.tenant_id=$1 AND o.subject_id=$2 AND o.id=ANY($3::varchar[]) AND o.offering_scope_key=$4 AND o.retired_at IS NULL GROUP BY o.id ORDER BY o.id`,[p.tenantId,content.subjectId,[...selected.learningObjectiveIds],offeringScopeKey]);
    const concepts=await client.query(`SELECT c.id,c.name,c.description,COALESCE(array_agg(DISTINCT r.competency_id) FILTER(WHERE r.status='ACTIVE'),ARRAY[]::varchar[]) competency_ids
      FROM concepts c LEFT JOIN competency_concepts r ON r.tenant_id=c.tenant_id AND r.subject_id=c.subject_id AND r.offering_scope_key=c.offering_scope_key AND r.concept_id=c.id
      WHERE c.tenant_id=$1 AND c.subject_id=$2 AND c.id=ANY($3::varchar[]) AND c.offering_scope_key=$4 AND c.retired_at IS NULL GROUP BY c.id ORDER BY c.id`,[p.tenantId,content.subjectId,[...selected.conceptIds],offeringScopeKey]);
    const curriculumCriteria=await client.query(`SELECT c.id,c.text,COALESCE(array_agg(DISTINCT cc.competency_id) FILTER(WHERE cc.status='ACTIVE'),ARRAY[]::varchar[]) competency_ids,
      COALESCE(array_agg(DISTINCT co.objective_id) FILTER(WHERE co.status='ACTIVE'),ARRAY[]::varchar[]) objective_ids,
      COALESCE(array_agg(DISTINCT cn.concept_id) FILTER(WHERE cn.status='ACTIVE'),ARRAY[]::varchar[]) concept_ids
      FROM curriculum_criteria c LEFT JOIN criterion_competencies cc ON cc.tenant_id=c.tenant_id AND cc.subject_id=c.subject_id AND cc.offering_scope_key=c.offering_scope_key AND cc.criterion_id=c.id
      LEFT JOIN criterion_objectives co ON co.tenant_id=c.tenant_id AND co.subject_id=c.subject_id AND co.offering_scope_key=c.offering_scope_key AND co.criterion_id=c.id
      LEFT JOIN criterion_concepts cn ON cn.tenant_id=c.tenant_id AND cn.subject_id=c.subject_id AND cn.offering_scope_key=c.offering_scope_key AND cn.criterion_id=c.id
      WHERE c.tenant_id=$1 AND c.subject_id=$2 AND c.id=ANY($3::varchar[]) AND c.offering_scope_key=$4 AND c.retired_at IS NULL GROUP BY c.id ORDER BY c.id`,[p.tenantId,content.subjectId,[...selected.curriculumCriterionIds],offeringScopeKey]);
    if(competencies.rows.length!==selected.competencyIds.size) throw Object.assign(
      new Error('Vincula las competencias del taller con el catálogo vigente de esta asignatura.'),
      {status:422,code:'DRAFT_REFERENCE_INVALID',issues:[{path:'config.competencyIds',message:'Hay competencias que ya no pertenecen al catálogo de esta asignatura.'}]}
    );
    if(objectives.rows.length!==selected.learningObjectiveIds.size) throw Object.assign(
      new Error('Actualiza los objetivos de aprendizaje seleccionados con el catálogo vigente.'),
      {status:422,code:'DRAFT_REFERENCE_INVALID',issues:[{path:'config.phases.items.curriculum.learningObjectiveIds',message:'Hay objetivos ausentes o de otra asignatura.'}]}
    );
    if(concepts.rows.length!==selected.conceptIds.size) throw Object.assign(
      new Error('Actualiza los conceptos seleccionados con el catálogo vigente.'),
      {status:422,code:'DRAFT_REFERENCE_INVALID',issues:[{path:'config.phases.items.curriculum.conceptIds',message:'Hay conceptos ausentes o de otra asignatura.'}]}
    );
    if(curriculumCriteria.rows.length!==selected.curriculumCriterionIds.size) throw Object.assign(
      new Error('Actualiza los criterios de logro seleccionados con el catálogo vigente.'),
      {status:422,code:'DRAFT_REFERENCE_INVALID',issues:[{path:'config.curriculumFocus.curriculumCriterionIds',message:'Hay criterios curriculares ausentes o de otra asignatura.'}]}
    );
    const policy=await PgAssessmentPolicyRepository.latest(client,p.tenantId);
    const tutorRules=Array.isArray(subject.tutor_config?.tutorRules)?subject.tutor_config.tutorRules.map((r:any)=>({kind:r.kind||'Regla',rule:r.rule})):[];
    return {schemaVersion:1,offeringId:resolved.offeringId,scopeResolution:resolved.scopeResolution,institution,subject,sections,policy:policy||null,sources:frozen,tutorRules,
      curriculum:{competencies:competencies.rows,learningObjectives:objectives.rows,concepts:concepts.rows,curriculumCriteria:curriculumCriteria.rows}};
  }
  private content(row:any) {return {title:row.title,subjectId:row.subject_id,config:row.config,publication:row.publication};}
  private async syncDraftSourceBindings(client:pg.PoolClient,p:DraftActor,id:string,content:any){
    const sourceIds=[...new Set<string>(content.config.knowledgeSourceIds||[])].sort();
    await client.query(`DELETE FROM knowledge_source_bindings WHERE tenant_id=$1 AND draft_id=$2 AND binding_type='REFERENCE'`,[p.tenantId,id]);
    if(!sourceIds.length)return;
    const draft=(await client.query('SELECT offering_id FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[p.tenantId,id])).rows[0];
    for(const sourceId of sourceIds){
      const configured=content.config.knowledgeSourceRoles?.[sourceId];
      const purpose=['AUTHORING_GUIDANCE','COURSE_CONTENT','CASE','PRIVATE_REFERENCE'].includes(configured)?configured:'COURSE_CONTENT';
      if(draft?.offering_id){
        await bindKnowledgeSourceToOffering(client,{tenantId:p.tenantId,subjectId:content.subjectId,sourceId,offeringId:draft.offering_id,draftId:id,purpose,actorId:p.userId});
        if(['COURSE_CONTENT','CASE'].includes(purpose))await bindKnowledgeSourceToOffering(client,{tenantId:p.tenantId,subjectId:content.subjectId,sourceId,offeringId:draft.offering_id,purpose,actorId:p.userId});
      }else{
        await client.query(`INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,draft_id,binding_type,use_purpose,created_by,created_at)
          VALUES($1,$2,$3,$4,$5,'REFERENCE',$6,$7,$8) ON CONFLICT DO NOTHING`,[`ksb_draft_${crypto.randomUUID()}`,p.tenantId,content.subjectId,sourceId,id,purpose,p.userId,Date.now()]);
      }
    }
  }
  private command(p:DraftActor,row:any,content=this.content(row)):PublishWorkshopCommand {
    return {tenantId:p.tenantId,teacherId:p.userId,userRole:admin(p)?'admin':p.role,draftId:row.id,expectedRevision:Number(row.version),
      workshopId:row.source_workshop_id||row.id,offeringId:row.offering_id||null,scopeResolution:row.scope_resolution||'UNRESOLVED',
      title:content.title,subjectId:content.subjectId,config:content.config,...content.publication};
  }
  private async prepared(client:pg.PoolClient,p:DraftActor,row:any) {
    const issues=[];
    for(const field of ['targetSectionIds','dueDate','weight','isGraded','evalMode']) if(row.publication?.[field]===undefined) issues.push({path:`publication.${field}`,message:'Campo obligatorio antes de revisar.'});
    if(issues.length) throw Object.assign(new Error('Completa la configuración de publicación.'),{status:422,code:'DRAFT_VALIDATION_FAILED',issues});
    const validated=await new PublishWorkshopUseCase(this.pool).validateForReview(client,this.command(p,row));
    if(validated.config.schemaVersion===2&&!currentPedagogicalWelcome(validated.config,row.title||'')) throw Object.assign(
      new Error('Prepara o actualiza la bienvenida pedagógica con el objetivo y las reglas vigentes antes de enviar a revisión.'),
      {status:422,code:'PEDAGOGICAL_WELCOME_REQUIRED',issues:[{path:'config.pedagogicalWelcome',message:'La bienvenida está ausente o quedó desactualizada.'}]}
    );
    const content={title:row.title,subjectId:row.subject_id,config:validated.config,publication:validated.publication};
    delete content.config.contextSnapshot;
    const scope=await this.resolveScope(client,p,content.subjectId,undefined,row);
    const context=await this.context(client,p,content,row.id,true,scope);
    content.config.contextSnapshot=context;
    return {content,context,contentHash:hash({content,context,sourceWorkshopId:row.source_workshop_id||null,basePublishedVersion:row.base_published_version||null})};
  }
  async create(p:DraftActor,input:any,explicitId?:string) {
    return withTenant(this.pool,p.tenantId,client=>this.createInTransaction(client,p,input,explicitId));
  }
  /** Transaction-owned draft insert for callers such as academic rollover. */
  async createInTransaction(client:pg.PoolClient,p:DraftActor,input:any,explicitId?:string) {
    const policy=await workshopLanguageSettings(client,p.tenantId);
    const prepared=configWithWorkshopLanguage(input,policy.defaultLanguage);
    const requested=prepared.config.language;
    if(!isWorkshopLanguage(requested))throw Object.assign(new Error('Selecciona español, inglés, francés o portugués para el taller.'),{status:422,code:'WORKSHOP_LANGUAGE_UNSUPPORTED'});
    if(!policy.enabled.includes(requested))throw Object.assign(new Error('El idioma seleccionado no está habilitado para nuevos talleres en esta institución.'),{status:422,code:'WORKSHOP_LANGUAGE_NOT_ENABLED'});
    const content=normalizeSubmittedDraft(prepared);
    const scope=await this.resolveScope(client,p,content.subjectId,input.offeringId);
    const context=await this.context(client,p,content,undefined,false,scope),now=Date.now(),id=explicitId||`dr_${crypto.randomUUID()}`;
    await client.query(`INSERT INTO workshop_drafts(id,tenant_id,teacher_id,subject_id,offering_id,scope_resolution,title,config,publication,context_snapshot,creation_mode,version,created_at,updated_at,source_workshop_id,base_published_version)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,$12,$12,NULL,NULL)`,
      [id,p.tenantId,p.userId,content.subjectId,scope.offeringId,scope.scopeResolution,content.title,JSON.stringify(content.config),JSON.stringify(content.publication),JSON.stringify(context),content.config.creationMode,now]);
    await this.syncDraftSourceBindings(client,p,id,content);
    return draftDto(await this.load(client,p,id));
  }
  /** Map a published snapshot and persist a new DRAFT identity in the caller's transaction. */
  async createInheritedInTransaction(client:pg.PoolClient,p:DraftActor,input:{source:WorkshopInheritanceSource;target:WorkshopInheritanceTarget;maps:WorkshopInheritanceMaps;draftId?:string}) {
    if (p.tenantId !== input.source.tenantId || p.tenantId !== input.target.tenantId) {
      throw Object.assign(new Error('La herencia sólo puede realizarse dentro del tenant del actor.'),{status:403,code:'INHERITANCE_TENANT_MISMATCH'});
    }
    const mapped=mapWorkshopToOffering(input.source,input.target,input.maps);
    const draft=await this.createInTransaction(client,p,{title:mapped.title,subjectId:mapped.subjectId,offeringId:mapped.offeringId,
      config:mapped.config,publication:mapped.publication},input.draftId);
    return {draft,inheritanceProvenance:mapped.inheritanceProvenance};
  }
  async get(p:DraftActor,id:string) {return withTenant(this.pool,p.tenantId,async client=>draftDto(await this.load(client,p,id)));}
  async list(p:DraftActor,options:{includeDeleted?:boolean;subjectId?:string;offeringId?:string}={}) {return withTenant(this.pool,p.tenantId,async client=>{
    const mode=(await client.query('SELECT offering_mode FROM academic_tenant_settings WHERE tenant_id=$1',[p.tenantId])).rows[0]?.offering_mode||'LEGACY';
    if(mode==='ACTIVE'&&!options.offeringId)throw conflict('Selecciona una edición académica para consultar los borradores.','ACADEMIC_CONTEXT_REQUIRED');
    if(options.offeringId){
      const selected=(await client.query('SELECT subject_id FROM subject_offerings WHERE tenant_id=$1 AND id=$2',[p.tenantId,options.offeringId])).rows[0];
      if(!selected)throw missing('La edición académica no existe en esta institución.');
      await this.resolveScope(client,p,selected.subject_id,options.offeringId,undefined,true);
      if(options.subjectId&&options.subjectId!==selected.subject_id)throw conflict('La materia no coincide con la edición seleccionada.','ACADEMIC_CONTEXT_MISMATCH');
    }
    const rows=(await client.query(`SELECT d.*,(SELECT count(*)::int FROM authoring_preview_sessions ps
        WHERE ps.tenant_id=d.tenant_id AND ps.draft_id=d.id) AS preview_count
      FROM workshop_drafts d WHERE d.tenant_id=$1 AND ($2 OR d.teacher_id=$3 OR (
        d.source_workshop_id IS NOT NULL AND d.offering_id IS NOT NULL AND EXISTS(
          SELECT 1 FROM class_sections cs JOIN subject_offerings so
            ON so.tenant_id=cs.tenant_id AND so.id=cs.offering_id AND so.subject_id=cs.subject_id AND so.period_id=cs.period_id
          WHERE cs.tenant_id=d.tenant_id AND cs.subject_id=d.subject_id AND cs.offering_id=d.offering_id AND cs.teacher_id=$3
        )
      ))
        AND ($4 OR d.deleted_at IS NULL) AND d.status<>'PUBLISHED' AND ($5::varchar IS NULL OR d.subject_id=$5)
        AND ($6::varchar IS NULL OR d.offering_id=$6)
      ORDER BY d.updated_at DESC,d.id`,[p.tenantId,admin(p),p.userId,options.includeDeleted===true,options.subjectId||null,options.offeringId||null])).rows;
    return rows.map(draftDto);
  });}
  async delete(p:DraftActor,id:string,expectedRevision:number,requestId:string) {return withTenant(this.pool,p.tenantId,async client=>{
    const prior=(await client.query(`SELECT action FROM workshop_draft_lifecycle_events
      WHERE tenant_id=$1 AND draft_id=$2 AND actor_id=$3 AND request_id=$4`,[p.tenantId,id,p.userId,requestId])).rows[0];
    if(prior){if(prior.action!=='DELETE')throw conflict('El identificador de solicitud ya se usó para otra acción.','DRAFT_REQUEST_REPLAY');
      const cancelledOperationIds=await this.operations.cancelPendingForDraft(client,p.tenantId,id);
      return {draft:draftDto(await this.load(client,p,id,false,true)),alreadyDeleted:true,cancelledOperations:cancelledOperationIds.length};}
    const row=await this.load(client,p,id,true,true);
    if(row.deleted_at){const cancelledOperationIds=await this.operations.cancelPendingForDraft(client,p.tenantId,id);
      return {draft:draftDto(row),alreadyDeleted:true,cancelledOperations:cancelledOperationIds.length};}
    requireRevision(row,expectedRevision);
    if(row.status==='PUBLISHED'||row.published_result)throw conflict('Una versión publicada no se puede eliminar como borrador.','PUBLISHED_DRAFT_IMMUTABLE');
    const now=Date.now(),eventId=`dle_${crypto.randomUUID()}`;
    await client.query(`UPDATE workshop_drafts SET deleted_at=$3,deleted_by_id=$4,version=version+1,updated_at=$3
      WHERE tenant_id=$1 AND id=$2`,[p.tenantId,id,now,p.userId]);
    const cancelledOperationIds=await this.operations.cancelPendingForDraft(client,p.tenantId,id,now);
    await client.query(`INSERT INTO workshop_draft_lifecycle_events(id,tenant_id,draft_id,actor_id,request_id,action,previous_status,revision,created_at)
      VALUES($1,$2,$3,$4,$5,'DELETE',$6,$7,$8)`,[eventId,p.tenantId,id,p.userId,requestId,row.status,Number(row.version)+1,now]);
    return {draft:draftDto(await this.load(client,p,id,false,true)),alreadyDeleted:false,cancelledOperations:cancelledOperationIds.length};
  });}
  async restore(p:DraftActor,id:string,expectedRevision:number,requestId:string) {return withTenant(this.pool,p.tenantId,async client=>{
    const prior=(await client.query(`SELECT action FROM workshop_draft_lifecycle_events
      WHERE tenant_id=$1 AND draft_id=$2 AND actor_id=$3 AND request_id=$4`,[p.tenantId,id,p.userId,requestId])).rows[0];
    if(prior){if(prior.action!=='RESTORE')throw conflict('El identificador de solicitud ya se usó para otra acción.','DRAFT_REQUEST_REPLAY');
      return {draft:draftDto(await this.load(client,p,id,false,true)),alreadyRestored:true};}
    const row=await this.load(client,p,id,true,true);
    if(!row.deleted_at)return {draft:draftDto(row),alreadyRestored:true};
    requireRevision(row,expectedRevision);
    const now=Date.now(),eventId=`dle_${crypto.randomUUID()}`;
    await client.query(`UPDATE workshop_drafts SET deleted_at=NULL,deleted_by_id=NULL,status='DRAFT',content_hash=NULL,
      version=version+1,updated_at=$3 WHERE tenant_id=$1 AND id=$2`,[p.tenantId,id,now]);
    await client.query(`INSERT INTO workshop_draft_lifecycle_events(id,tenant_id,draft_id,actor_id,request_id,action,previous_status,revision,created_at)
      VALUES($1,$2,$3,$4,$5,'RESTORE',$6,$7,$8)`,[eventId,p.tenantId,id,p.userId,requestId,row.status,Number(row.version)+1,now]);
    return {draft:draftDto(await this.load(client,p,id)),alreadyRestored:false};
  });}
  private async persistUpdate(client:pg.PoolClient,p:DraftActor,id:string,input:any,content:any,row?:any,generatedItemIdPositions:ItemPosition[] = []) {
      row=row||await this.load(client,p,id,true);
      if(input.expectedRevision!==undefined) requireRevision(row,input.expectedRevision);
      if(row.status==='PUBLISHED') throw conflict('Abre un nuevo borrador desde la versión publicada.','PUBLISHED_DRAFT_IMMUTABLE');
      if(row.source_workshop_id&&row.subject_id!==content.subjectId) throw conflict('La nueva versión conserva la asignatura del taller original.');
      const scope=await this.resolveScope(client,p,content.subjectId,input.offeringId,row);
      // Compare the editable contract on both sides. The stored row also has server-only
      // snapshots (context/policy/approval) that normalizeDraftContent deliberately strips.
      if(scope.offeringId===(row.offering_id||null)&&scope.scopeResolution===row.scope_resolution
        &&sameEditableDraftContent(content,{title:row.title,subjectId:row.subject_id,config:row.config,publication:row.publication||{}}))return draftDto(row);
      if(content.config.pedagogicalWelcome){
        const policySnapshot=await PgAssessmentPolicyRepository.latest(client,p.tenantId);
        const questionHelp=content.config.scoringPolicy==='QUESTION_HELP_V1'||content.config.responsePolicy?.version===2;
        const effectivePolicy=questionHelp&&policySnapshot?resolveAssessmentPolicy(policySnapshot,content.config.assessmentPolicyOverride).policy:null;
        const welcomeConfig={...content.config,assessmentPolicySnapshot:{policy:effectivePolicy}};
        if(!currentPedagogicalWelcome(welcomeConfig,content.title)){
          const artifact=content.config.pedagogicalWelcome;
          const sourceConfig=withoutGeneratedCandidateItemIds(content.config,generatedItemIdPositions);
          if(sourceConfig&&artifact?.sourceHash===pedagogicalWelcomeSourceHash(content.title,sourceConfig,effectivePolicy)){
            // Old stored proposals hashed questions before draft persistence assigned stable IDs.
            // Rebase only the hash: the LLM-produced text and all workshop content remain intact.
            artifact.sourceHash=pedagogicalWelcomeSourceHash(content.title,content.config,effectivePolicy);
          }
          if(!currentPedagogicalWelcome(welcomeConfig,content.title))delete content.config.pedagogicalWelcome;
        }
      }
      // A saved draft may be incomplete, but must not silently reuse an assessment
      // written for a different question or private reference.
      const previousItems=(row.config.phases||[]).flatMap((phase:any)=>phase.items||[]);
      const assessmentContext=(item:any)=>JSON.stringify([item.question,item.scenario,item.expectedSolution,item.expectedEvidence,item.curriculum?.criterionIds]);
      for(const phase of content.config.phases||[]) for(const item of phase.items||[]) {
        const previous=previousItems.find((candidate:any)=>candidate.id===item.id);
        if(previous?.assessmentSpec&&item.assessmentSpec&&assessmentContext(previous)!==assessmentContext(item)
          &&canonicalAuthoringJson(previous.assessmentSpec)===canonicalAuthoringJson(item.assessmentSpec)){
          item.assessmentSpecNeedsReview={spec:structuredClone(previous.assessmentSpec),reason:'Cambió la pregunta, el caso, la respuesta de referencia o el vínculo curricular.'};
          delete item.assessmentSpec;
        }
      }
      const context=await this.context(client,p,content,undefined,false,scope);
      await client.query(`UPDATE workshop_drafts SET title=$3,subject_id=$4,offering_id=$5,scope_resolution=$6,config=$7,publication=$8,context_snapshot=$9,creation_mode=$10,
        version=version+1,status='DRAFT',content_hash=NULL,updated_at=$11 WHERE tenant_id=$1 AND id=$2`,
        [p.tenantId,id,content.title,content.subjectId,scope.offeringId,scope.scopeResolution,JSON.stringify(content.config),JSON.stringify(content.publication),JSON.stringify(context),content.config.creationMode,Date.now()]);
      await this.syncDraftSourceBindings(client,p,id,content);
      return draftDto(await this.load(client,p,id));
  }
  /** Replace the reviewed single-plan draft without retaining obsolete items or sources. */
  async reviseReinforcement(client:pg.PoolClient,p:DraftActor,id:string,input:any) {
    const row=await this.load(client,p,id,true);
    if(row.status!=='DRAFT'||row.teacher_id!==p.userId||row.subject_id!==input.subjectId||
       row.publication?.remediationPlanId!==input.publication.remediationPlanId||
       row.config?.language!==input.config.language)throw conflict('El borrador de refuerzo requiere revisión individual.');
    return this.persistUpdate(client,p,id,input,normalizeDraftContent(input),row);
  }
  async update(p:DraftActor,id:string,input:any) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const current=await this.load(client,p,id,true);
      const config=input?.config&&typeof input.config==='object'&&!Array.isArray(input.config)?input.config:{};
      const requested=config.language??config.lang;
      const currentLanguage=resolveWorkshopLanguage(current.config?.language??current.config?.lang);
      if(requested!==undefined&&requested!==currentLanguage){
        if(!Number.isInteger(input.expectedRevision))throw Object.assign(new Error('Confirma la revisión actual para cambiar el idioma del taller.'),{status:409,code:'WORKSHOP_LANGUAGE_REVISION_REQUIRED'});
        if(!isWorkshopLanguage(requested))throw Object.assign(new Error('Selecciona un idioma de taller admitido.'),{status:422,code:'WORKSHOP_LANGUAGE_UNSUPPORTED'});
        const policy=await workshopLanguageSettings(client,p.tenantId);
        if(!policy.enabled.includes(requested))throw Object.assign(new Error('El idioma seleccionado no está habilitado para nuevos talleres en esta institución.'),{status:422,code:'WORKSHOP_LANGUAGE_NOT_ENABLED'});
      }
      const prepared=configWithWorkshopLanguage({...input,config:{...(current.config||{}),...config}},currentLanguage);
      const content=normalizeSubmittedDraft(prepared);
      return this.persistUpdate(client,p,id,prepared,content,current);
    });
  }
  /** Incorporate only the teacher-selected recovered question; this is not a validation or publication receipt. */
  async incorporateRecoveredQuestion(p:DraftActor,draftId:string,operationId:string,input:{expectedRevision:number;artifactHash:string;requestId:string;reason:string}){
    return withTenant(this.pool,p.tenantId,async client=>{
      const selected=await client.query(`SELECT id,draft_id,teacher_id,base_revision,request_hash,status,stage,progress,request_snapshot,checkpoints
        FROM authoring_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[p.tenantId,operationId]);
      const op=selected.rows[0];
      if(!op||op.draft_id!==draftId||(op.teacher_id!==p.userId&&!admin(p)))throw missing('Operación de recuperación no autorizada para este borrador.');
      const checkpoints=typeof op.checkpoints==='string'?JSON.parse(op.checkpoints):op.checkpoints||{};
      const progress=typeof op.progress==='string'?JSON.parse(op.progress):op.progress||{};
      const snapshot=typeof op.request_snapshot==='string'?JSON.parse(op.request_snapshot):op.request_snapshot||{};
      const current=await this.load(client,p,draftId,true);
      const adoptionBinding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,operationId,tenantId:p.tenantId,draftId,
        baseRevision:Number(op.base_revision),requestHash:op.request_hash};
      const prior=checkpoints.manualArtifactAdoption;
      if(prior?.requestId===input.requestId&&prior?.sourceArtifactHash===input.artifactHash&&hasTrustedReviewUnitCheckpoint(prior,adoptionBinding))
        return {draft:draftDto(current),adoption:prior,alreadyIncorporated:true};
      if(prior?.requestId===input.requestId)
        throw conflict('El identificador idempotente ya se usó con otra pregunta o versión.','AUTHORING_RECOVERY_ADOPTION_REPLAY');
      const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,operationId,tenantId:p.tenantId,draftId,baseRevision:Number(op.base_revision),requestHash:op.request_hash};
      const manualSource=checkpoints.manualReviewArtifact,partialSource=checkpoints.questionRecovery;
      const manualEligible=op.status==='FAILED'&&op.stage==='COHERENCE_REVIEW'&&
        ['AUTHORING_REVIEW_INCONSISTENT','AUTHORING_COHERENCE_REVIEW_INVALID','AUTHORING_STAGE_SCHEMA_INVALID'].includes(progress.errorCode)&&
        hasTrustedReviewUnitCheckpoint(manualSource,binding)&&manualSource.kind==='QUESTION'&&manualSource.errorCode===progress.errorCode&&
        manualSource.artifactHash===authoringBudgetHash(manualSource.artifact);
      const partialEligible=op.status==='FAILED'&&questionRecoveryCodes.has(progress.errorCode)&&hasTrustedReviewUnitCheckpoint(partialSource,binding)&&
        partialSource.errorCode===progress.errorCode&&partialSource.artifactHash===authoringBudgetHash(partialSource.value);
      const sourceKind=manualEligible&&manualSource.artifactHash===input.artifactHash?'MANUAL_REVIEW_ARTIFACT':
        partialEligible&&partialSource.artifactHash===input.artifactHash?'QUESTION_RECOVERY_CHECKPOINT':undefined;
      if(!sourceKind)throw conflict('La pregunta recuperada cambió, no corresponde a un checkpoint íntegro o no puede incorporarse desde esta etapa. Recarga el diagnóstico.',
        'AUTHORING_RECOVERY_ADOPTION_STALE');
      const source=sourceKind==='MANUAL_REVIEW_ARTIFACT'?manualSource:partialSource;
      const sourceHash=sourceKind==='MANUAL_REVIEW_ARTIFACT'?source.artifactHash:source.artifactHash;
      const questionArtifact=sourceKind==='MANUAL_REVIEW_ARTIFACT'?source.artifact:recoveredQuestionFromCheckpoint(source.value);
      const design=checkpoints.designRecovery,phase=sourceKind==='MANUAL_REVIEW_ARTIFACT'?checkpoints.manualPhaseArtifact:undefined;
      if(!hasTrustedReviewUnitCheckpoint(design,binding)||!['VALIDATED','ACCEPTED_BY_TEACHER'].includes(String(design.state))||
        design.sourceHash!==authoringBudgetHash(design.value))
        throw conflict('El diseño global no tiene una evidencia de validación recuperable; no se puede ubicar la pregunta con seguridad.','AUTHORING_RECOVERY_DESIGN_UNAVAILABLE');
      if(sourceKind==='MANUAL_REVIEW_ARTIFACT'&&phase&&(!hasTrustedReviewUnitCheckpoint(phase,binding)||phase.kind!=='PHASE'||
        phase.artifactHash!==authoringBudgetHash(phase.artifact)||phase.artifact?.sourceDraftConfigHash!==authoringBudgetHash(snapshot.draft?.config||{})))
        throw conflict('La estructura de la fase cambió o no tiene una firma íntegra. Recarga antes de incorporar.','AUTHORING_RECOVERY_PHASE_STALE');
      if(sourceKind==='QUESTION_RECOVERY_CHECKPOINT'){
        const target=questionArtifact,activity=design.value?.phasePlan?.[target.phaseIndex]?.activities?.[target.itemIndex];
        if(!activity||activity.activityId!==questionArtifact.item?.activityId||activity.activityId!==source.value.activity?.activityId)
          throw conflict('La pregunta parcial no coincide con la actividad del diseño validado. Recarga el diagnóstico.','AUTHORING_RECOVERY_TARGET_INVALID');
      }
      if(current.status!=='DRAFT')throw conflict('La incorporación manual solo está disponible en un borrador editable.','AUTHORING_RECOVERY_DRAFT_NOT_EDITABLE');
      requireRevision(current,input.expectedRevision);
      const merged=mergeRecoveredQuestionIntoDraft({currentConfig:current.config,baseConfig:snapshot.draft?.config||{},design:design.value,
        phaseArtifact:phase?.artifact,questionArtifact});
      if(!merged.changed)return {draft:draftDto(current),adoption:null,alreadyIncorporated:true};
      const draftInput={title:current.title,subjectId:current.subject_id,config:merged.config,publication:current.publication||{},expectedRevision:input.expectedRevision};
      const content=normalizeDraftContent(draftInput);
      const updated=await this.persistUpdate(client,p,draftId,draftInput,content,current);
      const receipt=sealReviewUnitCheckpoint({...adoptionBinding,kind:'MANUAL_ARTIFACT_ADOPTION',action:'INCORPORATE_QUESTION',
        sourceKind,sourceArtifactHash:sourceHash,reportArtifactHash:sourceKind==='MANUAL_REVIEW_ARTIFACT'?(source.reportArtifactHash||source.artifactHash):source.artifactHash,
        requestId:input.requestId,actorId:p.userId,reason:input.reason.trim(),target:{phaseIndex:merged.phaseIndex,itemIndex:merged.itemIndex,itemId:merged.itemId},
        appliedRevision:updated.revision,appliedAt:Date.now(),changed:true,validity:'NOT_VALIDATED',publication:'NOT_AUTHORIZED'});
      const nextCheckpoints={...checkpoints,manualArtifactAdoption:receipt,manualArtifactAdoptionHistory:[...(checkpoints.manualArtifactAdoptionHistory||[]),receipt]};
      const nextProgress={...progress,manualArtifactAdopted:true,manualArtifactAdoption:{requestId:receipt.requestId,artifactHash:sourceHash,
        sourceKind,appliedRevision:updated.revision,target:receipt.target,validity:receipt.validity},contentValidity:'NOT_ASSESSED',
        reviewValidity:sourceKind==='MANUAL_REVIEW_ARTIFACT'?'INVALID_REPORT':(progress.reviewValidity||'NOT_VALIDATED'),
        teacherDecision:'PENDING',resumeAvailable:false,actionAvailability:{...(progress?.actionAvailability||{}),incorporateRecoveredQuestion:false,publish:false},
        message:'La pregunta se incorporó al borrador por decisión docente. Continúa sin validar; la publicación sigue bloqueada.'};
      await client.query(`UPDATE authoring_operations SET checkpoints=$3::jsonb,progress=$4::jsonb,error_message=$5,updated_at=$6
        WHERE tenant_id=$1 AND id=$2 AND status='FAILED'`,[p.tenantId,operationId,JSON.stringify(nextCheckpoints),JSON.stringify(nextProgress),nextProgress.message,Date.now()]);
      return {draft:updated,adoption:receipt,alreadyIncorporated:false};
    });
  }
  /** Incorporate a signed global design as editable phase shells; this does not validate or publish the draft. */
  async incorporateRecoveredDesign(p:DraftActor,draftId:string,operationId:string,input:{expectedRevision:number;artifactHash:string;requestId:string;reason:string}){
    return withTenant(this.pool,p.tenantId,async client=>{
      const selected=await client.query(`SELECT id,draft_id,teacher_id,base_revision,request_hash,scope,status,progress,request_snapshot,checkpoints
        FROM authoring_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[p.tenantId,operationId]);
      const op=selected.rows[0];
      if(!op||op.draft_id!==draftId||(op.teacher_id!==p.userId&&!admin(p)))throw missing('Operación de recuperación no autorizada para este borrador.');
      const checkpoints=typeof op.checkpoints==='string'?JSON.parse(op.checkpoints):op.checkpoints||{};
      const progress=typeof op.progress==='string'?JSON.parse(op.progress):op.progress||{};
      const snapshot=typeof op.request_snapshot==='string'?JSON.parse(op.request_snapshot):op.request_snapshot||{};
      const current=await this.load(client,p,draftId,true);
      const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,operationId,tenantId:p.tenantId,draftId,
        baseRevision:Number(op.base_revision),requestHash:op.request_hash};
      const prior=checkpoints.designArtifactAdoption;
      if(prior?.requestId===input.requestId&&prior?.sourceArtifactHash===input.artifactHash&&hasTrustedReviewUnitCheckpoint(prior,binding))
        return {draft:draftDto(current),adoption:prior,alreadyIncorporated:true};
      if(prior?.requestId===input.requestId)throw conflict('El identificador idempotente ya se usó con otro diseño o versión.','AUTHORING_RECOVERY_ADOPTION_REPLAY');
      const source=checkpoints.designRecovery;
      if(op.status!=='FAILED'||op.scope!=='FULL'||progress.reconciliationRequired||!hasTrustedReviewUnitCheckpoint(source,binding)
        ||source.state!=='VALIDATED'||source.sourceHash!==input.artifactHash||source.sourceHash!==authoringBudgetHash(source.value))
        throw conflict('El diseño no tiene un checkpoint firmado y validado, una operación elegible o consumo conciliado. Recarga la evidencia.','AUTHORING_RECOVERY_DESIGN_STALE');
      const budgetCheckpoint=checkpoints.executionBudget,budget=budgetCheckpoint?.budget;
      if(!hasTrustedReviewUnitCheckpoint(budgetCheckpoint,binding)||budget?.version!==1||!Array.isArray(budget.entries)
        ||budget.entries.some((entry:any)=>!entry||entry.state!=='SETTLED'))
        throw conflict('Hay consumo de IA sin conciliar o falta su recibo íntegro; consulta el estado antes de incorporar el diseño.','AUTHORING_RECOVERY_RECONCILIATION_REQUIRED');
      if(current.status!=='DRAFT')throw conflict('La incorporación del diseño solo está disponible en un borrador editable.','AUTHORING_RECOVERY_DRAFT_NOT_EDITABLE');
      requireRevision(current,input.expectedRevision);
      const locked=Array.isArray(op.locked_fields)?op.locked_fields:(Array.isArray(snapshot.options?.lockedFields)?snapshot.options.lockedFields:[]);
      const merged=mergeRecoveredDesignIntoDraft({currentConfig:current.config,baseConfig:snapshot.draft?.config||{},design:source.value,lockedFields:locked});
      let updated=draftDto(current);
      if(merged.changed){
        const draftInput={title:current.title,subjectId:current.subject_id,config:merged.config,publication:current.publication||{},expectedRevision:input.expectedRevision};
        updated=await this.persistUpdate(client,p,draftId,draftInput,normalizeDraftContent(draftInput),current);
      }
      const receipt=sealReviewUnitCheckpoint({...binding,kind:'DESIGN_ARTIFACT_ADOPTION',action:'INCORPORATE_DESIGN',
        sourceArtifactHash:source.sourceHash,requestId:input.requestId,actorId:p.userId,reason:input.reason.trim(),
        target:{phaseCount:merged.phaseCount,activityCount:merged.activityCount},appliedRevision:updated.revision,appliedAt:Date.now(),
        changed:merged.changed,validity:'NOT_VALIDATED',publication:'NOT_AUTHORIZED'});
      const nextCheckpoints={...checkpoints,designArtifactAdoption:receipt,
        designArtifactAdoptionHistory:[...(checkpoints.designArtifactAdoptionHistory||[]),receipt]};
      const nextProgress={...progress,designArtifactAdopted:true,designArtifactAdoption:{requestId:receipt.requestId,artifactHash:source.sourceHash,
        appliedRevision:receipt.appliedRevision,phaseCount:receipt.target.phaseCount,activityCount:receipt.target.activityCount,validity:receipt.validity},
        contentValidity:'NOT_ASSESSED',teacherDecision:'PENDING',resumeAvailable:false,
        actionAvailability:{...(progress.actionAvailability||{}),incorporateRecoveredDesign:false,publish:false},
        message:'El diseño recuperado se incorporó como estructura editable; las preguntas siguen pendientes y la publicación está bloqueada.'};
      await client.query(`UPDATE authoring_operations SET checkpoints=$3::jsonb,progress=$4::jsonb,error_message=$5,updated_at=$6
        WHERE tenant_id=$1 AND id=$2 AND status='FAILED'`,[p.tenantId,operationId,JSON.stringify(nextCheckpoints),JSON.stringify(nextProgress),nextProgress.message,Date.now()]);
      return {draft:updated,adoption:receipt,alreadyIncorporated:false};
    });
  }
  /** Adopt an explicit subset backed by signed per-question evidence from a failed phase. */
  async incorporateRecoveredPhaseQuestions(p:DraftActor,draftId:string,operationId:string,input:{expectedRevision:number;artifactHash:string;requestId:string;itemIds:string[];reason:string}){
    return withTenant(this.pool,p.tenantId,async client=>{
      const selected=await client.query(`SELECT id,draft_id,teacher_id,base_revision,request_hash,scope,status,stage,progress,request_snapshot,checkpoints
        FROM authoring_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[p.tenantId,operationId]);
      const op=selected.rows[0];
      if(!op||op.draft_id!==draftId||(op.teacher_id!==p.userId&&!admin(p)))throw missing('Operación de recuperación no autorizada para este borrador.');
      const checkpoints=typeof op.checkpoints==='string'?JSON.parse(op.checkpoints):op.checkpoints||{};
      const progress=typeof op.progress==='string'?JSON.parse(op.progress):op.progress||{};
      const snapshot=typeof op.request_snapshot==='string'?JSON.parse(op.request_snapshot):op.request_snapshot||{};
      const current=await this.load(client,p,draftId,true);
      const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,operationId,tenantId:p.tenantId,draftId,
        baseRevision:Number(op.base_revision),requestHash:op.request_hash};
      const itemIds=[...input.itemIds],reason=input.reason.trim(),inputHash=authoringBudgetHash({artifactHash:input.artifactHash,itemIds:[...itemIds].sort(),reason});
      const savedPhaseReceipts=[...(Array.isArray(checkpoints.manualPhaseAdoptionHistory)?checkpoints.manualPhaseAdoptionHistory:[]),
        ...(checkpoints.manualPhaseAdoption?[checkpoints.manualPhaseAdoption]:[])].filter((receipt:any)=>
          hasTrustedReviewUnitCheckpoint(receipt,binding)&&receipt.kind==='MANUAL_PHASE_ARTIFACT_ADOPTION');
      const replay=savedPhaseReceipts.find((receipt:any)=>receipt.requestId===input.requestId);
      if(replay){
        if(replay.sourceArtifactHash===input.artifactHash&&replay.inputHash===inputHash)
          return {draft:draftDto(current),adoption:replay,alreadyIncorporated:true};
        throw conflict('El identificador idempotente ya se usó con otra selección o versión.','AUTHORING_RECOVERY_ADOPTION_REPLAY');
      }
      const phaseCheckpoint=checkpoints.manualPhaseArtifact,phase=phaseCheckpoint?.artifact,design=checkpoints.designRecovery;
      const allowedErrors=['AUTHORING_REVIEW_INCONSISTENT','AUTHORING_COHERENCE_REVIEW_INVALID','AUTHORING_STAGE_SCHEMA_INVALID'];
      const sourceDraftConfig=typeof snapshot.draft?.config==='string'?JSON.parse(snapshot.draft.config):snapshot.draft?.config||{};
      const phaseIndex=Number(phase?.phaseIndex);
      if(op.status!=='FAILED'||op.stage!=='COHERENCE_REVIEW'||op.scope!=='FULL'||!allowedErrors.includes(String(progress.errorCode))||
        !hasTrustedReviewUnitCheckpoint(phaseCheckpoint,binding)||phaseCheckpoint.kind!=='PHASE'||phaseCheckpoint.errorCode!==progress.errorCode||
        phaseCheckpoint.artifactHash!==input.artifactHash||phaseCheckpoint.artifactHash!==authoringBudgetHash(phase)||
        !hasTrustedReviewUnitCheckpoint(design,binding)||!['VALIDATED','ACCEPTED_BY_TEACHER'].includes(String(design.state))||
        design.sourceHash!==authoringBudgetHash(design.value)||phase?.designHash!==design.sourceHash||
        phase?.sourceDraftConfigHash!==authoringBudgetHash(sourceDraftConfig)||
        !Array.isArray(phase?.itemTargets)||!Array.isArray(phase?.phasePlan?.activities)||
        phase.itemTargets.length!==Number(phase.phasePlan.itemCount)||phase.itemTargets.length!==phase.phasePlan.activities.length||
        !Number.isInteger(phaseIndex)||phaseIndex<0||
        canonicalAuthoringJson(phase.phasePlan)!==canonicalAuthoringJson(design.value?.phasePlan?.[phaseIndex]))
        throw conflict('La fase recuperada no tiene binding íntegro con el diseño, la revisión de origen y la operación. Recarga el historial.',
          'AUTHORING_RECOVERY_PHASE_STALE');
      const phaseTargets=phase.itemTargets;
      if(phase.phase?.items?.length!==phaseTargets.length||phaseTargets.some((target:any,index:number)=>
        (target.phaseIndex!==undefined&&Number(target.phaseIndex)!==phaseIndex)||Number(target.itemIndex)!==index||!String(target.itemId||'').trim()||!String(target.activityId||'').trim()||
        String(phase.phase.items[index]?.id||'')!==String(target.itemId)||
        String(phase.phase.items[index]?.activityId||phase.phase.items[index]?.activityPlan?.activityId||'')!==String(target.activityId)||
        String(phase.phasePlan.activities[index]?.activityId||'')!==String(target.activityId))||
        new Set(phaseTargets.map((target:any)=>String(target.itemId))).size!==phaseTargets.length)
        throw conflict('La fase no conserva posiciones e identidades únicas para sus preguntas.','AUTHORING_RECOVERY_PHASE_TARGET_INVALID');
      if(!itemIds.length||itemIds.length>phaseTargets.length||new Set(itemIds).size!==itemIds.length)
        throw conflict('Selecciona una o más preguntas distintas de la misma fase.','AUTHORING_RECOVERY_PHASE_SELECTION_INVALID');
      const manualReports=[...(Array.isArray(checkpoints.manualReviewArtifactHistory)?checkpoints.manualReviewArtifactHistory:[]),
        ...(checkpoints.manualReviewArtifact?[checkpoints.manualReviewArtifact]:[])];
      const reportCheckpoint=manualReports.find((checkpoint:any)=>checkpoint?.kind==='QUESTION'&&checkpoint.errorCode===progress.errorCode&&
        checkpoint.artifactHash===phase.reportArtifactHash&&checkpoint.artifactHash===authoringBudgetHash(checkpoint.artifact)&&
        Number(checkpoint.artifact?.phaseIndex)===phaseIndex&&hasTrustedReviewUnitCheckpoint(checkpoint,binding));
      if(!reportCheckpoint)
        throw conflict('Falta el recibo firmado de la pregunta cuyo informe dejó la fase pendiente.','AUTHORING_RECOVERY_PHASE_REPORT_REQUIRED');
      const budgetCheckpoint=checkpoints.executionBudget,budget=budgetCheckpoint?.budget;
      if(!hasTrustedReviewUnitCheckpoint(budgetCheckpoint,binding)||budget?.version!==1||!Array.isArray(budget.entries)||
        budget.entries.some((entry:any)=>!entry||entry.state!=='SETTLED'))
        throw conflict('Hay consumo de IA sin conciliar o falta el recibo de consumo íntegro. Consulta el estado antes de incorporar.',
          'AUTHORING_RECOVERY_RECONCILIATION_REQUIRED');
      if(current.status!=='DRAFT')throw conflict('La incorporación manual solo está disponible en un borrador editable.','AUTHORING_RECOVERY_DRAFT_NOT_EDITABLE');
      requireRevision(current,input.expectedRevision);
      const adoptedIds=new Set<string>();
      const phaseReceipts=savedPhaseReceipts.filter((receipt:any)=>receipt.sourceArtifactHash===input.artifactHash&&Number(receipt.target?.phaseIndex)===phaseIndex);
      for(const receipt of phaseReceipts)for(const item of receipt.target?.items||[])adoptedIds.add(String(item.itemId));
      for(const receipt of [...(Array.isArray(checkpoints.manualArtifactAdoptionHistory)?checkpoints.manualArtifactAdoptionHistory:[]),
        ...(checkpoints.manualArtifactAdoption?[checkpoints.manualArtifactAdoption]:[])]){
        if(hasTrustedReviewUnitCheckpoint(receipt,binding)&&Number(receipt.target?.phaseIndex)===phaseIndex&&receipt.target?.itemId)
          adoptedIds.add(String(receipt.target.itemId));
      }
      const reviewStates:any[]=[];
      const recovered=itemIds.map(itemId=>{
        if(adoptedIds.has(itemId))throw conflict(`La pregunta ${itemId} ya se incorporó al borrador. Recarga el estado antes de continuar.`,
          'AUTHORING_RECOVERY_PHASE_ITEM_ALREADY_ADOPTED');
        const target=phaseTargets.find((row:any)=>String(row.itemId)===itemId);
        if(!target)throw conflict('Una pregunta seleccionada no pertenece a esta fase.','AUTHORING_RECOVERY_PHASE_ITEM_UNAVAILABLE');
        const unit=checkpoints[reviewUnitCheckpointKey(itemId)];
        const unitTrusted=hasTrustedReviewUnitCheckpoint(unit,binding)&&unit.reviewContractVersion===AUTHORING_REVIEW_CONTRACT_VERSION&&
          unit.itemId===itemId&&Number(unit.phaseIndex)===phaseIndex&&Number(unit.itemIndex)===Number(target.itemIndex)&&
          String(unit.activityId||'')===String(target.activityId)&&unit.globalDesignHash===phase.globalReviewDesignHash&&
          /^[a-f0-9]{64}$/i.test(String(unit.contentHash||''))&&['PASS','NEEDS_REVIEW'].includes(String(unit.reviewState));
        if(unitTrusted){
          const question=recoveredQuestionFromReviewUnitCheckpoint(unit,{...target,phaseIndex});
          reviewStates.push({itemId,sourceKind:'SIGNED_REVIEW_UNIT',sourceArtifactHash:authoringBudgetHash(unit),
            reviewState:unit.reviewState,reviewContractVersion:unit.reviewContractVersion,contentHash:unit.contentHash,
            assessmentDisposition:unit.reviewState==='PASS'?'SOURCE_REVIEW_PASS_PENDING_TEACHER':'SOURCE_REVIEW_NEEDS_ATTENTION'});
          return question;
        }
        const artifact=reportCheckpoint.artifact,manualItem=artifact?.item;
        if(Number(artifact?.itemIndex)!==Number(target.itemIndex)||String(artifact?.itemId||manualItem?.id||'')!==itemId||
          String(manualItem?.id||'')!==itemId||String(manualItem?.activityPlan?.activityId||'')!==String(target.activityId))
          throw conflict(`La pregunta ${itemId} no tiene recibo individual íntegro ni corresponde al informe conservado.`,
            'AUTHORING_RECOVERY_PHASE_ITEM_UNAVAILABLE');
        reviewStates.push({itemId,sourceKind:'MANUAL_REVIEW_ARTIFACT',sourceArtifactHash:reportCheckpoint.artifactHash,
          reviewState:'NOT_ASSESSED',reviewContractVersion:AUTHORING_REVIEW_CONTRACT_VERSION,contentHash:null,assessmentDisposition:'REVIEW_REQUIRED'});
        return {phaseIndex,itemIndex:Number(target.itemIndex),itemId,item:structuredClone(manualItem)};
      });
      const locked=Array.isArray(op.locked_fields)?op.locked_fields:
        Array.isArray(snapshot.options?.lockedFields)?snapshot.options.lockedFields:[];
      const baseConfig=sourceDraftConfig,adoptionDesign=structuredClone(design.value);
      for(const field of locked)if(!['phases','rubricCriteria','phasePlan'].includes(field))delete adoptionDesign[field];
      if(locked.includes('rubricCriteria')){
        const available=new Set((current.config?.rubricCriteria||[]).map((row:any)=>String(row.id)));
        const missing=recovered.flatMap(question=>[...(question.item?.curriculum?.criterionIds||[]),...(question.item?.assessmentSpec?.requirements||[]).map((row:any)=>row.criterionId)])
          .filter((id:any)=>id&&!available.has(String(id)));
        if(missing.length)throw conflict('La rúbrica está bloqueada y no contiene todos los criterios de las preguntas seleccionadas.',
          'AUTHORING_RECOVERY_LOCKED_RUBRIC_CONFLICT');
        adoptionDesign.rubricPlan=[];
      }
      let mergedConfig=current.config;
      for(const question of recovered){
        const merged=mergeRecoveredQuestionIntoDraft({currentConfig:mergedConfig,baseConfig,design:adoptionDesign,phaseArtifact:phase,questionArtifact:question});
        if(!merged.changed)throw conflict(`La pregunta ${question.itemId} ya está presente en el borrador; no se sobrescribió.`,
          'AUTHORING_RECOVERY_PHASE_ITEM_ALREADY_PRESENT');
        mergedConfig=merged.config;
      }
      const draftInput={title:current.title,subjectId:current.subject_id,config:mergedConfig,publication:current.publication||{},expectedRevision:input.expectedRevision};
      const updated=await this.persistUpdate(client,p,draftId,draftInput,normalizeDraftContent(draftInput),current);
      const receipt=sealReviewUnitCheckpoint({...binding,kind:'MANUAL_PHASE_ARTIFACT_ADOPTION',action:'INCORPORATE_SELECTED_QUESTIONS',
        sourceArtifactHash:phaseCheckpoint.artifactHash,reportArtifactHash:phase.reportArtifactHash,designHash:design.sourceHash,
        inputHash,requestId:input.requestId,actorId:p.userId,reason,target:{phaseIndex,items:reviewStates},
        appliedRevision:updated.revision,appliedAt:Date.now(),changed:true,validity:'NOT_VALIDATED',publication:'NOT_AUTHORIZED'});
      const nextCheckpoints={...checkpoints,manualPhaseAdoption:receipt,
        manualPhaseAdoptionHistory:[...(checkpoints.manualPhaseAdoptionHistory||[]),receipt]};
      const nextProgress={...progress,manualPhaseAdoption:{requestId:receipt.requestId,artifactHash:receipt.sourceArtifactHash,
        phaseIndex,items:reviewStates.map(row=>row.itemId),appliedRevision:updated.revision,validity:receipt.validity,
        publication:receipt.publication},contentValidity:'NOT_ASSESSED',teacherDecision:'PENDING',resumeAvailable:false,
        actionAvailability:{...(progress.actionAvailability||{}),incorporateRecoveredPhaseQuestions:false,publish:false},
        message:'Las preguntas seleccionadas se incorporaron como borrador; continúan pendientes de revisión y la publicación sigue bloqueada.'};
      await client.query(`UPDATE authoring_operations SET checkpoints=$3::jsonb,progress=$4::jsonb,error_message=$5,updated_at=$6
        WHERE tenant_id=$1 AND id=$2 AND status='FAILED'`,[p.tenantId,operationId,JSON.stringify(nextCheckpoints),JSON.stringify(nextProgress),nextProgress.message,Date.now()]);
      return {draft:updated,adoption:receipt,alreadyIncorporated:false};
    });
  }
  async applyAuthoringCandidate(p:DraftActor,draftId:string,operationId:string,expectedRevision:number,acceptDependencyImpact=false,selectedFields?:string[],selectedQuestionIds?:string[],selectedHints?:HintChoice[],teacherEdits?:CandidateTeacherEdits) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const op=(await client.query(`SELECT id,draft_id,teacher_id,base_revision,request_hash,scope,target_phase_index,locked_fields,candidate,status,applied_revision,progress,request_snapshot,checkpoints
        FROM authoring_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[p.tenantId,operationId])).rows[0];
      if(!op||op.draft_id!==draftId||(op.teacher_id!==p.userId&&!admin(p)))throw missing('Operación o candidato no autorizado para este borrador.');
      if(op.status!=='COMPLETED'||!op.candidate)throw Object.assign(new Error('La operación no tiene un candidato completado para aplicar.'),{status:422,code:'CANDIDATE_NOT_READY'});
      const progress=typeof op.progress==='string'?JSON.parse(op.progress):op.progress||{};
      const snapshot=typeof op.request_snapshot==='string'?JSON.parse(op.request_snapshot):op.request_snapshot||{};
      const targetOptions=snapshot.options||{};
      const current=await this.load(client,p,draftId,true);
      const selectable=new Set<string>(['title',...workshopAuthoringPatchFields,
        'prereq','feedback','adapt','interaction','evidences','recheck','achievement']);
      if(selectedFields!==undefined&&(op.scope!=='FULL'||!selectedFields.length||new Set(selectedFields).size!==selectedFields.length
        ||selectedFields.some(field=>!selectable.has(field)||!Object.hasOwn(op.candidate,field))))
        throw Object.assign(new Error('Selecciona campos existentes de una propuesta completa para incorporarlos.'),{status:422,code:'AUTHORING_CANDIDATE_SELECTION_INVALID'});
      const proposedQuestionIds=(op.candidate.phases||[]).flatMap((phase:any)=>(phase.items||[]).map((item:any)=>item.id));
      if(selectedQuestionIds!==undefined&&(op.scope!=='FULL'||!selectedFields?.includes('phases')||!selectedQuestionIds.length
        ||new Set(selectedQuestionIds).size!==selectedQuestionIds.length||selectedQuestionIds.some(id=>!id||!proposedQuestionIds.includes(id))))
        throw Object.assign(new Error('Selecciona preguntas válidas de las fases propuestas.'),{status:422,code:'AUTHORING_CANDIDATE_QUESTION_SELECTION_INVALID'});
      const selected=selectedFields===undefined?null:new Set(selectedFields);
      if(selectedHints!==undefined&&(op.scope!=='HINTS'||selectedFields!==undefined||selectedQuestionIds!==undefined
        ||!selectedHints.length||selectedHints.length>300||selectedHints.some(h=>!h.questionId||!Number.isInteger(h.index)||h.index<0||h.index>2)
        ||new Set(selectedHints.map(h=>JSON.stringify([h.questionId,h.index]))).size!==selectedHints.length))throw invalidHintChoice();
      const hints=selectedHints?.slice().sort((a,b)=>a.questionId<b.questionId?-1:a.questionId>b.questionId?1:a.index-b.index);
      if(teacherEdits&&(op.scope!=='FULL'||!selectedFields))
        throw Object.assign(new Error('Selecciona los campos de la propuesta completa que deseas editar.'),{status:422,code:'AUTHORING_CANDIDATE_EDITS_INVALID'});
      const selectedValues=hints?{hints}:selectedQuestionIds===undefined
        ?selectedFields===undefined?null:[...selectedFields].sort()
        :{fields:[...selectedFields!].sort(),questionIds:[...selectedQuestionIds].sort()};
      const applySelection=teacherEdits?{selection:selectedValues,editsHash:hash(teacherEdits)}:selectedValues;
      if(progress.candidateDisposition?.decision==='DISCARDED')
        throw conflict('La propuesta fue descartada y no se puede aplicar ni reactivar.','AUTHORING_CANDIDATE_DISCARDED');
      if(op.applied_revision!=null){
        if(canonicalAuthoringJson(progress.candidateApplySelection??null)!==canonicalAuthoringJson(applySelection))
          throw conflict('La propuesta ya se aplicó con otra selección. Revisa el recibo antes de generar otra.','AUTHORING_CANDIDATE_SELECTION_CONFLICT');
        // Recover a welcome lost by older versions of the apply path. This is safe only
        // while the draft is still exactly at the revision that operation applied.
        const candidateWelcome=op.candidate.pedagogicalWelcome;
        if(Number(current.version)===Number(op.applied_revision)&&!current.config?.pedagogicalWelcome&&candidateWelcome&&op.scope==='FULL'
          &&(selected===null||selected.has('pedagogicalWelcome'))){
          const positions=positionsWithoutCandidateIds(op.candidate,current.config);
          const sourceConfig=withoutGeneratedCandidateItemIds(current.config,positions);
          const policySnapshot=await PgAssessmentPolicyRepository.latest(client,p.tenantId);
          const questionHelp=current.config.scoringPolicy==='QUESTION_HELP_V1'||current.config.responsePolicy?.version===2;
          const effectivePolicy=questionHelp&&policySnapshot?resolveAssessmentPolicy(policySnapshot,current.config.assessmentPolicyOverride).policy:null;
          if(sourceConfig&&candidateWelcome.sourceHash===pedagogicalWelcomeSourceHash(current.title,sourceConfig,effectivePolicy)){
            const config=JSON.parse(canonicalAuthoringJson(current.config));
            config.pedagogicalWelcome={...candidateWelcome,sourceHash:pedagogicalWelcomeSourceHash(current.title,config,effectivePolicy)};
            const input={title:current.title,subjectId:current.subject_id,config,publication:current.publication||{},expectedRevision:Number(current.version)};
            const content=normalizeDraftContent(input);
            const restored=await this.persistUpdate(client,p,draftId,input,content,current,positions);
            await client.query(`UPDATE authoring_operations SET applied_revision=$3,applied_at=$4 WHERE tenant_id=$1 AND id=$2`,
              [p.tenantId,operationId,restored.revision,Date.now()]);
            return restored;
          }
        }
        return draftDto(current);
      }
      if(progress.dependencyImpact?.requiresAcknowledgement&&acceptDependencyImpact!==true)
        throw Object.assign(new Error('La regeneración afecta preguntas dependientes. Revisa la lista y confirma antes de aplicar.'),
          {status:409,code:'AUTHORING_DEPENDENCY_ACK_REQUIRED',dependencyImpact:progress.dependencyImpact});
      if(Number(op.base_revision)!==expectedRevision||Number(current.version)!==expectedRevision)
        throw conflict('El borrador cambió desde que se generó la propuesta. Recarga la revisión antes de aplicarla.','DRAFT_REVISION_CONFLICT');
      if(selectedQuestionIds){
        const existingQuestionIds=new Set((current.config.phases||[]).flatMap((phase:any)=>(phase.items||[]).map((item:any)=>item.id)));
        if(selectedQuestionIds.some(id=>existingQuestionIds.has(id)))
          throw conflict('Una pregunta seleccionada ya existe en el borrador. Revisa la propuesta y elige solo preguntas nuevas.','AUTHORING_CANDIDATE_QUESTION_ALREADY_PRESENT');
      }
      const lockedFields=Array.isArray(op.locked_fields)?op.locked_fields:(typeof op.locked_fields==='string'?JSON.parse(op.locked_fields):[]);
      const candidate=hints?selectedHintPatch(current.config,op.candidate,hints,lockedFields):
        selected===null?structuredClone(op.candidate):Object.fromEntries(Object.entries(op.candidate).filter(([key])=>selected.has(key)));
      if(selectedQuestionIds){
        const chosen=new Set(selectedQuestionIds);
        const selectedPhases=candidate.phases.map((phase:any)=>({...phase,items:(phase.items||[]).filter((item:any)=>chosen.has(item.id))}))
          .filter((phase:any)=>phase.items.length);
        candidate.phases=selectedPhases;
      }
      if(teacherEdits){
        // Validate against the selected subset BEFORE appending the teacher's existing questions.
        if(candidate.phases)candidate.phases=structuredClone(candidate.phases);
        applyTeacherEdits(candidate,teacherEdits,lockedFields);
      }
      if(selectedQuestionIds)candidate.phases=[...(Array.isArray(current.config.phases)?structuredClone(current.config.phases):[]),...candidate.phases];
      const effectiveLockedFields=selected===null?lockedFields:[...new Set([...lockedFields,...Object.keys(op.candidate).filter(key=>selectable.has(key)&&!selected.has(key))])];
      const existingTitle=String(current.title||'').trim();
      const candidateTitle=typeof candidate.title==='string'?candidate.title.trim():'';
      if(op.scope==='FULL'&&!candidateTitle&&!existingTitle)
        throw Object.assign(new Error('Completa el título del borrador antes de aplicar esta propuesta FULL sin título.'),{status:422,code:'FULL_TITLE_REQUIRED'});
      if(op.scope==='FULL'&&effectiveLockedFields.includes('title')&&!existingTitle)
        throw Object.assign(new Error('El título está bloqueado, pero el borrador todavía no tiene uno.'),{status:422,code:'FULL_TITLE_REQUIRED'});
      let baseConfig=current.config;
      const edit=op.checkpoints?.designEdit;
      if(edit?.continued&&edit.canCompleteRubric&&(selected===null||selected.has('rubricCriteria'))){
        if(!hasTrustedReviewUnitCheckpoint(edit,{operationId:op.id,tenantId:p.tenantId,draftId,baseRevision:expectedRevision,requestHash:op.request_hash})
          ||edit.artifactHash!==authoringBudgetHash(edit.value)||current.config.rubricCriteria?.length
          ||authoringBudgetHash(edit.value.rubricCriteria)!==authoringBudgetHash(op.candidate.rubricCriteria))
          throw conflict('La rúbrica autorizada no coincide con el candidato.','AUTHORING_DESIGN_EDIT_STALE');
        baseConfig={...current.config,rubricCriteria:structuredClone(edit.value.rubricCriteria)};
      }
      // PostgreSQL stores an absent target as null; the scoped merger uses undefined
      // to distinguish all phases from a selective phase replacement (including 0).
      const targetPhaseIndex=op.target_phase_index??undefined;
      const config=mergeWorkshopConfigPatch(baseConfig,candidate,{scope:op.scope,lockedFields:effectiveLockedFields,targetPhaseIndex,
        itemAction:targetOptions.itemAction||'ADD',targetItemId:targetOptions.targetItemId});
      const titleLocked=effectiveLockedFields.includes('title');
      const title=!titleLocked&&op.scope==='FULL'&&typeof candidate.title==='string'&&candidate.title.trim()
        ? candidate.title.trim() : current.title;
      const input={title,subjectId:current.subject_id,config,publication:current.publication||{},expectedRevision};
      const content=normalizeDraftContent(input);
      const incomplete=authoringIntegrityDeltaFindings(current.config,content.config,
        {scope:op.scope,targetPhaseIndex,itemAction:targetOptions.itemAction||'ADD',targetItemId:targetOptions.targetItemId});
      if(incomplete.length)throw Object.assign(new Error('La propuesta tiene preguntas o materiales incompletos. Corrige los elementos señalados antes de aplicarla.'),{status:422,code:'AUTHORING_CONTENT_INCOMPLETE',issues:incomplete});
      const generatedReview=candidate.pedagogicalReview;
      if(generatedReview&&generatedReview.contentHash===pedagogicalContentHash(content.config))
        content.config=sealPedagogicalReview({...content.config,pedagogicalReview:generatedReview},p.tenantId,draftId,`GENERATED_OPERATION:${op.id}`);
      const generatedItemIdPositions=op.scope==='FULL'?positionsWithoutCandidateIds(candidate,content.config):[];
      const updated=await this.persistUpdate(client,p,draftId,input,content,current,generatedItemIdPositions);
      await client.query(`UPDATE authoring_operations SET applied_revision=$3,applied_at=$4,progress=$5::jsonb
        WHERE tenant_id=$1 AND id=$2 AND applied_revision IS NULL`,[p.tenantId,operationId,updated.revision,Date.now(),JSON.stringify({...progress,candidateApplySelection:applySelection})]);
      return updated;
    });
  }
  async discardAuthoringCandidate(p:DraftActor,draftId:string,operationId:string,input:{decision:'DISCARDED';expectedRevision:number;requestId:string;requestHash:string}) {
    return withTenant(this.pool,p.tenantId,async client=>{
      // Keep the same lock order as applyAuthoringCandidate: operation, then draft.
      const op=(await client.query(`SELECT id,draft_id,teacher_id,request_hash,candidate,status,applied_revision,progress
        FROM authoring_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[p.tenantId,operationId])).rows[0];
      if(!op||op.draft_id!==draftId||(op.teacher_id!==p.userId&&!admin(p)))throw missing('Operación o candidato no autorizado para este borrador.');
      const current=await this.load(client,p,draftId,true);
      if(input.decision!=='DISCARDED')throw Object.assign(new Error('La disposición solicitada no es válida.'),{status:422,code:'AUTHORING_DISPOSITION_INVALID'});
      const progress=typeof op.progress==='string'?JSON.parse(op.progress):op.progress||{};
      const existing=progress.candidateDisposition||null;
      if(existing){
        if(existing.requestId===input.requestId){
          const same=existing.decision==='DISCARDED'&&existing.draftId===draftId&&existing.requestHash===input.requestHash
            &&Number(existing.draftRevision)===input.expectedRevision;
          if(!same)throw conflict('El identificador de petición ya se usó con otra decisión o candidato.','AUTHORING_DISPOSITION_IDEMPOTENCY_CONFLICT');
          return {disposition:existing,alreadyDiscarded:true,draftRevision:Number(current.version)};
        }
        if(existing.decision==='DISCARDED')return {disposition:existing,alreadyDiscarded:true,draftRevision:Number(current.version)};
      }
      if(op.applied_revision!=null)throw conflict('Esta propuesta ya fue aplicada al borrador.','AUTHORING_CANDIDATE_ALREADY_APPLIED');
      if(op.status!=='COMPLETED'||!op.candidate)throw Object.assign(new Error('Solo se puede descartar una propuesta completada y aún no aplicada.'),
        {status:409,code:'AUTHORING_CANDIDATE_NOT_DISCARDABLE'});
      if(op.request_hash!==input.requestHash)throw conflict('La propuesta cambió desde que se abrió la revisión.','AUTHORING_CANDIDATE_BINDING_STALE');
      requireRevision(current,input.expectedRevision);
      const decidedAt=Date.now();
      const disposition={version:1,decision:'DISCARDED',operationId,draftId,requestId:input.requestId,requestHash:op.request_hash,
        actorId:p.userId,draftRevision:Number(current.version),decidedAt};
      await client.query(`UPDATE authoring_operations SET progress=$3::jsonb,updated_at=$4
        WHERE tenant_id=$1 AND id=$2 AND status='COMPLETED' AND applied_revision IS NULL`,
        [p.tenantId,operationId,JSON.stringify({...progress,candidateDisposition:disposition}),decidedAt]);
      return {disposition,alreadyDiscarded:false,draftRevision:Number(current.version)};
    });
  }
  async review(p:DraftActor,id:string,expectedRevision:number,method:'AI'|'TEACHER'='AI') {
    let snapshot=await this.get(p,id);
    requireRevision({version:snapshot.revision},expectedRevision);
    // Canonicalize and resolve server-owned policies before asking the pedagogical
    // reviewer to sign the design. Otherwise prepared() can add tutor rules,
    // assessment specs, or a policy snapshot after the receipt hash was issued.
    const preparedSnapshot=await withTenant(this.pool,p.tenantId,async client=>{
      const row=await this.load(client,p,id);requireRevision(row,expectedRevision);
      if(row.status==='PUBLISHED')throw conflict('La versión publicada es inmutable.','PUBLISHED_DRAFT_IMMUTABLE');
      const ready=await this.prepared(client,p,row);
      return {config:ready.content.config,context:ready.context};
    });
    snapshot={...snapshot,config:preparedSnapshot.config};
    if(pedagogicalReviewRequired(snapshot.config)&&!hasTrustedPedagogicalReview(snapshot.config,p.tenantId,id)){
      const matching=await withTenant(this.pool,p.tenantId,async client=>(await client.query(`SELECT id,candidate,applied_revision FROM authoring_operations
        WHERE tenant_id=$1 AND draft_id=$2 AND teacher_id=$3 AND status='COMPLETED' AND applied_revision IS NOT NULL
        ORDER BY applied_at DESC NULLS LAST,created_at DESC LIMIT 12`,[p.tenantId,id,p.userId])).rows.find((op:any)=>
          generatedReviewMatchesSnapshot(snapshot.config,op.candidate?.pedagogicalReview,Number(snapshot.revision),Number(op.applied_revision))));
      if(matching){
        snapshot={...snapshot,config:sealPedagogicalReview(snapshot.config,p.tenantId,id,`RECOVERED_OPERATION:${matching.id}`)};
      }
    }
    const reviewedConfig=method==='TEACHER'?teacherPedagogicalReview(p,id,snapshot.config)
      :await refreshPedagogicalReview(p,snapshot,undefined,preparedSnapshot.context);
    return withTenant(this.pool,p.tenantId,async client=>{
      const row=await this.load(client,p,id,true);requireRevision(row,expectedRevision);
      if(row.status==='PUBLISHED') throw conflict('La versión publicada es inmutable.','PUBLISHED_DRAFT_IMMUTABLE');
      const storedConfig=row.config;
      row.config=reviewedConfig;
      const ready=await this.prepared(client,p,row);
      if(!hasTrustedPedagogicalReview(ready.content.config,p.tenantId,id))throw conflict('La configuración preparada cambió durante la revisión pedagógica. Vuelve a ejecutar «Revisar coherencia con IA» para vincular la revisión al contenido guardado.','DRAFT_PEDAGOGICAL_REVIEW_REQUIRED');
      const diagnostics=diagnoseWorkshopAuthoring(ready.content.config,ready.content.title,'ACCEPTANCE');
      const blocking=diagnostics.findings.filter(issue=>issue.severity==='ERROR');
      if(blocking.length)throw Object.assign(new Error(blocking.map(issue=>issue.message).join(' ')),
        {status:422,code:'AUTHORING_DIAGNOSTICS_BLOCK',issues:blocking.map(({path,message,code})=>({path,message,code}))});
      if(['IN_REVIEW','APPROVED'].includes(row.status)&&row.content_hash===ready.contentHash){
        // Persist a newly sealed server receipt/context snapshot without advancing
        // the content revision or invalidating an already matching approval.
        if(canonicalAuthoringJson(storedConfig)!==canonicalAuthoringJson(ready.content.config)){
          await client.query('UPDATE workshop_drafts SET config=$3,updated_at=$4 WHERE tenant_id=$1 AND id=$2',
            [p.tenantId,id,JSON.stringify(ready.content.config),Date.now()]);
          row.config=ready.content.config;
        }
        return draftDto(row);
      }
      await client.query(`UPDATE workshop_drafts SET config=$3,publication=$4,context_snapshot=$5,content_hash=$6,version=version+1,status='IN_REVIEW',updated_at=$7
        WHERE tenant_id=$1 AND id=$2`,[p.tenantId,id,JSON.stringify(ready.content.config),JSON.stringify(ready.content.publication),JSON.stringify(ready.context),ready.contentHash,Date.now()]);
      return draftDto(await this.load(client,p,id));
    });
  }
  async publicationReadiness(p:DraftActor,id:string) {
    const draft=await this.get(p,id);
    let state='PREPARATION_REQUIRED',nextAction='PREPARE_PUBLICATION';
    if(draft.status==='PUBLISHED'){state='PUBLISHED';nextAction='VIEW_PUBLISHED'}
    else if(authoringIntegrityFindings(draft.config).length){state='PEDAGOGICAL_CHANGES_REQUIRED';nextAction='RESOLVE_REVIEW_BLOCKERS'}
    else if(draft.pedagogicalReviewState!=='CURRENT'&&draft.pedagogicalReviewState!=='NOT_REQUIRED'){
      state='PEDAGOGICAL_REVIEW_REQUIRED';nextAction='REVIEW_PEDAGOGY';
    }else if(draft.config?.pedagogicalReview?.issues?.some((issue:any)=>issue.severity==='BLOCKER')){
      state='PEDAGOGICAL_CHANGES_REQUIRED';nextAction='RESOLVE_REVIEW_BLOCKERS';
    }else if(draft.status==='APPROVED'&&draft.contentHash){state='READY';nextAction='PUBLISH'}
    else if(draft.status==='IN_REVIEW'&&draft.contentHash){state='APPROVAL_REQUIRED';nextAction='APPROVE'}
    return {draftId:id,revision:draft.revision,state,nextAction,pedagogicalReviewState:draft.pedagogicalReviewState,
      contentHash:draft.contentHash,status:draft.status,publishedResult:draft.publishedResult,diagnostics:diagnoseWorkshopAuthoring(draft.config,draft.title,'ACCEPTANCE')};
  }
  /** Deterministic publication preparation; never invokes the LLM runtime. */
  async prepareForPublication(p:DraftActor,id:string,expectedRevision:number) {
    return withTenant(this.pool,p.tenantId,async client=>{
      let row=await this.load(client,p,id,true);requireRevision(row,expectedRevision);
      if(row.status==='PUBLISHED'&&row.published_result)return draftDto(row);
      if(pedagogicalReviewRequired(row.config)&&!hasTrustedPedagogicalReview(row.config,p.tenantId,id)){
        const matching=(await client.query(`SELECT id,candidate,applied_revision FROM authoring_operations
          WHERE tenant_id=$1 AND draft_id=$2 AND teacher_id=$3 AND status='COMPLETED' AND applied_revision IS NOT NULL
          ORDER BY applied_at DESC NULLS LAST,created_at DESC LIMIT 12`,[p.tenantId,id,p.userId])).rows.find((op:any)=>
            generatedReviewMatchesSnapshot(row.config,op.candidate?.pedagogicalReview,Number(row.version),Number(op.applied_revision)));
        if(!matching)throw conflict('La revisión pedagógica falta o cambió. Revísala explícitamente antes de preparar la publicación.','DRAFT_PEDAGOGICAL_REVIEW_REQUIRED');
        row.config=sealPedagogicalReview(row.config,p.tenantId,id,`RECOVERED_OPERATION:${matching.id}`);
      }
      const ready=await this.prepared(client,p,row);
      if(!hasTrustedPedagogicalReview(ready.content.config,p.tenantId,id))throw conflict(
        'La revisión pedagógica no corresponde al contenido actual. Revísala explícitamente antes de preparar la publicación.','DRAFT_PEDAGOGICAL_REVIEW_REQUIRED');
      const pedagogicalBlockers=(ready.content.config.pedagogicalReview?.issues||[]).filter((issue:any)=>issue.severity==='BLOCKER');
      if(pedagogicalBlockers.length)throw Object.assign(new Error('La revisión pedagógica aún contiene bloqueos. Resuelve los puntos señalados antes de preparar la publicación.'),
        {status:422,code:'DRAFT_PEDAGOGICAL_REVIEW_BLOCKED',issues:pedagogicalBlockers.map(({path,message,code}:any)=>({path,message,code}))});
      const diagnostics=diagnoseWorkshopAuthoring(ready.content.config,ready.content.title,'ACCEPTANCE');
      const blocking=diagnostics.findings.filter(issue=>issue.severity==='ERROR');
      if(blocking.length)throw Object.assign(new Error(blocking.map(issue=>issue.message).join(' ')),
        {status:422,code:'AUTHORING_DIAGNOSTICS_BLOCK',issues:blocking.map(({path,message,code})=>({path,message,code}))});
      const storedConfig=row.config;
      if(['IN_REVIEW','APPROVED'].includes(row.status)&&row.content_hash===ready.contentHash){
        if(canonicalAuthoringJson(storedConfig)!==canonicalAuthoringJson(ready.content.config)||
          canonicalAuthoringJson(row.publication||{})!==canonicalAuthoringJson(ready.content.publication||{})||
          canonicalAuthoringJson(row.context_snapshot||{})!==canonicalAuthoringJson(ready.context)){
          await client.query('UPDATE workshop_drafts SET config=$3,publication=$4,context_snapshot=$5,updated_at=$6 WHERE tenant_id=$1 AND id=$2',
            [p.tenantId,id,JSON.stringify(ready.content.config),JSON.stringify(ready.content.publication),JSON.stringify(ready.context),Date.now()]);
          row.config=ready.content.config;row.publication=ready.content.publication;row.context_snapshot=ready.context;
        }
        return draftDto(row);
      }
      await client.query(`UPDATE workshop_drafts SET config=$3,publication=$4,context_snapshot=$5,content_hash=$6,
        version=version+1,status='IN_REVIEW',updated_at=$7 WHERE tenant_id=$1 AND id=$2`,
        [p.tenantId,id,JSON.stringify(ready.content.config),JSON.stringify(ready.content.publication),JSON.stringify(ready.context),ready.contentHash,Date.now()]);
      return draftDto(await this.load(client,p,id));
    });
  }
  async approve(p:DraftActor,id:string,expectedRevision:number,contentHash:string) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const row=await this.load(client,p,id,true);requireRevision(row,expectedRevision);
      if(!['IN_REVIEW','APPROVED'].includes(row.status)) throw conflict('Revisa el contenido completo antes de aprobar.','DRAFT_REVIEW_REQUIRED');
      const ready=await this.prepared(client,p,row);
      if(!hasTrustedPedagogicalReview(ready.content.config,p.tenantId,id))throw conflict('La revisión pedagógica falta o quedó desactualizada. Ejecuta «Revisar coherencia con IA» antes de aprobar.','DRAFT_PEDAGOGICAL_REVIEW_REQUIRED');
      const diagnostics=diagnoseWorkshopAuthoring(ready.content.config,ready.content.title,'ACCEPTANCE');
      const blocking=diagnostics.findings.filter(issue=>issue.severity==='ERROR');
      if(blocking.length)throw Object.assign(new Error(blocking.map(issue=>issue.message).join(' ')),
        {status:422,code:'AUTHORING_DIAGNOSTICS_BLOCK',issues:blocking.map(({path,message,code})=>({path,message,code}))});
      if(contentHash!==row.content_hash||ready.contentHash!==row.content_hash) throw conflict('El contenido o contexto cambió; vuelve a revisarlo.','DRAFT_REVIEW_CHANGED');
      if(row.status==='APPROVED') return draftDto(row);
      await client.query('INSERT INTO workshop_approvals(tenant_id,draft_id,draft_revision,content_hash,approved_by_id,approved_at) VALUES($1,$2,$3,$4,$5,$6)',
        [p.tenantId,id,row.version,row.content_hash,p.userId,Date.now()]);
      await client.query("UPDATE workshop_drafts SET status='APPROVED',updated_at=$3 WHERE tenant_id=$1 AND id=$2",[p.tenantId,id,Date.now()]);
      return draftDto(await this.load(client,p,id));
    });
  }
  async publish(p:DraftActor,id:string,expectedRevision:number):Promise<any> {
    return withTenant(this.pool,p.tenantId,async client=>{
      const row=await this.load(client,p,id,true);requireRevision(row,expectedRevision);
      if(row.status==='PUBLISHED'&&row.published_result) return row.published_result;
      if(row.status!=='APPROVED'||!row.approved_by_id) throw conflict('Aprueba exactamente la revisión guardada antes de publicar.','DRAFT_APPROVAL_REQUIRED');
      await new AcademicOfferingAccessService(this.pool).assertPublicationAllowedInTransaction(client,
        {tenantId:p.tenantId,userId:p.userId,role:(admin(p)?'admin':p.role) as SecurityPrincipal['role']} as SecurityPrincipal,
        {offeringId:row.offering_id||undefined,subjectId:row.subject_id,sectionIds:row.publication?.targetSectionIds||[]});
      if(row.source_workshop_id) {
        const workshop=(await client.query('SELECT published_version_number FROM workshops WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[p.tenantId,row.source_workshop_id])).rows[0];
        if(!workshop||Number(workshop.published_version_number)!==Number(row.base_published_version)) throw conflict('Otra versión fue publicada; abre un borrador desde la versión vigente.','PUBLISHED_BASE_CHANGED');
      }
      const ready=await this.prepared(client,p,row);
      if(!hasTrustedPedagogicalReview(ready.content.config,p.tenantId,id))throw conflict('La revisión pedagógica falta o quedó desactualizada. Ejecuta «Revisar coherencia con IA» antes de publicar.','DRAFT_PEDAGOGICAL_REVIEW_REQUIRED');
      if(row.content_hash!==ready.contentHash) throw conflict('El contexto aprobado cambió; revisa y aprueba nuevamente.','DRAFT_REVIEW_CHANGED');
      const diagnostics=diagnoseWorkshopAuthoring(ready.content.config,ready.content.title,'ACCEPTANCE');
      const blocking=diagnostics.findings.filter(issue=>issue.severity==='ERROR');
      if(blocking.length)throw Object.assign(new Error(blocking.map(issue=>issue.message).join(' ')),
        {status:422,code:'AUTHORING_DIAGNOSTICS_BLOCK',issues:blocking.map(({path,message,code})=>({path,message,code}))});
      const result=await new PublishWorkshopUseCase(this.pool).publishApproved(client,this.command(p,row,ready.content));
      await client.query(`UPDATE workshops SET offering_id=$3,scope_resolution=$4
        WHERE tenant_id=$1 AND id=$2 AND subject_id=$5`,
        [p.tenantId,result.workshopId,row.offering_id||null,row.scope_resolution||'UNRESOLVED',row.subject_id]);
      const published={...result,approvedDraftHash:row.content_hash,draftId:id,draftRevision:Number(row.version)};
      await client.query("UPDATE workshop_drafts SET status='PUBLISHED',published_result=$3,updated_at=$4 WHERE tenant_id=$1 AND id=$2",[p.tenantId,id,JSON.stringify(published),Date.now()]);
      return published;
    });
  }
  async fromPublished(p:DraftActor,workshopId:string,versionNumber?:number,resumeExisting=false) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const workshop=(await client.query(`SELECT w.* FROM workshops w WHERE w.tenant_id=$1 AND w.id=$2 AND ($3
        OR EXISTS(SELECT 1 FROM workshop_versions v WHERE v.tenant_id=w.tenant_id AND v.workshop_id=w.id AND v.created_by_id=$4)
        OR EXISTS(SELECT 1 FROM workshop_assignments a JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
          WHERE a.tenant_id=w.tenant_id AND a.workshop_id=w.id AND c.teacher_id=$4)) FOR UPDATE OF w`,[p.tenantId,workshopId,admin(p),p.userId])).rows[0];
      if(!workshop) throw missing();
      const scope=await this.resolveScope(client,p,workshop.subject_id,workshop.offering_id||null,workshop);
      const number=versionNumber??Number(workshop.published_version_number);
      if(number!==Number(workshop.published_version_number)) throw conflict('Edita desde la versión publicada vigente.','PUBLISHED_BASE_CHANGED');
      if(resumeExisting) {
        const existing=(await client.query(`SELECT id FROM workshop_drafts WHERE tenant_id=$1 AND source_workshop_id=$2
          AND teacher_id=$3 AND base_published_version=$4 AND offering_id IS NOT DISTINCT FROM $5
          AND deleted_at IS NULL AND status IN ('DRAFT','IN_REVIEW','APPROVED')
          ORDER BY updated_at DESC,id LIMIT 1`,[p.tenantId,workshopId,p.userId,number,scope.offeringId])).rows[0];
        if(existing)return draftDto(await this.load(client,p,existing.id));
      }
      const version=(await client.query('SELECT config FROM workshop_versions WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3',[p.tenantId,workshopId,number])).rows[0];
      if(!version) throw missing();
      const publishedDraft=(await client.query(`SELECT publication FROM workshop_drafts WHERE tenant_id=$1
        AND (id=$2 OR source_workshop_id=$2) AND status='PUBLISHED' ORDER BY updated_at DESC,id LIMIT 1`,[p.tenantId,workshopId])).rows[0];
      const publication={...(publishedDraft?.publication||{})};
      if('notify' in publication)publication.notify=false;
      const content=normalizeDraftContent({title:workshop.title,subjectId:workshop.subject_id,config:version.config,publication});
      const context=await this.context(client,p,content,undefined,false,scope);
      const id=`dr_${crypto.randomUUID()}`,now=Date.now();
      await client.query(`INSERT INTO workshop_drafts(id,tenant_id,teacher_id,subject_id,offering_id,scope_resolution,title,config,publication,context_snapshot,creation_mode,version,created_at,updated_at,source_workshop_id,base_published_version)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,$12,$12,$13,$14)`,[id,p.tenantId,p.userId,content.subjectId,scope.offeringId,scope.scopeResolution,content.title,JSON.stringify(content.config),JSON.stringify(content.publication),JSON.stringify(context),content.config.creationMode,now,workshopId,number]);
      return draftDto(await this.load(client,p,id));
    });
  }
}
