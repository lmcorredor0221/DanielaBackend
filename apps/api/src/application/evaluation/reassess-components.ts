import crypto from 'node:crypto';
import type pg from 'pg';
import { ItemAssessmentSpecSchema } from '@plataforma/contracts';
import { AssessmentPolicySchema } from '@plataforma/contracts';
import { scoreQuestionComponents } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';
import { verifyWorkshopAnswer } from '../workshop-answer-verifier.js';
import { enqueueQuestionEvaluation } from '../question-workshop-turn.js';

const levels=[
 {id:'none',achievementBps:0,label:'Sin evidencia suficiente',descriptor:'La respuesta todavía no aporta evidencia que cumpla este requisito.'},
 {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'La respuesta aporta evidencia pertinente, pero aún deja incompleto este requisito.'},
 {id:'full',achievementBps:10000,label:'Logrado',descriptor:'La respuesta satisface este requisito y lo respalda con evidencia pertinente del caso.'}
];
const json=(value:any)=>typeof value==='string'?JSON.parse(value):value;
const canonical=(value:any):any=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const digest=(value:any)=>crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
function evenWeights(count:number):number[]{const base=Math.floor(10000/count),extra=10000-base*count;return Array.from({length:count},(_,i)=>base+(i<extra?1:0));}
function toV4(item:any){
 const old=ItemAssessmentSpecSchema.parse(item.assessmentSpec);if(old.version!==3)throw new Error(`La pregunta ${item.id} no tiene reglas V3 compatibles con esta revisión.`);
 const componentIds=new Map(old.requirements.map(row=>[row.id,`requirement_${row.id}`]));
 const components=old.requirements.map((requirement,index)=>({id:componentIds.get(requirement.id)!,label:requirement.label,criterionId:requirement.criterionId,
   weightBps:evenWeights(old.requirements.length)[index],requirementIds:[requirement.id],levels,defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY' as const}));
 const hints=(values:any[])=>values.map(hint=>({...hint,targetComponentIds:(hint.targetComponentIds||[]).length?hint.targetComponentIds:
   old.requirements.filter(requirement=>requirement.supportHints.some(source=>source.id===hint.id)).map(requirement=>componentIds.get(requirement.id)!)}));
 const requirements=old.requirements.map(requirement=>({...requirement,supportHints:hints(requirement.supportHints)}));
 const spec=ItemAssessmentSpecSchema.parse({...old,version:4,requirements,supportHints:hints(old.supportHints),componentScoring:{version:1,components}});
 return {spec,componentIds:Object.fromEntries(componentIds)};
}
function levelForStatus(status:string|undefined){return status==='MET'?'full':status==='PARTIAL'?'partial':status==='MISSING'||status==='MISCONCEPTION'?'none':undefined;}
function normalizeLegacyVerification(value:any,attemptNumber:number,cycleIndex:number,item:any){
 const verification=json(value)||{},diagnosis=verification.diagnosis||verification.details?.diagnosis||{};
 const requirements=Array.isArray(diagnosis.requirements)?diagnosis.requirements:[];
 const extracted=verification.details?.extraction?.requirements||[];
 const componentLevels:any[]=[],extractionComponents:any[]=[];
 for(const requirement of item.spec.requirements){
  const observed=requirements.find((row:any)=>row.id===requirement.id);const levelId=levelForStatus(observed?.status);
  if(!levelId)continue;
  const componentId=item.componentIds[requirement.id];componentLevels.push({componentId,levelId,achievementBps:levelId==='full'?10000:levelId==='partial'?5000:0});
  const evidence=extracted.find((row:any)=>row.id===requirement.id)?.evidence||[];
  extractionComponents.push({id:componentId,evidence:Array.isArray(evidence)?evidence.map((entry:any)=>({turn:entry.turn,quote:entry.quote,segmentId:entry.segmentId})):[]});
 }
 return {status:verification.status||'PARTIAL',confidence:verification.confidence||0,reasons:verification.reasons||[],
   diagnosis:{...diagnosis,componentLevels},details:{...(verification.details||{}),extraction:{...(verification.details?.extraction||{}),components:extractionComponents}},
   legacyAssessmentProvenance:{attemptNumber,cycleIndex,source:'persisted_v3_requirement_diagnosis'}};
}
function targetHelpRows(helpRows:any[],item:any){
 return helpRows.map(row=>{const context=json(row.pedagogy_context)||{},selection=context.hintSelection||{};
   const fromRequirement=item.componentIds[selection.requirementId];const existing=(selection.targetComponentIds||[]).filter((id:string)=>item.spec.componentScoring.components.some((component:any)=>component.id===id));
   const componentIds=existing.length?existing:fromRequirement?[fromRequirement]:[];
   return {cycleIndex:Number(row.cycle_index),helpLevel:Number(row.help_level),componentIds,sourceRequirementId:selection.requirementId||null};
 });
}

/** Reassesses one completed legacy session, appends a versioned rule/evidence snapshot,
 * preserves response rows and prior result projections, then enqueues the ordinary publisher. */
export class ReassessSessionByComponentsUseCase {
 constructor(private readonly pool:pg.Pool){}
 async execute(input:{tenantId:string;sessionId:string;actorId:string;expectedSessionRevision:number;idempotencyKey:string}){
  if(!input.idempotencyKey?.trim()||input.idempotencyKey.length>128)throw Object.assign(new Error('Se requiere una clave de operación válida.'),{status:400,code:'IDEMPOTENCY_KEY_REQUIRED'});
  const source=await withTenant(this.pool,input.tenantId,async client=>{
   const replay=await client.query(`SELECT * FROM session_component_assessment_revisions WHERE tenant_id=$1 AND idempotency_key=$2`,[input.tenantId,input.idempotencyKey.trim()]);
   if(replay.rowCount){const prior=replay.rows[0];if(prior.session_id!==input.sessionId||prior.created_by_id!==input.actorId)
     throw Object.assign(new Error('La clave de operación ya pertenece a otra revisión.'),{status:409,code:'IDEMPOTENCY_KEY_REUSED'});
    return {replayResult:{success:true,replayed:true,revisionId:prior.id,revisionNumber:Number(prior.revision_number),
      sourceSessionRevision:Number(prior.source_session_revision),appliedSessionRevision:Number(prior.applied_session_revision),
      sourceEvidenceHash:prior.source_evidence_hash,provider:prior.provider,model:prior.model,
      questions:Object.entries(json(prior.provider_results)||{}).map(([itemId,value]:any)=>({itemId,status:value.status,confidence:value.confidence,score:value.componentScoring?.exactScore})),
      evaluationQueued:true}};
   }
   const sessionResult=await client.query(`SELECT s.*,a.eval_mode,a.min_confidence,a.workshop_id,a.section_id,w.subject_id,w.title,c.teacher_id
     FROM learning_sessions s JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
     JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
     JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
     WHERE s.tenant_id=$1 AND s.id=$2 FOR UPDATE OF s`,[input.tenantId,input.sessionId]);
   const session=sessionResult.rows[0];if(!session)throw Object.assign(new Error('No se encontró la sesión.'),{status:404,code:'NOT_FOUND'});
   if(session.teacher_id!==input.actorId)throw Object.assign(new Error('Solo el docente responsable puede recalificar esta sesión.'),{status:403,code:'FORBIDDEN'});
   if(session.status!=='COMPLETED'||Number(session.version)!==input.expectedSessionRevision)throw Object.assign(new Error('La sesión debe estar completada y en la revisión indicada.'),{status:409,code:'SESSION_REVISION_CONFLICT'});
   if(session.scoring_policy!=='QUESTION_HELP_V1')throw new Error('La adopción V4 requiere la política de evaluación por pregunta.');
   const existing=await client.query(`SELECT id,source_evidence_hash FROM session_component_assessment_revisions
     WHERE tenant_id=$1 AND session_id=$2 AND source_session_revision=$3`,[input.tenantId,input.sessionId,input.expectedSessionRevision]);
   if(existing.rowCount)throw Object.assign(new Error('Ya existe una revisión de componentes para esta revisión de sesión.'),{status:409,code:'ASSESSMENT_REVISION_EXISTS'});
   const published=await client.query(`SELECT status FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2`,[input.tenantId,input.sessionId]);
   if(published.rows.some(row=>['APPROVED','MODIFIED','PUBLISHED'].includes(row.status)))throw Object.assign(new Error('La nota ya publicada se conserva; utiliza el flujo formal de revisión de nota.'),{status:409,code:'PUBLISHED_GRADE_REQUIRES_REVIEW'});
   const versionResult=await client.query(`SELECT v.config,w.title,w.subject_id FROM workshop_versions v JOIN workshops w
     ON w.tenant_id=v.tenant_id AND w.id=v.workshop_id WHERE v.tenant_id=$1 AND v.workshop_id=$2 AND v.version_number=$3`,
     [input.tenantId,session.workshop_id,session.workshop_version_number]);
   if(!versionResult.rowCount)throw new Error('No se encontró la versión publicada que fijó la sesión.');
   const config=json(versionResult.rows[0].config);
   const [itemRows,resultRows,responseRows,helpRows]=await Promise.all([
    client.query(`SELECT * FROM workshop_version_items WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3 ORDER BY phase_index,item_index`,[input.tenantId,session.workshop_id,session.workshop_version_number]),
    client.query(`SELECT * FROM workshop_item_results WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id`,[input.tenantId,session.id]),
    client.query(`SELECT * FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id,attempt_number`,[input.tenantId,session.id]),
    client.query(`SELECT * FROM workshop_help_deliveries WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id,cycle_index`,[input.tenantId,session.id])
   ]);
   if(itemRows.rowCount!==9||resultRows.rowCount!==itemRows.rowCount||resultRows.rows.some(row=>!['CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED'].includes(row.status)))
    throw new Error('La revisión requiere cobertura completa de nueve preguntas en estado terminal.');
   const finalEvaluations=await client.query(`SELECT 1 FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2`,[input.tenantId,session.id]);
   if(finalEvaluations.rowCount)throw Object.assign(new Error('Hay una evaluación final previa; no se reemplazará durante la adopción.'),{status:409,code:'EXISTING_EVALUATION_PRESERVED'});
   const originalResults=resultRows.rows.map(row=>({itemId:row.item_id,status:row.status,points:row.points,maxPoints:row.max_points,revision:row.revision,
     cycleIndex:row.cycle_index,highestDeliveredLevel:row.highest_delivered_level,verification:row.verification,evidenceId:row.evidence_id}));
   const sourceHash=digest({items:itemRows.rows.map(row=>({id:row.item_id,config:row.config,maxPoints:row.max_points})),originalResults,
     responses:responseRows.rows.map(row=>({id:row.id,itemId:row.item_id,attempt:Number(row.attempt_number),cycle:Number(row.cycle_index),response:row.response,verification:row.verification})),
     helps:helpRows.rows.map(row=>({id:row.id,itemId:row.item_id,cycle:Number(row.cycle_index),level:Number(row.help_level),context:row.pedagogy_context}))});
   return {source:{session,config,version:versionResult.rows[0],itemRows:itemRows.rows,resultRows:resultRows.rows,responseRows:responseRows.rows,helpRows:helpRows.rows,
    originalResults,sourceHash,policy:AssessmentPolicySchema.parse(json(session.policy_snapshot)?.policy)}};
  });
  if('replayResult' in source)return source.replayResult;
  const sourceData=source.source;
  const session=sourceData.session,config=sourceData.config,version=sourceData.version,itemRows=sourceData.itemRows,resultRows=sourceData.resultRows,
   responseRows=sourceData.responseRows,helpRows=sourceData.helpRows,originalResults=sourceData.originalResults,sourceHash=sourceData.sourceHash,policy=sourceData.policy;
  const id=`scr_${crypto.randomUUID().replaceAll('-','')}`;
  const itemRules=new Map<string,any>();
  for(const row of itemRows){const item=json(row.config);itemRules.set(item.id,{...toV4(item),maxPoints:String(row.max_points),item,phaseIndex:Number(row.phase_index)});}
  const assessments:any[]=[];const responseLedger:any={responses:{},helps:{}};
  const providerResults:any={};const exactScores:any={};
  for(const row of itemRows){
   const item=json(row.config),rules=itemRules.get(item.id);
   const saved=responseRows.filter((entry:any)=>entry.item_id===item.id).sort((a:any,b:any)=>Number(a.attempt_number)-Number(b.attempt_number));
   const latest=saved.at(-1);if(!latest)throw new Error(`La pregunta ${item.id} no tiene respuesta guardada.`);
   const itemHelps=helpRows.filter((entry:any)=>entry.item_id===item.id).sort((a:any,b:any)=>Number(a.cycle_index)-Number(b.cycle_index));
   const targets=targetHelpRows(itemHelps,rules);responseLedger.helps[item.id]=targets;
   const phase=config.phases?.[row.phase_index];
   const assessed=await verifyWorkshopAnswer({pool:this.pool,tenantId:input.tenantId,userId:input.actorId,sessionId:input.sessionId,
    subjectId:session.subject_id,workshopId:session.workshop_id,versionNumber:Number(session.workshop_version_number),
    title:version.title||config.title||'',config,item:{...item,assessmentSpec:rules.spec},
    studentMessage:String(latest.response),previousResponses:saved.slice(0,-1).map((entry:any)=>String(entry.response)),
    previousAssessments:saved.slice(0,-1).map((entry:any)=>({cycleIndex:Number(entry.cycle_index),verification:json(entry.verification)})),
    deliveredHelps:itemHelps.map((entry:any)=>String(entry.content)),hintsUsed:Number(resultRows.find((result:any)=>result.item_id===item.id)?.highest_delivered_level||0),
    attempts:saved.length,helpTargets:targets,phaseContext:phase,usageContext:{workflowId:id,workflowType:'COMPONENT_REASSESSMENT',stage:'LIVE_COMPONENT_REASSESSMENT'}
   });
   const forensic:any=assessed.verification?.forensicAudit||{};
   if(assessed.generatedBy!=='llm'||!forensic.provider||['mock','mock-provider'].includes(forensic.provider))throw new Error(`La evaluación real del proveedor no se completó en ${item.id}.`);
   if(assessed.confidence<Math.max(Number(config.minConfidence??75),Number(policy.minConfidence)))throw Object.assign(new Error(`La evaluación de ${item.id} requiere revisión porque su confianza quedó bajo el mínimo configurado.`),{status:422,code:'COMPONENT_REASSESSMENT_LOW_CONFIDENCE'});
   if(!['CORRECT','PARTIAL','INCORRECT'].includes(assessed.status)||!Array.isArray(assessed.diagnosis?.componentLevels)
     ||assessed.diagnosis.componentLevels.length!==rules.spec.componentScoring.components.length)throw new Error(`La evaluación de ${item.id} no produjo un nivel verificable para cada componente.`);
   const wrapped={status:assessed.status,reasons:assessed.reasons,confidence:assessed.confidence,diagnosis:assessed.diagnosis,details:assessed.verification,
    generatedBy:assessed.generatedBy};
   const normalized=saved.map((entry:any,index:number)=>index===saved.length-1?wrapped:
    normalizeLegacyVerification(entry.verification,Number(entry.attempt_number),Number(entry.cycle_index),rules));
   const responseEvents=saved.map((entry:any,index:number)=>({attemptNumber:Number(entry.attempt_number),cycleIndex:Number(entry.cycle_index),
    verification:normalized[index]}));
   responseLedger.responses[item.id]=responseEvents;
   const score=scoreQuestionComponents({spec:rules.spec,maxPoints:rules.maxPoints,policy,
    responses:responseEvents.map((entry:any)=>({cycleIndex:entry.cycleIndex,verification:entry.verification})),helps:targets,provisional:false});
   if(!score.exactScore)throw new Error(`No se pudo calcular el puntaje exacto de ${item.id}.`);
   exactScores[item.id]=score;
   const provider=forensic.provider,model=forensic.model;
   if(assessments.length&&(assessments[0].provider!==provider||assessments[0].model!==model))throw new Error('El proveedor/modelo cambió durante la recalificación; se cancela para mantener consistencia.');
   assessments.push({itemId:item.id,provider,model,status:assessed.status,confidence:assessed.confidence,reasons:assessed.reasons,
    usage:forensic.usage||{},componentLevels:assessed.diagnosis.componentLevels,score:score.exactScore,
    components:score.components.map((component:any)=>({componentId:component.componentId,label:component.label,weightBps:component.weightBps,
      achievementBps:component.achievementBps,earnedPoints:component.earnedPoints,maxPoints:component.maxPoints,helpFactorBps:component.helpFactorBps}))});
   providerResults[item.id]=wrapped;
  }
  const revisionSpecs=Object.fromEntries([...itemRules].map(([itemId,rules])=>[itemId,rules.spec]));
  const applied=await withTenant(this.pool,input.tenantId,async client=>{
   const locked=(await client.query(`SELECT * FROM learning_sessions WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[input.tenantId,input.sessionId])).rows[0];
   if(!locked||locked.status!=='COMPLETED'||Number(locked.version)!==input.expectedSessionRevision)throw Object.assign(new Error('La sesión cambió mientras se consultaba el proveedor; no se aplicó ningún resultado.'),{status:409,code:'SESSION_REVISION_CONFLICT'});
   const lockedResults=(await client.query(`SELECT * FROM workshop_item_results WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id FOR UPDATE`,[input.tenantId,input.sessionId])).rows;
   const lockedResponses=(await client.query(`SELECT * FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id,attempt_number`,[input.tenantId,input.sessionId])).rows;
   const lockedHelps=(await client.query(`SELECT * FROM workshop_help_deliveries WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id,cycle_index`,[input.tenantId,input.sessionId])).rows;
   const freshHash=digest({items:itemRows.map((row:any)=>({id:row.item_id,config:row.config,maxPoints:row.max_points})),
    originalResults:lockedResults.map(row=>({itemId:row.item_id,status:row.status,points:row.points,maxPoints:row.max_points,revision:row.revision,
     cycleIndex:row.cycle_index,highestDeliveredLevel:row.highest_delivered_level,verification:row.verification,evidenceId:row.evidence_id})),
    responses:lockedResponses.map(row=>({id:row.id,itemId:row.item_id,attempt:Number(row.attempt_number),cycle:Number(row.cycle_index),response:row.response,verification:row.verification})),
    helps:lockedHelps.map(row=>({id:row.id,itemId:row.item_id,cycle:Number(row.cycle_index),level:Number(row.help_level),context:row.pedagogy_context}))});
   if(freshHash!==sourceHash)throw Object.assign(new Error('Cambió la evidencia durante la evaluación; no se aplicó.'),{status:409,code:'SOURCE_EVIDENCE_CHANGED'});
   const final=await client.query(`SELECT status FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2`,[input.tenantId,input.sessionId]);
   if(final.rowCount)throw Object.assign(new Error('La nota existente se conserva; usa el flujo de revisión docente.'),{status:409,code:'EXISTING_EVALUATION_PRESERVED'});
   const nextSessionRevision=Number(locked.version)+1,revisionNumberResult=await client.query(`SELECT COALESCE(MAX(revision_number),0)+1 AS next FROM session_component_assessment_revisions WHERE tenant_id=$1 AND session_id=$2`,[input.tenantId,input.sessionId]);
   const revisionNumber=Number(revisionNumberResult.rows[0].next),revisionId=`scr_${crypto.randomUUID().replaceAll('-','')}`,now=Date.now();
   const rulesSnapshot={version:1,proposal:'EQUAL_REQUIREMENT_WEIGHTS_BY_ITEM',description:'Peso igual para cada requisito publicado dentro del máximo de su pregunta.',
    partialAchievementBps:5000,sourceWorkshopVersion:Number(locked.workshop_version_number),itemSpecs:revisionSpecs,
    institutionalPolicy:policy,evalMode:config.evalMode,minConfidence:Math.max(Number(config.minConfidence??75),Number(policy.minConfidence))};
   const revisionData={revisionId,revisionNumber,sourceSessionRevision:Number(locked.version),appliedSessionRevision:nextSessionRevision,
    sourceWorkshopVersion:Number(locked.workshop_version_number),sourceEvidenceHash:freshHash,rulesSnapshot,providerResults,componentResponseLedger:responseLedger,
    originalItemResults:originalResults,provider:assessments[0].provider,model:assessments[0].model,createdBy:input.actorId,createdAt:now};
   await client.query(`INSERT INTO session_component_assessment_revisions(tenant_id,id,session_id,revision_number,source_session_revision,
     applied_session_revision,idempotency_key,source_workshop_version,source_evidence_hash,rules_snapshot,provider_results,component_response_ledger,original_item_results,
     provider,model,created_by_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [input.tenantId,revisionId,input.sessionId,revisionNumber,Number(locked.version),nextSessionRevision,input.idempotencyKey.trim(),Number(locked.workshop_version_number),freshHash,
     JSON.stringify(rulesSnapshot),JSON.stringify(providerResults),JSON.stringify(responseLedger),JSON.stringify(originalResults),assessments[0].provider,assessments[0].model,input.actorId,now]);
   for(const row of lockedResults){const provider=providerResults[row.item_id],componentScoring=exactScores[row.item_id];
    const verification={status:'COMPONENT_REASSESSED',reasons:['VERSIONED_COMPONENT_REASSESSMENT'],confidence:provider.confidence,
     diagnosis:provider.diagnosis,details:provider.details,generatedBy:'llm',componentScoring,assessmentRevisionId:revisionId};
    await client.query(`UPDATE workshop_item_results SET status='CLOSED_ASSESSED',revision=revision+1,points=$4,verification=$5,updated_at=$6
      WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3`,[input.tenantId,input.sessionId,row.item_id,componentScoring.exactScore,JSON.stringify(verification),now]);
    await client.query(`UPDATE workshop_interventions SET status='SUPERSEDED',resolution=$4,resolved_at=$5
      WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3 AND status='OPEN'`,[input.tenantId,input.sessionId,row.item_id,
      JSON.stringify({reason:'VERSIONED_COMPONENT_REASSESSMENT',revisionId}),now]);
   }
   const updated={...locked,version:nextSessionRevision};
   await client.query(`UPDATE learning_sessions SET version=$3,last_activity_at=$4 WHERE tenant_id=$1 AND id=$2`,[input.tenantId,input.sessionId,nextSessionRevision,now]);
   await enqueueQuestionEvaluation(client,input.tenantId,updated,nextSessionRevision);
   const exactTotal=assessments.reduce((sum,row)=>sum+Number(row.score),0);
   return {success:true,revisionId,revisionNumber,sourceSessionRevision:Number(locked.version),appliedSessionRevision:nextSessionRevision,
    sourceEvidenceHash:freshHash,provider:assessments[0].provider,model:assessments[0].model,questions:assessments.map(row=>({itemId:row.itemId,status:row.status,
     confidence:row.confidence,score:row.score,components:row.components})),expectedSubtotal:exactTotal.toFixed(4),evaluationQueued:true};
  });
  return applied;
 }
}
