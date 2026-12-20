import {periodCatalog,readObservations} from './mastery-evidence.js';
import {masteryRows,defaults,type Settings} from './mastery.js';
import type pg from 'pg';
import { meetsReinforcementThreshold } from '../remediation/cohort-stats.js';
import { withTenant } from '../../db/tenant-context.js';
import { AcademicOfferingAccessService } from '../academic/subject-offering-access.service.js';
import type { EvaluationReader } from './evaluation-query.js';
import { EvaluationNotFoundError } from './review-context.js';
import { getTenantThresholds } from '../analytics/tenant-thresholds.js';
import { listCurriculumCatalog } from '../curriculum-catalog.service.js';
import { buildLearningMap } from './learning-map.js';
import type { Reconciliation, Resolution } from '../remediation/reconcile-practice.js';

type Filter = {map?:string;cutId?:string;assignmentId?:string;itemId?:string};
type Link = {id:string;name:string};
export type Links = {competencies:Link[];concepts:Link[];objectives:Link[];criteria:Link[]};
type State = 'understanding'|'autonomy'|'review'|'progress'|'history';
type Gap = {
  sourceItemId:string;diagnosis:string;componentId?:string;gapType?:string;
  competencyIds?:string[];conceptIds?:string[];learningObjectiveIds?:string[];criterionIds?:string[];
};
export interface Item {
  graded?:boolean;
  recipients?:number|null;
  assignmentId:string;itemId:string;title:string;cutId:string|null;version:number;
  language:string;number:number;question:string;hint:string|null;links:Links;
}
export interface Observation {
  validation?:{seq:number;version:number;score:number;plan:string;record:any};
  verifiedAt?:number;
  hasPractice?:boolean;
  reconciliation?:Reconciliation|null;
  assessedAt?:number;points?:number|null;
  studentId:string;assignmentId:string;itemId:string;sessionId:string;sessionStatus:string;
  evaluationId:string|null;status:string;published:boolean;planStatus:string|null;
  pending:boolean;gaps:Gap[];helps:number;answer?:string;level?:number|null;
  hasDraft:boolean;hasTutor:boolean;
}
export type Signal = {state:State;links:Links;partial:boolean};
const array = <T>(value:T[]|null|undefined):T[] => Array.isArray(value)?value:[];
const key = (...values:unknown[]) => JSON.stringify(values);
const openPlans = new Set(['ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL']);
// A component may narrow a multi-objective question. Rubric IDs are not curriculum criteria.
export function classifyObservation(o:Observation,links:Links):Signal[] {
  const single=(state:State):Signal[]=>[{state,links,partial:false}];
  if(['ACTIVE','PAUSED'].includes(o.sessionStatus))return single('progress');
  if(o.planStatus==='SUPERSEDED')return [];
  if(!o.published||o.pending||['REVIEW_REQUIRED','UNRESOLVED'].includes(o.status))return single('review');
  if(!o.planStatus||!o.gaps.length)return o.status==='INCORRECT_EXHAUSTED'&&!o.planStatus?single('review'):[];
  return o.gaps.map(g=>{
    const narrow=(values:Link[],ids?:string[])=>ids?.length?values.filter(v=>ids.includes(v.id)):values;
    const criteria=narrow(links.criteria,g.criterionIds);
    const scoped={
      competencies:narrow(links.competencies,g.competencyIds),concepts:narrow(links.concepts,g.conceptIds),
      objectives:narrow(links.objectives,g.learningObjectiveIds),criteria:criteria.length?criteria:links.criteria
    };
    const attributed=Object.values(scoped).every(values=>values.length===1);
    const state:State=o.planStatus==='COMPLETED'?'history':
      !attributed||!openPlans.has(o.planStatus!)?'review':
      g.diagnosis==='NOT_ACHIEVED'?'understanding':g.diagnosis==='ACHIEVED_ASSISTED'?'autonomy':'review';
    return {state,links:scoped,partial:g.gapType==='PARTIAL'};
  });
}

export const evaluatedObservation=(o:Observation)=>o.published&&!o.pending&&o.planStatus!=='SUPERSEDED'
  &&!['ACTIVE','PAUSED'].includes(o.sessionStatus)&&['CORRECT','INCORRECT_EXHAUSTED','CLOSED_ASSESSED'].includes(o.status);

// Project the linked practice only when the teacher can see its published evidence
// in this selection. The map still counts each original observation at its own date.
function followUp(row:Observation,visible:Map<string,Observation>){
  if(row.verifiedAt&&row.evaluationId)return {reference:{assignmentId:row.assignmentId,evaluationId:row.evaluationId,
    outcome:'INDEPENDENT' as const,classroom:true},helps:0,level:null,diagnosed:false};
  const record=row.reconciliation;
  if(!record||!evaluatedObservation(row))return;
  const result=record.results.find(r=>r.sourceItemId===row.itemId);
  if(!result?.itemIds.length)return;
  const items=result.itemIds.map(id=>visible.get(key(row.studentId,record.sessionId,id)));
  const evidence=items.filter((o):o is Observation=>!!o&&o.assignmentId===record.assignmentId&&
    o.evaluationId===record.evaluationId&&evaluatedObservation(o));
  if(evidence.length!==items.length)return;
  const reference={outcome:result.outcome,assignmentId:record.assignmentId,evaluationId:record.evaluationId};
  return {reference,helps:evidence.reduce((n,o)=>n+o.helps,0),level:evidence[0].level,
    diagnosed:evidence.some(o=>o.gaps.length>0)};
}

export function summarizeGaps(items:Item[],observations:Observation[],policy:Parameters<typeof meetsReinforcementThreshold>[2]={}) {
  const byItem=new Map(items.map(i=>[key(i.assignmentId,i.itemId),i]));
  const visible=new Map(observations.map(o=>[key(o.studentId,o.sessionId,o.itemId),o]));
  // A later demonstration retires a diagnostic alert, never a different grade.
  // Scope evidence to the same learner, curricular links and visible selection.
  const closed=new Map<string,{at:number;assignment:string}>();
  const focusKey=(student:string,l:Links)=>key(student,l.criteria[0].id,l.competencies[0].id,l.concepts[0].id,l.objectives[0].id);
  for(const row of observations){
    if(!evaluatedObservation(row)||(!row.verifiedAt&&!row.reconciliation))continue;
    const item=byItem.get(key(row.assignmentId,row.itemId));
    if(!item||Object.values(item.links).some(axis=>axis.length!==1))continue;
    const proof=followUp(row,visible);
    if(proof?.reference.outcome!=='INDEPENDENT'||proof.diagnosed)continue;
    const at=Number(row.verifiedAt||row.reconciliation?.at||0);
    const k=focusKey(row.studentId,item.links);
    if(at>(closed.get(k)?.at??0))closed.set(k,{at,assignment:row.assignmentId});
  }
  const evaluated=new Map<string,Set<string>>();
  const sessions=new Set<string>(),published=new Set<string>(),ongoing=new Set<string>();
  const affected=new Set<string>(), covered=new Set<string>();
  type Ref={studentId:string;assignmentId:string;itemId:string;evaluationId:string|null;
    followUp?:{assignmentId:string;evaluationId:string;outcome:Resolution['outcome']};
    level:number|null;helps:number;planStatus:string|null;hasDraft:boolean;hasTutor:boolean;partial:boolean};
  const groups=new Map<string,{state:State;items:Map<string,Item>;links:Links;refs:Map<string,Ref>}>();
  for(const row of observations){
    const item=byItem.get(key(row.assignmentId,row.itemId));
    if(!item)continue;
    sessions.add(row.sessionId);
    if(row.published)published.add(row.sessionId);
    if(evaluatedObservation(row)){
      covered.add(row.studentId);
      for(const criterion of item.links.criteria){
        const set=evaluated.get(criterion.id)??new Set<string>();
        set.add(row.studentId);evaluated.set(criterion.id,set);
      }
    }
    const practice=followUp(row,visible);
    // A new open diagnosis on the practice is already counted at its own source.
    if(practice?.diagnosed)continue;
    const result=practice?.reference.outcome;
    const projected=result?{...row,planStatus:result==='INDEPENDENT'?'COMPLETED':'ACTIVE',
      gaps:row.gaps.map(g=>({...g,gapType:undefined,diagnosis:result==='ASSISTED'?'ACHIEVED_ASSISTED':'NOT_ACHIEVED'}))}:row;
    for(const signal of classifyObservation(projected,item.links)){
      const {links}=signal;
      let state=signal.state;
      if(!signal.partial&&(state==='understanding'||state==='autonomy')){
        const last=closed.get(focusKey(row.studentId,links));
        if(last&&last.assignment!==row.assignmentId&&row.assessedAt&&last.at>Number(row.assessedAt))state='history';
      }
      if(state==='progress'){
        // Keep one entry per open workshop, even if it contains several unfinished items.
        if(ongoing.has(row.sessionId))continue;
        ongoing.add(row.sessionId);
      }
      const confirmed=state==='understanding'||state==='autonomy';
      if(confirmed)affected.add(row.studentId);
      const id=confirmed?key(state,links.criteria[0].id,links.competencies[0].id,links.concepts[0].id,links.objectives[0].id):
        key(state,row.assignmentId,state==='progress'?null:row.itemId);
      const group=groups.get(id)??{state,items:new Map<string,Item>(),links,refs:new Map<string,Ref>()};
      group.items.set(key(item.assignmentId,item.itemId),item);
      group.refs.set(key(row.studentId,row.assignmentId,row.itemId),{
        studentId:row.studentId,assignmentId:row.assignmentId,itemId:row.itemId,evaluationId:row.evaluationId,
        level:(practice?practice.level:row.level)??null,helps:practice?.helps??row.helps,
        ...(practice?{followUp:practice.reference}:{}),
        planStatus:row.planStatus,hasDraft:row.hasDraft,hasTutor:row.hasTutor,partial:signal.partial
      });
      groups.set(id,group);
    }
  }
  const order:State[]=['understanding','autonomy','review','progress','history'];
  const focuses=Array.from(groups,([id,g])=>{
    const refs=[...g.refs.values()];
    const count=new Set(refs.map(x=>x.studentId)).size;
    const denominator=g.links.criteria.length===1?evaluated.get(g.links.criteria[0].id)?.size??0:null;
    const sources=Array.from(g.items.values(),({links,recipients,...source})=>source);
    const common=(g.state==='understanding'||g.state==='autonomy')&&meetsReinforcementThreshold(count,denominator??0,policy);
    return {id,state:g.state,links:g.links,refs,count,denominator,sources,common,repeated:refs.length>count};
  }).sort((a,b)=>order.indexOf(a.state)-order.indexOf(b.state)||b.count-a.count||a.sources[0].title.localeCompare(b.sources[0].title));
  return {focuses,counts:{sessions:sessions.size,published:published.size,ongoing:ongoing.size,
    affected:affected.size,evaluated:covered.size}};
}

export class LearningGapsQuery {
  constructor(private readonly pool:pg.Pool){}
  async read(p:EvaluationReader,sectionId:string,filter:Filter={},compare?:Settings){
    if(p.role!=='docente')throw new EvaluationNotFoundError();
    return withTenant(this.pool,p.tenantId,async client=>{
      const ranges=await new AcademicOfferingAccessService(this.pool)
        .teacherReadRangesInTransaction(client,p.tenantId,p.userId,sectionId);
      if(!ranges.some(r=>r.grantKind==='CURRENT_ASSIGNMENT'&&r.validTo===null&&r.validFrom<=Date.now()))
        throw new EvaluationNotFoundError();
      const scope=[p.tenantId,sectionId];
      const section=(await client.query(`SELECT c.subject_id,c.period_id,c.offering_id,c.scope_resolution,c.grading_policy_snapshot->'gradingScheme' AS scheme,
        (SELECT jsonb_build_object('settings',m.settings,'revision',m.revision,'level',CASE WHEN m.section_id<>'' THEN 3 WHEN m.subject_id<>'' THEN 2 ELSE 1 END)
          FROM mastery_policies m WHERE m.tenant_id=c.tenant_id AND m.period_id=c.period_id AND m.published
            AND m.subject_id IN ('',c.subject_id) AND m.section_id IN ('',c.id)
          ORDER BY (m.section_id<>'') DESC,(m.subject_id<>'') DESC,m.revision DESC LIMIT 1) AS mastery,
        (SELECT cfg.config FROM subject_tutor_reinforcement_policies cfg WHERE cfg.tenant_id=c.tenant_id AND cfg.subject_id=c.subject_id
          AND cfg.offering_scope_key=CASE WHEN c.offering_id IS NULL THEN 'NULL:LEGACY_TEMPLATE' ELSE 'OFFER:'||c.offering_id END) AS policy,
        (SELECT count(DISTINCT student_id)::int FROM enrollments WHERE tenant_id=c.tenant_id AND section_id=c.id AND status='ACTIVE') AS enrolled
        FROM class_sections c WHERE c.tenant_id=$1 AND c.id=$2 AND c.retired_at IS NULL AND c.scope_resolution<>'UNRESOLVED'`,scope)).rows[0];
      if(!section)throw new EvaluationNotFoundError();
      const {minK}=await getTenantThresholds(client,p.tenantId);
      if(section.enrolled<minK)return {sectionId,isSuppressed:true};
      const cuts=array<{id:string;name:string}>(section.scheme?.cuts).map(({id,name})=>({id,name}));
      if(filter.cutId&&!cuts.some(c=>c.id===filter.cutId))throw new EvaluationNotFoundError();
      const params=[...scope,filter.assignmentId?filter.cutId||null:null,filter.assignmentId||null,filter.itemId||null];
      const withMap=filter.map==='1'&&!filter.assignmentId;
      const {items:periodItems,scenario}=await periodCatalog(client,params,withMap);
      const items=filter.cutId?periodItems.filter(i=>i.cutId===filter.cutId):periodItems;
      const detail=filter.assignmentId?items.find(i=>i.assignmentId===filter.assignmentId&&i.itemId===filter.itemId):null;
      if(filter.assignmentId&&!detail)throw new EvaluationNotFoundError();
      const allObservations=await readObservations(client,params,{teacher:p.userId},detail);
      const selectedIds=new Set(items.map(i=>i.assignmentId));
      const cases:Array<NonNullable<Observation['validation']>&{session:string;item:string;student:string;assignment:string;
        at:number;title:string;number:number;criterion:string;name:string;canValidate:boolean;originalStatus:string|null;diagnosis?:string}>=[];
      for(const o of allObservations){
        const v=o.validation;
        if(!v||!o.published||v.score==null)continue;
        const step=v.record?.steps.find((s:any)=>s.item===o.itemId);
        if(!withMap||!selectedIds.has(o.assignmentId)||(!o.gaps.length&&(!v.record?.recommendation||v.record.steps.length)))continue;
        if(!o.gaps.length&&cases.some(x=>x.session===o.sessionId))continue;
        const item=periodItems.find(i=>i.assignmentId===o.assignmentId&&i.itemId===o.itemId);
        if(!item)continue;
        const criterion=item.links.criteria.length===1?item.links.criteria[0]:undefined;
        cases.push({...v,session:o.sessionId,item:o.itemId,student:o.studentId,assignment:o.assignmentId,at:Number(o.assessedAt),
          title:item.title,number:item.number,criterion:criterion?.id||'',name:criterion?.name||'Revisar atribución',
          canValidate:!!criterion&&o.gaps.length===1&&!o.pending&&!o.gaps[0].componentId&&o.gaps[0].gapType!=='PARTIAL'&&
            (o.planStatus==='ACTIVE'||!!step&&o.planStatus==='COMPLETED')&&step?.valid!==false,
          originalStatus:o.planStatus,diagnosis:o.gaps[0]?.diagnosis});
      }
      const observations=filter.cutId?allObservations.filter(r=>selectedIds.has(r.assignmentId)):allObservations;
      if(detail){
        if(!observations.length)throw new EvaluationNotFoundError();
        const evidence=observations.map(({studentId,evaluationId,status,published,helps,level,answer,sessionStatus})=>({
          studentId,evaluationId,status,published,helps,level:published?level:null,answer:published?answer:null,sessionStatus
        }));
        return {sectionId,item:detail,scenario,evidence};
      }
      const profiles=await client.query(`SELECT u.id,u.name,m.competency_id AS "competencyId",co.name AS competency,
        m.status,m.current_level,m.independent_evidence_count,m.assisted_evidence_count,m.last_assessed_at,m.history
        FROM enrollments en JOIN users u ON u.tenant_id=en.tenant_id AND u.id=en.student_id
        LEFT JOIN learning_profiles lp ON lp.tenant_id=en.tenant_id AND lp.section_id=en.section_id AND lp.student_id=en.student_id AND lp.subject_id=$3
        LEFT JOIN competency_mastery_records m ON m.tenant_id=lp.tenant_id AND m.profile_id=lp.id
        LEFT JOIN competencies co ON co.tenant_id=m.tenant_id AND co.subject_id=lp.subject_id AND co.id=m.competency_id
        WHERE en.tenant_id=$1 AND en.section_id=$2 AND en.status='ACTIVE' ORDER BY u.name,u.id,co.name`,[...scope,section.subject_id]);
      type Level={id:string;name:string;level:number|null;independent:number;assisted:number;at:number|null};
      const roster=new Map<string,{id:string;name:string;levels:Level[]}>();
      const byEvaluation=new Map<string,number>();
      const allowed=new Set(observations.filter(r=>r.published).map(r=>key(r.studentId,r.evaluationId)));
      for(const r of profiles.rows){
        if(!roster.has(r.id))roster.set(r.id,{id:r.id,name:r.name,levels:[]});
        if(!r.competency)continue;
        const history=array<any>(r.history).filter(h=>h.status==='CONFIRMED_TEACHER'&&allowed.has(key(r.id,h.evaluationId)))
          .sort((a,b)=>b.confirmedAt-a.confirmedAt);
        for(const h of history){
          const k=key(r.id,h.evaluationId,r.competencyId);
          if(!byEvaluation.has(k)&&h.level!=null)byEvaluation.set(k,Number(h.level));
        }
        const independent=filter.cutId?history.filter(h=>h.independenceMode==='INDEPENDENT').length:Number(r.independent_evidence_count);
        const assisted=filter.cutId?history.filter(h=>h.independenceMode==='ASSISTED').length:Number(r.assisted_evidence_count);
        const level=filter.cutId?history[0]?.level:r.status==='CONFIRMED_TEACHER'?r.current_level:null;
        roster.get(r.id)!.levels.push({id:r.competencyId,name:r.competency,level:independent+assisted>0&&level!=null?Number(level):null,
          independent,assisted,at:Number(filter.cutId?history[0]?.confirmedAt:r.last_assessed_at)||null});
      }
      const singleCompetency=new Map(items.filter(i=>i.links.competencies.length===1)
        .map(i=>[key(i.assignmentId,i.itemId),i.links.competencies[0].id]));
      for(const o of observations){
        const competency=singleCompetency.get(key(o.assignmentId,o.itemId));
        o.level=byEvaluation.get(key(o.studentId,o.evaluationId,competency))??null;
      }
      const students=[...roster.values()];
      const settings={...defaults,...section.mastery?.settings};
      const mastery={revision:section.mastery?.revision||0,level:section.mastery?.level||0,algorithm:1,settings,
        rows:masteryRows(periodItems,allObservations,settings),
        ...(compare?{comparison:masteryRows(periodItems,allObservations.map(o=>({...o,planStatus:null,reconciliation:null})),compare),
          baseline:masteryRows(periodItems,allObservations.map(o=>({...o,verifiedAt:undefined,planStatus:null,reconciliation:null})),settings)}:{})};
      const summary=summarizeGaps(items,observations,section.mastery?
        {cohortMinLearners:settings.group,cohortMinPrevalenceBps:settings.prevalence*100}:section.policy??{});
      let learningMap;
      let interventions:{id:string;focusId:string;concept:string;createdAt:number;total:number;assigned:number}[]=[];
      if(withMap){
        interventions=(await client.query(`SELECT b.id,b.focus_id AS "focusId",b.created_at::float8 AS "createdAt",
          b.proposal->'target'->'links'->'concepts'->0->>'name' AS concept,count(*)::int AS total,
          count(*) FILTER(WHERE d.status='ASSIGNED')::int AS assigned
          FROM map_reinforcements b JOIN map_reinforcement_deliveries d ON d.tenant_id=b.tenant_id AND d.batch_id=b.id
          WHERE b.tenant_id=$1 AND b.section_id=$2 AND b.teacher_id=$3 AND b.approved_at IS NOT NULL
          AND ($4::text='' OR b.cut_id=$4 OR EXISTS(
            SELECT 1 FROM final_evaluations ev JOIN class_sections cs ON cs.tenant_id=ev.tenant_id AND cs.id=b.section_id
            WHERE ev.tenant_id=b.tenant_id AND ev.id IN (SELECT m->>'evaluationId' FROM jsonb_array_elements(b.proposal->'people') m)
            AND cs.grading_policy_snapshot->'gradingScheme'->'assignmentCuts'->>ev.assignment_id=$4))
          GROUP BY b.tenant_id,b.id ORDER BY b.created_at DESC LIMIT 50`,[p.tenantId,sectionId,p.userId,filter.cutId||''])).rows;
        const {competencies,concepts,objectives,curriculumCriteria}=await listCurriculumCatalog(client,{
          tenantId:p.tenantId,subjectId:section.subject_id,
          scope:{offeringId:section.offering_id,scopeResolution:section.scope_resolution}
        });
        learningMap=buildLearningMap(items,observations,students,
          {competencies,concepts,objectives,criteria:curriculumCriteria},classifyObservation,evaluatedObservation);
      }
      return {sectionId,periodId:section.period_id,subjectId:section.subject_id,asOf:Date.now(),isSuppressed:false,
        cuts,students,mastery,...summary,...(learningMap?{learningMap,interventions,recoveries:cases}:{})};
    },{isolationLevel:'REPEATABLE READ'});
  }
}
