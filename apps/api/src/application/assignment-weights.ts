import type pg from 'pg';
import crypto from 'node:crypto';
import { validateSectionWorkshopWeights } from '@plataforma/domain';
import { SectionGradingSchemeSchema, SectionGradingSchemeUpdateSchema, type SectionGradingScheme } from '@plataforma/contracts';
import { withTenant } from '../db/tenant-context.js';
import { PgAssessmentPolicyRepository } from '../infrastructure/pg/assessment-policy.repo.js';
import type { EvaluationReader } from './evaluation/evaluation-query.js';
import { withReinforcementCuts } from './remediation/cut-links.js';
const invalid=(message:string)=>Object.assign(new Error(message),{status:422,code:'INVALID_ASSIGNMENT_WEIGHTS'});
const revisionConflict=()=>Object.assign(new Error('La configuración cambió en otra sesión. Recarga los datos antes de guardar.'),{status:409,code:'GRADING_SCHEME_REVISION_CONFLICT'});
const cutsKey=(scheme?:SectionGradingScheme|null)=>JSON.stringify(scheme?.cuts.map(c=>[c.id,c.name,c.weightBps,c.workshopShareBps])||[]);
export class AssignmentWeightsService {
  constructor(private readonly pool:pg.Pool){}
  private async section(client:pg.PoolClient,p:EvaluationReader,id:string,lock=false) {
    const row=(await client.query(`SELECT * FROM class_sections WHERE tenant_id=$1 AND id=$2${lock?' FOR UPDATE':''}`,[p.tenantId,id])).rows[0];
    if(!row||(p.role!=='admin'&&!p.isSuperAdmin&&row.teacher_id!==p.userId)) throw Object.assign(new Error('Sección no encontrada.'),{status:404,code:'NOT_FOUND'});
    return row;
  }
  private async assignments(client:pg.PoolClient,tenantId:string,sectionId:string) {
    const rows=(await client.query(`SELECT a.id AS "assignmentId",a.weight,a.is_graded AS "isGraded",w.title
      FROM workshop_assignments a JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
      WHERE a.tenant_id=$1 AND a.section_id=$2 AND a.status='PUBLISHED' ORDER BY a.id`,[tenantId,sectionId])).rows;
    return rows.map(row=>({...row,weight:Number(row.weight)}));
  }
  private async resource(client:pg.PoolClient,p:EvaluationReader,section:any) {
    const stored=section.grading_policy_snapshot||{},gradingScheme=stored.gradingScheme||null;
    const assignments=await this.assignments(client,p.tenantId,section.id);
    return {assignments,gradingScheme,gradingSchemeRevision:Number(stored.gradingSchemeRevision||0),
      policySnapshot:stored.policy||stored.kind==='RUBRIC_LEGACY'?stored:null,
      institutionalPolicySnapshot:await PgAssessmentPolicyRepository.latest(client,p.tenantId),
      configurationStatus:validateSectionWorkshopWeights(assignments,gradingScheme)};
  }
  async get(p:EvaluationReader,sectionId:string) {
    return withTenant(this.pool,p.tenantId,async client=>this.resource(client,p,await this.section(client,p,sectionId)));
  }
  private async persist(client:pg.PoolClient,p:EvaluationReader,section:any,snapshot:any,action:string,metadata:any) {
    await client.query('UPDATE class_sections SET grading_policy_snapshot=$3 WHERE tenant_id=$1 AND id=$2',[p.tenantId,section.id,JSON.stringify(snapshot)]);
    await client.query(`INSERT INTO audit_events(id,tenant_id,actor_id,actor_role,action,entity,entity_id,correlation_id,timestamp,metadata)
      VALUES($1,$2,$3,$4,$5,'class_section',$6,$7,$8,$9)`,
      [`aud_${crypto.randomUUID()}`,p.tenantId,p.userId,p.role,action,section.id,`weights_${crypto.randomUUID()}`,Date.now(),JSON.stringify(metadata)]);
    return this.resource(client,p,{...section,grading_policy_snapshot:snapshot});
  }
  async saveCuts(p:EvaluationReader,sectionId:string,input:{expectedRevision:number;cuts:SectionGradingScheme['cuts']}) {
    const parsed=SectionGradingSchemeUpdateSchema.body.safeParse(input);
    if(!parsed.success)throw invalid(parsed.error.issues.map(issue=>issue.message).join('; '));
    return withTenant(this.pool,p.tenantId,async client=>{
      const section=await this.section(client,p,sectionId,true),stored=section.grading_policy_snapshot||{};
      const revision=Number(stored.gradingSchemeRevision||0);
      if(parsed.data.expectedRevision!==revision)throw revisionConflict();
      const assignments=await this.assignments(client,p.tenantId,sectionId);
      const assignmentCuts=stored.gradingScheme?.assignmentCuts||{};
      const ids=new Set(parsed.data.cuts.map(cut=>cut.id));
      const linked=Object.keys(assignmentCuts).filter(id=>!ids.has(assignmentCuts[id]));
      if(linked.length)throw invalid('Reasigna los talleres antes de eliminar su corte: '+linked.map(id=>assignments.find(a=>a.assignmentId===id)?.title||id).join(', '));
      const gradingScheme=SectionGradingSchemeSchema.parse({schemaVersion:1,cuts:parsed.data.cuts,assignmentCuts});
      const snapshot={...stored,gradingScheme,gradingSchemeRevision:revision+1};
      return this.persist(client,p,section,snapshot,'UPDATE_GRADING_SCHEME',{
        before:stored.gradingScheme||null,after:gradingScheme,previousRevision:revision,revision:revision+1});
    });
  }
  async save(p:EvaluationReader,sectionId:string,input:Array<{assignmentId:string;weight:number;isGraded:boolean}>,gradingScheme?:SectionGradingScheme|null,expectedRevision?:number) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const section=await this.section(client,p,sectionId,true);
      const stored=section.grading_policy_snapshot||{},revision=Number(stored.gradingSchemeRevision||0);
      if((expectedRevision!==undefined||revision>0)&&expectedRevision!==revision)throw revisionConflict();
      const current=await this.assignments(client,p.tenantId,sectionId);
      const ids=new Set(input.map(item=>item.assignmentId));
      if(ids.size!==input.length||input.length!==current.length||current.some(item=>!ids.has(item.assignmentId))) {
        throw Object.assign(new Error('Incluye cada asignación publicada una sola vez.'),{status:422,code:'INVALID_ASSIGNMENT_WEIGHTS'});
      }
      let scheme:SectionGradingScheme|null=gradingScheme===undefined?stored.gradingScheme||null:gradingScheme;
      if(stored.gradingScheme&&gradingScheme!==undefined&&cutsKey(stored.gradingScheme)!==cutsKey(gradingScheme)) {
        throw Object.assign(new Error('Guarda los cambios de cortes con «Guardar cortes» antes de distribuir los talleres.'),{status:409,code:'GRADING_STRUCTURE_CHANGED'});
      }
      if(scheme) {
        const parsed=SectionGradingSchemeSchema.safeParse(scheme);
        if(!parsed.success)throw invalid(parsed.error.issues.map(issue=>issue.message).join('; '));
        if(Object.keys(scheme.assignmentCuts).some(id=>!ids.has(id))) throw Object.assign(new Error('El corte contiene una asignación ajena a la sección.'),{status:422,code:'INVALID_ASSIGNMENT_WEIGHTS'});
        scheme=await withReinforcementCuts(client,p.tenantId,sectionId,scheme);
      }
      const basePolicy=await PgAssessmentPolicyRepository.latest(client,p.tenantId)||{kind:'RUBRIC_LEGACY' as const,decimals:1};
      const policySnapshot={...stored,...basePolicy,gradingScheme:scheme,gradingSchemeRevision:scheme?revision+1:revision};
      const configuration=validateSectionWorkshopWeights(input,scheme);
      if(configuration.status==='INVALID_WEIGHTS'||configuration.unassignedAssignmentIds.length) {
        const affected=scheme?.cuts.filter(c=>configuration.invalidCutIds.includes(c.id)).map(c=>c.name)||[];
        throw invalid((affected.length?'Revisa '+affected.join(', ')+'. ':'')+'Los talleres calificables deben sumar 100 % dentro de cada corte con talleres y este debe tener un componente de talleres mayor de 0 %; los formativos deben pesar cero. Asigna un corte a cada taller calificable.');
      }
      for(const item of input) await client.query('UPDATE workshop_assignments SET weight=$3,is_graded=$4 WHERE tenant_id=$1 AND id=$2',
        [p.tenantId,item.assignmentId,item.weight,item.isGraded]);
      return this.persist(client,p,section,policySnapshot,'UPDATE_ASSIGNMENT_WEIGHTS',{before:current,after:input,policySnapshot});
    });
  }
}
