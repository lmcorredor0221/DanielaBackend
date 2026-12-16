import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {workshopLanguageInstruction,workshopMessage} from '@plataforma/contracts';
import { AUTHORING_REVIEW_CONTRACT_VERSION,ActivityPlanSchema,ActivityScoringPlanSchema, ItemAssessmentSpecSchema,ResponseDemandSchema,resolvePedagogicalAssessment } from '@plataforma/contracts';
import { activityDemandIssues,compileActivityContextDependencies,pedagogicalContentHash,pedagogicalReviewContent } from '@plataforma/domain';
import { verifyItemAssessment } from '../dist/application/workshop-item-assessment.js';
import { ensurePedagogicalQuality as ensurePedagogicalQualityInternal,applyPedagogicalPatches } from '../dist/application/authoring/pedagogical-quality.service.js';
import { extractExplicitDemandSchedule,normalizeActivityPlanDependencies,normalizeActivityPlanForValidation,normalizeAuthoringStageOutput,validateActivityPlan,validateExplicitDemandSchedule } from '../dist/application/authoring/generation.service.js';
import { refreshPedagogicalReview as refreshPedagogicalReviewInternal } from '../dist/application/authoring/review-quality.service.js';
import { PEDAGOGICAL_DESIGN_RULES,PromptCompiler } from '@plataforma/agents';
import { mergeWorkshopConfigPatch } from '@plataforma/domain';
// Synthetic fixture adapter for the WORKSHOP sourceId contract. Historical JSON files stay immutable.
// Convert citation identity only; never rewrite quotes, verdicts, severity or repair decisions.
function sourceIdForPath(payload,path){
 const root=path.match(/^(phases\[(\d+)\]\.items\[(\d+)\])/);
 const item=root?payload.content?.phases?.[Number(root[2])]?.items?.[Number(root[3])]:undefined;
 const idFor=canonical=>'src_'+crypto.createHash('sha256').update((item?.id||canonical)+':'+canonical).digest('hex').slice(0,20);
 const sources=payload.citationRules?.validSources||[];
 const direct=idFor(path);if(sources.some(s=>s.sourceId===direct))return direct;
 const hint=path.match(/^(.*?)\.hints\[(\d+)\]$/);
 if(hint){const canonical=idFor(hint[1]+'.assessmentSpec.supportHints['+hint[2]+'].text');if(sources.some(s=>s.sourceId===canonical))return canonical;}
 return direct; // Intentionally invalid source remains invalid; never guess from quote text.
}
function sourceIdReport(report,payload){
 if(!Array.isArray(report?.issues))return report;
 const out=structuredClone(report);
 for(const issue of out.issues){
  if(issue.path&&!issue.sourceId){issue.sourceId=sourceIdForPath(payload,issue.path);delete issue.path;}
  for(const ref of issue.evidenceRefs||[])if(ref.source==='WORKSHOP'&&ref.path&&!ref.sourceId){ref.sourceId=sourceIdForPath(payload,ref.path);delete ref.path;}
 }
 return out;
}
const ensurePedagogicalQuality=input=>ensurePedagogicalQualityInternal({...input,run:async(stage,unit,prompt,key)=>{
 const result=await input.run(stage,unit,prompt,key);
 return stage==='COHERENCE_REVIEW'?sourceIdReport(result,JSON.parse(prompt.userPrompt)):result;
}});
const refreshPedagogicalReview=(actor,draft,execute)=>refreshPedagogicalReviewInternal(actor,draft,async request=>{
 const response=await execute(request);
 if(response.status!=='COMPLETED'||!response.output?.reply)return response;
 const report=JSON.parse(response.output.reply),payload=JSON.parse(request.input.prompt);
 return {...response,output:{...response.output,reply:JSON.stringify(report.review?{...report,review:sourceIdReport(report.review,payload)}:sourceIdReport(report,payload))}};
});
const authoringStageReviewFixture=JSON.parse(fs.readFileSync(new URL('./fixtures/authoring-stage-review.json',import.meta.url),'utf8'));
const demand={version:1,product:'Identificar dos síntomas del caso.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED'};
const preparation={assumedKnowledge:['Lectura de un relato breve'],newLearning:'Distinguir síntomas observables',support:'Definición de síntoma en el caso',rationale:'La tarea usa información explícita disponible.',contextActivityIds:[]};
const makeItem=()=>({id:'q1',question:'Identifica dos síntomas del problema.',scenario:'Se registraron retrasos y quejas.',curriculum:{criterionIds:['c1']},activityPlan:{activityId:'act1',responseDemand:{...demand},preparation,criterionIds:['c1'],evidenceUnits:[{id:'ev_1',description:'Dos síntomas identificados'}],prerequisiteActivityIds:[]},assessmentSpec:ItemAssessmentSpecSchema.parse({version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[{id:'r1',criterionId:'c1',evidenceIds:['ev_1'],label:'Los síntomas',description:'Identifica los dos síntomas presentes.',kind:'CONTENT',demandRole:'PRODUCT'}]})});
const input=(item=makeItem())=>({pool:{},tenantId:'t',userId:'s',sessionId:'qa',subjectId:'subject',workshopId:'workshop',versionNumber:1,title:'QA',config:{evalMode:'Automática',knowledgeMode:'AI_ONLY',minConfidence:75,responsePolicy:{version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,evidenceMode:'CUMULATIVE'}},item,studentMessage:'Retrasos y quejas',attempts:1,hintsUsed:0,previousResponses:[]});
const dispatch=(answers,seen=[])=>async request=>{
 const p=JSON.parse(request.input.prompt);seen.push(request);
 const value=answers[Math.min(seen.length-1,answers.length-1)];
 return {status:'COMPLETED',modelMetadata:{provider:'controlled'},output:{reply:JSON.stringify({relevance:'RELEVANT',confidence:99,requirements:[{id:'r1',...value,evidence:value.noEvidence?[]:[{segmentId:p.evidenceSegments[0].id}]}].map(({noEvidence,...r})=>r)})}};
};
for(const [lang,label,success,incomplete,error,clarify] of [
 ['es','Los síntomas','Completaste','Completa solo','Revisa ese elemento','Quiero entenderte'],
 ['en','Symptoms','You completed','Complete only','Review that point','I want to understand'],
 ['fr','Les symptômes','Vous avez répondu','Complétez uniquement','Vérifiez ce point','Je veux bien comprendre'],
 ['pt','Os sintomas','Você concluiu','Complete apenas','Revise esse ponto','Quero entender melhor']
])test('R9 evaluación y revisión de evidencia en '+lang,async()=>{
 const data=input();
 data.config.language=lang;
 data.item.expectedSolution='PRIVATE_REFERENCE';
 data.item.assessmentSpec.requirements[0].label=label;
 for(const [status,confidence,verdict,expected] of [
   ['MET',99,'CORRECT',success],['PARTIAL',98,'PARTIAL',incomplete],
   ['MISCONCEPTION',95,'INCORRECT',error],['MET',40,'NEEDS_CLARIFICATION',clarify]
 ]){
   const seen=[],provider=dispatch([{status,gap:status==='MET'?'NONE':'IDEA'}],seen);
   const out=await verifyItemAssessment(data,{dispatch:async request=>{
     const response=await provider(request);
     response.output.reply=JSON.stringify({...JSON.parse(response.output.reply),confidence});
     return response;
   }});
   assert.equal(seen.length,1);
   assert.equal(seen[0].constraints.language,lang);
   const prompt=seen[0].input.systemPrompt;
   assert.equal(prompt.split(workshopLanguageInstruction(lang)).length,2);
   assert.equal(out.verification.forensicAudit.systemPromptHash,crypto.createHash('sha256').update(prompt).digest('hex'));
   assert.equal(out.status,verdict);
   assert.ok(out.feedback.includes(expected),out.feedback);
   assert.doesNotMatch(out.feedback,/PRIVATE_REFERENCE|\.Vamos/);
   if(verdict!=='CORRECT')assert.ok(!out.feedback.includes(success));
 }
 const rejected=[];
 await assert.rejects(verifyItemAssessment(data,{dispatch:dispatch([{status:'MET',gap:'NONE',noEvidence:true}],rejected)}),
   err=>err.code==='EVALUATION_EVIDENCE_INVALID'&&err.message===workshopMessage(lang,'assessmentRetry'));
 assert.equal(rejected.length,2);
});
test('new NONE wins over defaults while old published policy retains its semantics',()=>{
 const item=makeItem(),cfg={assessmentDefaults:{behavior:{evidencePolicy:'LITERAL_REQUIRED',minimumDistinctEvidence:2}}};
 assert.equal(resolvePedagogicalAssessment(cfg,item,'r1').settings.evidencePolicy,'NONE');
 delete item.activityPlan;
 assert.equal(resolvePedagogicalAssessment(cfg,item,'r1').settings.evidencePolicy,'LITERAL_REQUIRED');
});
test('scoped rules do not turn optional argumentation into required work; unscoped rules stay available for review',()=>{
 const cfg={assessmentDefaults:{rules:[{id:'argument',text:'Justifica cada relación.',appliesTo:['JUSTIFICATION']},{id:'general',text:'Una regla global que debe revisarse.'}]}};
 assert.deepEqual(resolvePedagogicalAssessment(cfg,makeItem(),'r1').rules.map(r=>r.id),['general']);
});
test('a product that explicitly says justification is not required is not a hidden justification demand',()=>{
 const item=makeItem();item.activityPlan.responseDemand.product='Selección de una necesidad prioritaria entre las presentadas, sin justificación.';
 assert.deepEqual(activityDemandIssues(item,false),[],'a negated demand phrase must not be read as a positive requirement');
 item.activityPlan.responseDemand.product='Selecciona la necesidad prioritaria y justifica brevemente la elección.';
 assert.ok(activityDemandIssues(item,false).some(issue=>issue.includes('justificación no está declarada como REQUIRED')),
  'a positive request for a reason remains a structural mismatch');
});
test('an atomic justification is not blocked for lacking a one-component V4 scoring map',async()=>{
 const product='Justificación breve que conecta la prioridad elegida con un dato del caso.';
 const value={phasePlan:[{activities:[{activityId:'act_9',responseDemand:{version:2,product,justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
  evidenceUnits:[{id:'ev_9',description:'Justificación breve que relaciona la prioridad y un dato.'}],scoringComponents:[]}]}]};
 let reviews=0;
 const result=await ensurePedagogicalQuality({mode:'PLAN',value,context:{},validate:()=>[],run:async(stage)=>{
  assert.equal(stage,'DESIGN_REVIEW');reviews++;
  return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',concern:'PEDAGOGICAL_UNCERTAINTY',basis:'INSUFFICIENT_EVIDENCE',deferTo:'TEACHER_REVIEW',path:'phasePlan[0].activities[0].responseDemand.product',quote:product,
    message:'La justificación requiere un componente propio de puntuación.',suggestedAction:'Crea un componente V4 único de rol JUSTIFICATION.'}]};
 }});
 assert.equal(reviews,1);
 assert.equal(result.repaired,false,'la ficha atómica ya conserva producto, demanda y evidencia alineados');
});
test('V4 pedagogical review distinguishes component contribution without banning shared student evidence',async()=>{
 const partialDescriptor='Menciona la condición del dominio, pero todavía no explica cómo el requisito se deriva de la expresión original.';
 const value={objective:'Resolver y justificar una transformación.',rubricCriteria:[{id:'crit_a',name:'Razonamiento',weight:100,desc:'Distingue resultado y explicación.'}],phases:[{name:'Pregunta compuesta',items:[{
  question:'Presenta el resultado y explica por qué se cumple la condición.',scenario:'La condición depende del denominador original.',expectedSolution:'Resultado con una explicación de la condición.',
  activityPlan:{responseDemand:{version:2,product:'Presenta el resultado y explica la condición.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
    scoringComponents:[{id:'result',label:'Resultado',criterionId:'crit_a',demandRole:'PRODUCT',weightBps:6000,evidenceIds:['ev_shared']},
      {id:'reason',label:'Explicación',criterionId:'crit_a',demandRole:'JUSTIFICATION',weightBps:4000,evidenceIds:['ev_shared']}]},
  assessmentSpec:{version:4,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[
    {id:'req_result',criterionId:'crit_a',evidenceIds:['ev_shared'],label:'Resultado',description:'Presenta el resultado solicitado correctamente.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]},
    {id:'req_reason',criterionId:'crit_a',evidenceIds:['ev_shared'],label:'Explicación',description:'Explica la condición a partir de la expresión original.',kind:'CONTENT',demandRole:'JUSTIFICATION',rules:[],behavior:{},supportHints:[]}
   ],rules:[],behavior:{},supportHints:[],componentScoring:{version:1,components:[
    {id:'result',label:'Resultado',criterionId:'crit_a',weightBps:6000,requirementIds:['req_result'],levels:[
      {id:'none',achievementBps:0,label:'No demostrado',descriptor:'No presenta evidencia suficiente del resultado solicitado.'},
      {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'Presenta una parte pertinente del resultado, pero deja un aspecto pendiente.'},
      {id:'full',achievementBps:10000,label:'Logrado',descriptor:'Presenta el resultado solicitado de forma correcta y completa.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'},
    {id:'reason',label:'Explicación',criterionId:'crit_a',weightBps:4000,requirementIds:['req_reason'],levels:[
      {id:'none',achievementBps:0,label:'No demostrado',descriptor:'No explica la condición a partir de la expresión original.'},
      {id:'partial',achievementBps:5000,label:'Parcial',descriptor:partialDescriptor},
      {id:'full',achievementBps:10000,label:'Logrado',descriptor:'Explica por qué la condición se deriva de la expresión original.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'}]}}
 }]}]};
 let prompt;
 const reviewed=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,validate:()=>[],run:async(_stage,_unit,request)=>{
  prompt=JSON.parse(request.userPrompt);
  return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'RUBRIC_COMPONENT_OVERLAP',path:'phases[0].items[0].assessmentSpec.componentScoring.components[1].levels[1].descriptor',quote:partialDescriptor,
   message:'La banda parcial de explicación debe aportar algo más que repetir el resultado ya puntuado.',suggestedAction:'Reserva crédito parcial para una razón observable adicional; acepta la misma frase si demuestra ambos logros.'}]};
 }});
 assert.match(prompt.scoringContract,/Una banda parcial.*repetir el mismo logro/i);
 assert.match(prompt.scoringContract,/Una misma frase o fragmento.*dos logros verdaderamente distintos/i);
 assert.match(prompt.evidenceTraceability,/componentScoring\.requirementIds/);
 assert.equal(reviewed.issues[0].code,'RUBRIC_COMPONENT_OVERLAP');
 assert.equal(reviewed.issues[0].quote,partialDescriptor);
});
test('a short complete identification gets full success and feedback without invented explanation',async()=>{
 const seen=[],out=await verifyItemAssessment(input(),{dispatch:dispatch([{status:'MET',gap:'NONE'}],seen)});
 assert.equal(out.status,'CORRECT');assert.match(out.feedback,/Completaste/);assert.doesNotMatch(out.feedback,/Gracias por explicar|qué dato/i);
 assert.match(seen[0].input.systemPrompt,/NOT_REQUIRED/);assert.equal(out.verification.extraction.requirements[0].evidence[0].quote,'Retrasos y quejas');
});
test('irrelevant uncertainty in the same line does not erase a sufficient product',async()=>{
 for(const studentMessage of ['Retrasos.','Retrasos. No hay información sobre la causa.','Retrasos.\nNo hay información sobre la causa.']){
  const out=await verifyItemAssessment({...input(),studentMessage},{dispatch:dispatch([{status:'MET',gap:'NONE'}])});
  assert.equal(out.status,'CORRECT',studentMessage);
 }
});
test('a partial product asks only for the missing part',async()=>{
 const out=await verifyItemAssessment({...input(),studentMessage:'Retrasos'},{dispatch:dispatch([{status:'PARTIAL',gap:'IDEA'}])});
 assert.equal(out.status,'PARTIAL');assert.match(out.feedback,/no necesitas añadir una justificación/);
});
test('an extra demand is retried as evaluator failure, never silently credited',async()=>{
 const seen=[];const out=await verifyItemAssessment(input(),{dispatch:dispatch([{status:'PARTIAL',gap:'EVIDENCE'},{status:'MET',gap:'NONE'}],seen)});
 assert.equal(out.status,'CORRECT');assert.equal(seen.length,2);
 await assert.rejects(verifyItemAssessment(input(),{dispatch:dispatch([{status:'PARTIAL',gap:'CONNECTION'}])}),e=>e.code==='EVALUATION_DEMAND_MISMATCH');
});
test('NONE never disables the internal evidence audit',async()=>{
 await assert.rejects(verifyItemAssessment(input(),{dispatch:dispatch([{status:'MET',gap:'NONE',noEvidence:true}])}),e=>e.code==='EVALUATION_EVIDENCE_INVALID');
});
test('a required explanation remains partial when the relation is missing',async()=>{
 const item=makeItem();item.activityPlan.responseDemand.justification='REQUIRED';item.assessmentSpec.requirements[0].demandRole='JUSTIFICATION';
 const out=await verifyItemAssessment(input(item),{dispatch:dispatch([{status:'PARTIAL',gap:'CONNECTION'}])});assert.equal(out.status,'PARTIAL');
});
test('V3 shared curricular evidence preserves separate product and justification diagnoses',async()=>{
 const item=makeItem();item.question='Calcula la altura de la torre y justifica la relación usada.';
 item.activityPlan.responseDemand={...demand,product:'Altura de la torre con justificación.',justification:'REQUIRED'};
 item.activityPlan.evidenceUnits=[{id:'ev_1',description:'Altura de 10 m y justificación con tangente.'}];
 item.assessmentSpec=ItemAssessmentSpecSchema.parse({version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',behavior:{evidenceReuse:'ALLOW_REUSE'},requirements:[
  {id:'r1',criterionId:'c1',evidenceIds:['ev_1'],label:'Altura',description:'La altura es 10 m.',kind:'CONTENT',demandRole:'PRODUCT'},
  {id:'r2',criterionId:'c1',evidenceIds:['ev_1'],label:'Relación',description:'Justifica mediante tan(45°)=h/10.',kind:'CONTENT',demandRole:'JUSTIFICATION'}
 ]});
 const out=await verifyItemAssessment({...input(item),studentMessage:'La altura es 10 m.'},{dispatch:async request=>{
  const prompt=JSON.parse(request.input.prompt);
  return {status:'COMPLETED',modelMetadata:{provider:'controlled'},output:{reply:JSON.stringify({relevance:'RELEVANT',confidence:99,requirements:[
   {id:'r1',status:'MET',gap:'NONE',evidence:[{segmentId:prompt.evidenceSegments[0].id}]},
   {id:'r2',status:'MISSING',gap:'IDEA',evidence:[]}
  ]})}};
 }});
 assert.equal(out.status,'PARTIAL');assert.deepEqual(out.diagnosis.satisfiedRequirementIds,['r1']);assert.deepEqual(out.diagnosis.missingRequirementIds,['r2']);
 assert.equal(out.verification.extraction.requirements[0].evidence[0].quote,'La altura es 10 m.');
});
test('workshop review distinguishes curricular evidence from learner citations without suppressing blockers',async()=>{
 const value={phases:[{items:[makeItem()]}]};let reviews=0;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,run:async(stage,_unit,prompt)=>{
  reviews++;assert.equal(stage,'COHERENCE_REVIEW');
  const payload=JSON.parse(prompt.userPrompt);
  assert.match(payload.evidenceTraceability,/requirement\.id/);assert.match(payload.evidenceTraceability,/segmentId/);
  assert.match(payload.evidenceTraceability,/V4/);assert.match(payload.evidenceTraceability,/REQUIRE_DISTINCT/);
  return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',path:'phases[0].items[0].question',quote:'Identifica dos síntomas del problema.',message:'La consigna exige dos síntomas pero el requisito solo evalúa uno.',suggestedAction:'Alinear el requisito con los dos síntomas.'}]};
 }}),e=>e.code==='AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED'&&e.issues[0].severity==='BLOCKER');
 assert.equal(reviews,1);
 await ensurePedagogicalQuality({mode:'PLAN',value:{phasePlan:[]},context:{},maxRepairs:0,run:async(_stage,_unit,prompt)=>{
  assert.equal('evidenceTraceability' in JSON.parse(prompt.userPrompt),false,'PLAN prompts and their checkpoints remain unchanged');return {status:'PASS',issues:[]};
 }});
});
test('optional support cannot become a mandatory requirement',()=>{
 const item=makeItem();item.activityPlan.responseDemand.support='OPTIONAL';item.assessmentSpec.requirements[0].demandRole='SUPPORT';
 assert.ok(activityDemandIssues(item).some(m=>m.includes('opcional')));
});
test('an explicit verbal rationale cannot hide inside PRODUCT when justification is not required',()=>{
 const item=makeItem();
 item.activityPlan.responseDemand.product='Agrupar dos necesidades y escribir una frase que explique el criterio.';
 assert.ok(activityDemandIssues(item,false).some(m=>m.includes('verbalizar una razón')));
 item.activityPlan.responseDemand.justification='REQUIRED';
 assert.deepEqual(activityDemandIssues(item,false),[]);
 item.activityPlan.responseDemand.justification='NOT_REQUIRED';
 item.activityPlan.responseDemand.product='Identificar una necesidad a partir de una señal del caso.';
 assert.deepEqual(activityDemandIssues(item,false),[]);
});
test('evidence integrated into a required justification is not misclassified as standalone support',()=>{
 const item=makeItem();item.activityPlan.responseDemand.justification='REQUIRED';
 item.assessmentSpec.evidencePolicy='PARAPHRASE_ALLOWED';
 item.assessmentSpec.requirements[0].demandRole='JUSTIFICATION';
 item.assessmentSpec.requirements[0].description='Justifica la oportunidad con un dato explícito del caso.';
 assert.deepEqual(activityDemandIssues(item),[]);
 item.activityPlan.responseDemand.justification='NOT_REQUIRED';
 assert.ok(activityDemandIssues(item).some(message=>message.includes('respaldo adicional')));
});

test('versioned procedure demand is independent and only required when the activity declares it',()=>{
 const responseDemand={version:2,product:'Nombra el síntoma visible.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'REQUIRED'};
 assert.equal(ResponseDemandSchema.safeParse(responseDemand).success,true);
 const item=makeItem();item.activityPlan.responseDemand=responseDemand;
 item.assessmentSpec.requirements.push({...item.assessmentSpec.requirements[0],id:'r_procedure',demandRole:'PROCEDURE',label:'Procedimiento',description:'Explica el procedimiento observado.'});
 assert.deepEqual(activityDemandIssues(item),[]);
 item.assessmentSpec.requirements.pop();
 assert.ok(activityDemandIssues(item).some(message=>message.includes('procedure')));
});

test('activity scoring plan requires two independent components whose local weights total 10000',()=>{
 const plan={components:[{id:'symptom',label:'Síntoma',criterionId:'c1',demandRole:'PRODUCT',evidenceIds:['ev_1'],weightBps:6000},
  {id:'cause',label:'Causa sustentada',criterionId:'c1',demandRole:'JUSTIFICATION',evidenceIds:['ev_2'],weightBps:4000}]};
 assert.equal(ActivityScoringPlanSchema.safeParse(plan).success,true);
 assert.equal(ActivityScoringPlanSchema.safeParse({...plan,components:plan.components.map((row,index)=>({...row,weightBps:index?3000:6000}))}).success,false);
 assert.equal(ActivityScoringPlanSchema.safeParse({components:[plan.components[0]]}).success,false);
});
test('the design gate separates required dimensions but permits one curricular evidence unit to support different components',()=>{
 const activity={activityId:'act_final',role:'TRANSFER',purpose:'Seleccionar y fundamentar una oportunidad.',cognitiveOperation:'Priorizar',
  evidenceUnits:[{id:'ev_product',description:'Oportunidad elegida'},{id:'ev_reason',description:'Relación con el caso'}],criterionIds:['crit1'],
  curriculum:{competencyIds:[],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},prerequisiteActivityIds:[],difficultyBand:'TRANSFER',
  responseDemand:{version:2,product:'Selecciona la oportunidad.',justification:'REQUIRED',support:'REQUIRED',procedure:'NOT_REQUIRED'},
  preparation:{assumedKnowledge:[],newLearning:'Fundamentar una prioridad.',support:'Caso de referencia disponible.',rationale:'Practica antes de transferir.',contextActivityIds:[]},
  scoringComponents:[{id:'product',label:'Oportunidad',criterionId:'crit1',evidenceIds:['ev_product'],weightBps:4000,demandRole:'PRODUCT'},
   {id:'reason',label:'Justificación',criterionId:'crit1',evidenceIds:['ev_reason'],weightBps:6000,demandRole:'JUSTIFICATION'}]};
 const validate=()=>validateActivityPlan({pedagogicalDesignVersion:2,phasePlan:[{name:'Transferencia',difficultyBand:'TRANSFER',itemCount:1,activities:[activity]}]},
  [{id:'crit1'}],{},{competencies:[],curriculum:{learningObjectives:[],concepts:[],curriculumCriteria:[]}}).issues;
 assert.ok(validate().some(issue=>issue.includes('support requerida necesita un componente independiente')));
 activity.evidenceUnits.push({id:'ev_support',description:'Dato verificable mencionado'});
 activity.scoringComponents[1].weightBps=3000;activity.scoringComponents.push({id:'support',label:'Evidencia',criterionId:'crit1',evidenceIds:['ev_support'],weightBps:3000,demandRole:'SUPPORT'});
 assert.ok(!validate().some(issue=>issue.includes('componente independiente')));
 activity.scoringComponents[2].evidenceIds=['ev_reason'];
 assert.ok(!validate().some(issue=>issue.includes('asignada a más de un componente')));
 activity.scoringComponents[2].evidenceIds=['ev_support'];
 assert.ok(!validate().some(issue=>issue.includes('asignada a más de un componente')));
});
test('declared reuse of an earlier product becomes an explicit prerequisite before validation',()=>{
 const design={pedagogicalDesignVersion:2,phasePlan:[{name:'Transferencia',difficultyBand:'TRANSFER',itemCount:2,activities:[
  {activityId:'act_1',role:'FOUNDATION',purpose:'Reconocer señales.',cognitiveOperation:'Identificar',evidenceUnits:[{id:'ev_1',description:'Señal'}],criterionIds:['c1'],curriculum:{},prerequisiteActivityIds:[],difficultyBand:'FOUNDATION',responseDemand:{...demand},preparation:{...preparation,contextActivityIds:[]}},
  {activityId:'act_2',role:'TRANSFER',purpose:'Usar el registro anterior.',cognitiveOperation:'Aplicar',evidenceUnits:[{id:'ev_2',description:'Aplicación'}],criterionIds:['c1'],curriculum:{},prerequisiteActivityIds:[],difficultyBand:'TRANSFER',responseDemand:{...demand},preparation:{...preparation,contextActivityIds:['act_1']}}
 ]}]};
 const normalized=normalizeActivityPlanDependencies(design);
 assert.deepEqual(normalized.phasePlan[0].activities[1].prerequisiteActivityIds,['act_1']);
 assert.deepEqual(design.phasePlan[0].activities[1].prerequisiteActivityIds,[]);
 assert.ok(!validateActivityPlan(normalized,[{id:'c1'}],{},{}).issues.some(issue=>issue.includes('producto reutilizado')));
 const invalid=structuredClone(design);invalid.phasePlan[0].activities[1].preparation.contextActivityIds=['act_future'];
 const stillInvalid=normalizeActivityPlanDependencies(invalid);
 assert.deepEqual(stillInvalid.phasePlan[0].activities[1].prerequisiteActivityIds,[]);
 assert.ok(validateActivityPlan(stillInvalid,[{id:'c1'}],{},{}).issues.some(issue=>issue.includes('producto reutilizado')));
});
test('declared scoring parts materialize an omitted local evidence unit without sharing scored evidence',()=>{
 const design={phasePlan:[{itemCount:1,activities:[{activityId:'act_1',evidenceUnits:[{id:'ev_product',description:'Producto'}],
  scoringComponents:[{id:'product',label:'Producto',evidenceIds:['ev_product']},{id:'support',label:'Respaldo',evidenceIds:['ev_support']}]}]}]};
 const normalized=normalizeActivityPlanForValidation(design);
 assert.deepEqual(normalized.phasePlan[0].activities[0].evidenceUnits,[{id:'ev_product',description:'Producto'},{id:'ev_support',description:'Respaldo'}]);
 assert.deepEqual(design.phasePlan[0].activities[0].evidenceUnits,[{id:'ev_product',description:'Producto'}]);
});
test('a lone scored deliverable (including a required justification) normalizes to the item-level rubric',()=>{
 const design={phasePlan:[{itemCount:1,activities:[{activityId:'act_1',responseDemand:{justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
  scoringComponents:[{id:'product',label:'Producto',demandRole:'PRODUCT',evidenceIds:['ev_product']}]}]}]};
 const normalized=normalizeActivityPlanForValidation(design);
 assert.equal(normalized.phasePlan[0].activities[0].scoringComponents,undefined);
 assert.equal(design.phasePlan[0].activities[0].scoringComponents.length,1);
 const required=structuredClone(design);required.phasePlan[0].activities[0].responseDemand.justification='REQUIRED';
 required.phasePlan[0].activities[0].scoringComponents[0].demandRole='JUSTIFICATION';
 assert.equal(normalizeActivityPlanForValidation(required).phasePlan[0].activities[0].scoringComponents,undefined,
  'one atomic justification is scored by its item rubric and is not a one-component V4 map');
});

test('canonical activity plan requires local sufficiency, preparation, curriculum links and supports independent scoring',()=>{
 const plan={activityId:'act_symptoms',role:'FOUNDATION',purpose:'Reconocer los síntomas visibles antes de proponer causas.',cognitiveOperation:'Identificar',
  evidenceUnits:[{id:'ev_symptoms',description:'Dos síntomas mencionados en el relato'}],criterionIds:['c1'],
  curriculum:{competencyIds:['comp_1'],learningObjectiveIds:['obj_1'],conceptIds:['concept_1'],curriculumCriterionIds:['ach_1']},
  prerequisiteActivityIds:[],difficultyBand:'FOUNDATION',
  responseDemand:{version:2,product:'Nombra dos síntomas visibles.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
  preparation:{assumedKnowledge:['Comprensión de un relato breve'],newLearning:'Reconocer un síntoma observable.',support:'Señala una frase del relato que describa un problema.',rationale:'La pregunta usa hechos explícitos y no requiere explicar causas.',contextActivityIds:[]}};
 assert.equal(ActivityPlanSchema.safeParse(plan).success,true);
 assert.equal(ActivityPlanSchema.safeParse({...plan,responseDemand:{...plan.responseDemand,justification:'REQUIRED',version:1}}).success,false);
 const components=[
  {id:'symptom_a',label:'Síntoma A',criterionId:'c1',evidenceIds:['ev_symptoms'],weightBps:6000},
  {id:'symptom_b',label:'Síntoma B',criterionId:'c1',evidenceIds:['ev_symptoms'],weightBps:4000}
 ];
 assert.equal(ActivityPlanSchema.safeParse({...plan,scoringComponents:components}).success,true);
 assert.equal(ActivityPlanSchema.safeParse({...plan,scoringComponents:components.map((row,index)=>({...row,weightBps:index?5000:6000}))}).success,false);
});

test('required support on one component does not spread to the independent product',()=>{
 const item=makeItem();item.activityPlan.responseDemand.support='REQUIRED';item.assessmentSpec.evidencePolicy='PARAPHRASE_ALLOWED';
 item.assessmentSpec.requirements.push({...item.assessmentSpec.requirements[0],id:'r2',demandRole:'SUPPORT',kind:'EVIDENCE'});
 assert.equal(resolvePedagogicalAssessment({},item,'r1').settings.evidencePolicy,'NONE');
 assert.equal(resolvePedagogicalAssessment({},item,'r2').settings.evidencePolicy,'PARAPHRASE_ALLOWED');
});

test('advisory review does not cause regeneration; stale content is reviewed without mutation',async()=>{
 const config={pedagogicalDesignVersion:2,phases:[{items:[{...makeItem(),expectedSolution:'Retrasos y quejas.'}]}]};let calls=0,requestSnapshot;
 const reviewed=await refreshPedagogicalReview({tenantId:'t',userId:'u'},{id:'d',revision:1,config},async request=>{
  calls++;requestSnapshot=request;return {status:'COMPLETED',output:{reply:JSON.stringify({review:{status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'STYLE',path:'phases[0].items[0].question',quote:'Identifica',message:'Sugerencia de estilo no impeditiva.',suggestedAction:'Opcional'}]}})}};
 });
 assert.equal(calls,2,'Una revisión local y otra de relaciones; sin regeneración');assert.equal(requestSnapshot.constraints.reasoningEffort,'none');
 assert.equal(reviewed.pedagogicalReview.status,'NEEDS_REVIEW');assert.deepEqual(reviewed.phases,config.phases);assert.equal(config.pedagogicalReview,undefined);
 await refreshPedagogicalReview({tenantId:'t',userId:'u'},{id:'d',revision:1,config:reviewed},async()=>{throw new Error('Review should reuse exact hash');});
 const patch={phases:reviewed.phases,pedagogicalReview:reviewed.pedagogicalReview,pedagogicalDesignVersion:2};
 assert.deepEqual(mergeWorkshopConfigPatch(config,patch,{scope:'PHASES'}).pedagogicalReview,reviewed.pedagogicalReview);
});
test('an explicit retry after a failed pedagogical review reserves a fresh gateway request ID',async()=>{
 const config={pedagogicalDesignVersion:2,phases:[{items:[{...makeItem(),expectedSolution:'Retrasos y quejas.'}]}]},requestIds=[];let calls=0;
 const execute=async request=>{
  calls++;requestIds.push(request.requestId);assert.equal(request.constraints.reasoningEffort,'none');
  if(calls===1)throw Object.assign(new Error('DeepSeek output truncated'),{code:'AI_OUTPUT_TRUNCATED',finishReason:'length'});
  return {status:'COMPLETED',output:{reply:JSON.stringify({review:{status:'PASS',issues:[]}})}};
 };
 await assert.rejects(refreshPedagogicalReview({tenantId:'t',userId:'u'},{id:'d',revision:6,config},execute),/truncated/);
 const reviewed=await refreshPedagogicalReview({tenantId:'t',userId:'u'},{id:'d',revision:6,config},execute);
 assert.equal(reviewed.pedagogicalReview.status,'PASS');
 assert.equal(requestIds.length,3,'Intento truncado, reintento local y revisión de relaciones');assert.notEqual(requestIds[0],requestIds[1]);
});
test('only explicit product dependencies compile across phases and invalidate a previous review on edit',()=>{
 const first=makeItem(),second=makeItem();second.id='q2';second.activityPlan={...second.activityPlan,activityId:'act2',prerequisiteActivityIds:['act1'],preparation:{...preparation,contextActivityIds:['act1']}};
 const cfg={pedagogicalDesignVersion:2,phases:[{items:[first]},{items:[second]}]};compileActivityContextDependencies(cfg);assert.deepEqual(second.contextDependencyIds,['q1']);
 const before=pedagogicalContentHash(cfg);second.question='Relaciona la causa y el síntoma.';assert.notEqual(before,pedagogicalContentHash(cfg));
});
test('quality review repairs the plan before expansion and does not trust invalid citations',async()=>{
 let n=0;const stages=[];
 const value={purpose:'Identifica, diseña y justifica todo al inicio',phasePlan:[{activities:[{activityId:'act_1',responseDemand:{version:2,product:'Justificar una decisión.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},preparation:{assumedKnowledge:['Lectura de datos'],newLearning:'Justificar una decisión',support:'Apoyo gradual'}}]}]};
 const out=await ensurePedagogicalQuality({mode:'PLAN',value,context:{},run:async(stage)=>{
   stages.push(stage);
  if(stage==='PEDAGOGICAL_REPAIR')return {purpose:'Identifica un síntoma visible',phasePlan:[{activities:[{...value.phasePlan[0].activities[0],preparation:{...value.phasePlan[0].activities[0].preparation,newLearning:'Identificar el síntoma antes de justificar una decisión'}}]}]};
  if(n++===0)return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'UNPREPARED_DEMAND',concern:'PREPARATION_GAP',basis:'MISSING_PREPARATION',planPreparation:{kind:'MISSING_INTENT',supportKind:'GENERAL_RULE',relation:'BACKGROUND'},evidenceRefs:[{source:'PLAN',path:'phasePlan[0].activities[0].responseDemand.product',quote:'Justificar una decisión.'}],path:'phasePlan[0].activities[0].preparation.newLearning',quote:'Justificar una decisión',message:'El aprendizaje nuevo no tiene apoyo previo suficiente.',suggestedAction:'Distribuye habilidades y prepara la justificación.'}]};
   return {status:'PASS',issues:[]};
 }});assert.equal(out.repaired,true);assert.equal(out.value.purpose,value.purpose,'una reparación localizada no modifica el propósito no citado');assert.equal(out.value.phasePlan[0].activities[0].preparation.newLearning,'Identificar el síntoma antes de justificar una decisión');assert.deepEqual(stages,['DESIGN_REVIEW','PEDAGOGICAL_REPAIR','DESIGN_REVIEW']);
 const invalidReview=await ensurePedagogicalQuality({mode:'PLAN',value:{purpose:'Identifica'},context:{},run:async()=>({status:'NEEDS_REVIEW',issues:[{severity:'WARN',path:'inexistente',quote:'inventado',message:'Falta algo'}]})});
 assert.equal(invalidReview.issues[0].code,'REVIEW_EVIDENCE_UNVERIFIABLE');
});
test('PLAN review rejects evaluation-policy findings mislabeled as unprepared learning',async()=>{
 const value={phasePlan:[{activities:[{activityId:'act_sine',preparation:{newLearning:'Regla de derivación del seno',support:'Orientación previa para reconocer la regla'},responseDemand:{product:'Derivada de sin(x)',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'}}]}]};
 for(const basis of [undefined,'MISSING_PREPARATION']){
  let reviews=0,reviewPrompt='';
  await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value,context:{},maxRepairs:0,validate:()=>[],run:async(stage,_unit,prompt)=>{
   assert.equal(stage,'DESIGN_REVIEW');reviews++;reviewPrompt=prompt.userPrompt;
   return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'UNPREPARED_DEMAND',concern:'FUTURE_EVALUATION_POLICY',basis,path:'phasePlan[0].activities[0].preparation.newLearning',quote:'Regla de derivación del seno',
    message:'Aún no están definidos los patrones de respuesta ni la verificación automática de este ítem.',
    suggestedAction:'Escribe en la preparación qué modalidad de evaluación se aplicará.'}]};
  }}),{code:'AUTHORING_REVIEW_INCONSISTENT'});
  assert.equal(reviews,2,'una observación con semántica/ruta incompatibles recibe solo el reintento acotado');
  assert.match(reviewPrompt,/basis=MISSING_PREPARATION/);
  assert.match(reviewPrompt,/FUTURE_EVALUATION_POLICY/);
  assert.match(reviewPrompt,/ITEM_ASSESSMENT/);
 }
});
test('a proven preparation gap remains blocking when PLAN review supplies its typed basis',async()=>{
 const value={phasePlan:[{activities:[{activityId:'act_sine',preparation:{assumedKnowledge:['Funciones trigonométricas básicas'],newLearning:'Regla de derivación del seno',support:'Orientación breve previa a la consigna'},responseDemand:{product:'Derivada de sin(x)',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'}}]}]};
 const issue={severity:'WARN',code:'UNPREPARED_DEMAND',concern:'PREPARATION_GAP',basis:'MISSING_PREPARATION',planPreparation:{kind:'MISSING_INTENT',supportKind:'GENERAL_RULE',relation:'BACKGROUND'},evidenceRefs:[{source:'PLAN',path:'phasePlan[0].activities[0].responseDemand.product',quote:'Derivada de sin(x)'}],path:'phasePlan[0].activities[0].preparation.support',quote:'Orientación breve previa a la consigna',
  message:'La actividad introduce una regla nueva sin apoyo previo suficiente para interpretar la consigna.',suggestedAction:'Añade preparación o apoyo antes de solicitar la regla.'};
 await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value,context:{},maxRepairs:0,validate:()=>[],run:async()=>({status:'NEEDS_REVIEW',issues:[issue]})}),
  error=>error.code==='AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED'&&error.issues?.[0]?.code==='UNPREPARED_DEMAND'&&error.issues?.[0]?.severity==='BLOCKER');
});

function planWithDIFGuidedItem(){
 const blank=()=>({activityId:'activity_blank',purpose:'Aplicar una regla conocida.',responseDemand:{version:2,product:'Resultado solicitado.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
  preparation:{assumedKnowledge:['Conocimientos previos pertinentes'],newLearning:'Aplicación de una regla conocida.',support:'Apoyo breve para preparar la actividad.',rationale:'La tarea activa conocimientos disponibles.',contextActivityIds:[]},
  evidenceUnits:[{id:'ev_blank',description:'Producto observable de la actividad.'}]});
 const phase=(name,count)=>({name,itemCount:count,activities:Array.from({length:count},blank)});
 const plan={title:'Taller de derivación',objective:'Aplicar reglas de derivación y conservar las condiciones de dominio.',phasePlan:[
  phase('Fundamentos',3),phase('Práctica guiada',4),phase('Aplicación',3)
 ]};
 const target=plan.phasePlan[1].activities[3];
 target.activityId='act_7';
 target.responseDemand.product=authoringStageReviewFixture.replay.initialEvaluationConcern.quote;
 target.preparation.support=authoringStageReviewFixture.replay.finalOrientationConcern.quote;
 return plan;
}

function genericPlanReviewConcern(){
 const plan=planWithDIFGuidedItem();
 plan.phasePlan[1].activities[3].activityId=authoringStageReviewFixture.genericVariant.activityId;
 return plan;
}

async function runPlanReviewExpectation(issue,plan){
 let repairs=0;let result;let caught;
 const instruction=(issue.evidenceRefs||[]).filter(ref=>ref.source==='INSTRUCTION').map(ref=>ref.quote).join('\n');
 try{
  result=await ensurePedagogicalQuality({mode:'PLAN',value:plan,context:{subjectName:authoringStageReviewFixture.genericVariant.subject,instruction},maxRepairs:1,validate:()=>[],run:async stage=>{
   if(stage==='PEDAGOGICAL_REPAIR'){
    repairs++;
    const changed=structuredClone(plan);changed.title+=' actualizado';return changed;
   }
   if(stage==='DESIGN_REVIEW')return {status:'NEEDS_REVIEW',issues:[structuredClone(issue)]};
   throw new Error(`Unexpected authoring stage ${stage}`);
  }});
 }catch(error){caught=error;}
 return {repairs,result,error:caught};
}

test('C00 RED replay: a future evaluator policy cited at product must not repair the PLAN',async()=>{
 const issue={...authoringStageReviewFixture.replay.initialEvaluationConcern,concern:'FUTURE_EVALUATION_POLICY',basis:'FUTURE_EVALUATION_POLICY_ABSENT',deferTo:'ITEM_ASSESSMENT',
  evidenceRefs:[{source:'INSTRUCTION',path:'instruction',quote:'DIF10 sin verificación automática ni regex inventado y con revisión docente.'}]};
 const result=await runPlanReviewExpectation(issue,planWithDIFGuidedItem());
 assert.equal(result.repairs,0,'the PLAN must not be rewritten to encode a future evaluator policy in product/evidence');
 assert.ok(result.result,'an out-of-stage concern should remain visible as pending review');
 assert.equal(result.result.repaired,false);
 assert.equal(result.result.issues.some(row=>row.severity==='BLOCKER'),false);
});

test('C00 RED generic transfer: the evaluation-policy concern still reaches PLAN repair with new subject and activity ID',async()=>{
 const source=authoringStageReviewFixture.replay.initialEvaluationConcern;
 const issue={...source,concern:'FUTURE_EVALUATION_POLICY',basis:'FUTURE_EVALUATION_POLICY_ABSENT',deferTo:'ITEM_ASSESSMENT',
  message:'La revisión pide incorporar al producto o evidencia una política de revisión docente y verificación automática que solo puede definirse por pregunta.',
  suggestedAction:'Añade en el producto o la evidencia una nota de política de evaluación.',
  evidenceRefs:[{source:'INSTRUCTION',path:'instruction',quote:'La evaluación de esta actividad será revisada por el docente, no se configura en el plan.'}]};
 const result=await runPlanReviewExpectation(issue,genericPlanReviewConcern());
 assert.equal(result.repairs,0,'the out-of-stage policy finding must not trigger PLAN repair in another discipline');
 assert.ok(result.result,'the concern remains visible for the stage that owns evaluator configuration');
 assert.equal(result.result.repaired,false);
 assert.equal(result.result.issues.some(row=>row.severity==='BLOCKER'),false);
});

test('C00 RED replay: a PLAN reviewer must defer final orientation placement until QUESTIONS_PHASE',async()=>{
 const issue={...authoringStageReviewFixture.replay.finalOrientationConcern,concern:'FUTURE_PRESENTATION',basis:'FUTURE_PRESENTATION_ABSENT',deferTo:'WORKSHOP_REVIEW',
  evidenceRefs:[{source:'INSTRUCTION',path:'instruction',quote:'Incluye antes de esa consigna una breve orientación de fase sin enunciar la respuesta ni añadir una pregunta.'}]};
 const result=await runPlanReviewExpectation(issue,planWithDIFGuidedItem());
 assert.equal(result.repairs,0,'a cited future scenario location must not rewrite a valid preparation plan');
 assert.ok(result.result,'presentation remains pending for the stage that creates the question');
 assert.equal(result.result.repaired,false);
 assert.equal(result.result.issues.some(row=>row.severity==='BLOCKER'),false);
});

test('C00 replay reference retains independent math and demand expectations',()=>{
 const fixture=authoringStageReviewFixture;
 assert.deepEqual(fixture.acceptanceInvariants.phaseSizes,[3,4,3]);
 assert.equal(fixture.acceptanceInvariants.canonicalItems.length,10);
 assert.deepEqual(fixture.acceptanceInvariants.procedureActivityIds,['act_9','act_10']);
 assert.deepEqual(fixture.acceptanceInvariants.canonicalItems.filter(row=>row.domain).map(row=>row.domain),['x≠0','x≠1']);
 assert.notEqual(fixture.genericVariant.subject,'Cálculo Diferencial','synthetic transfer must not key rules to the source discipline');
 assert.match(fixture.genericVariant.activityId,/^activity_/);
});
test('plan repair preserves a declared procedure demand while correcting another activity product',async()=>{
 const value={phasePlan:[
  {name:'Práctica',itemCount:1,activities:[{activityId:'act_1',role:'PRACTICE',purpose:'Aplicar una regla conocida.',
   responseDemand:{version:2,product:'Escribe la derivada de x^3.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
   evidenceUnits:[{id:'ev_1',description:'Derivada de x^3.'}]}]},
  {name:'Transferencia',itemCount:2,activities:[
   {activityId:'act_2',role:'TRANSFER',purpose:'Evaluar f′(2) mostrando el procedimiento.',
    responseDemand:{version:2,product:'Muestra el procedimiento de derivación y entrega f′(2)=12.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'REQUIRED'},
    evidenceUnits:[{id:'ev_2p',description:'Procedimiento de derivación y sustitución.'},{id:'ev_2r',description:'Valor f′(2)=12.'}],
    scoringComponents:[{id:'sc_2p',demandRole:'PROCEDURE',evidenceIds:['ev_2p']},{id:'sc_2r',demandRole:'PRODUCT',evidenceIds:['ev_2r']}]},
   {activityId:'act_3',role:'TRANSFER',purpose:'Construir la tangente mostrando los pasos.',
    responseDemand:{version:2,product:'Ecuación final de la tangente y=2x−1.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'REQUIRED'},
    evidenceUnits:[{id:'ev_3p',description:'Pasos de construcción.'},{id:'ev_3r',description:'Ecuación y=2x−1.'}],
    scoringComponents:[{id:'sc_3p',demandRole:'PROCEDURE',evidenceIds:['ev_3p']},{id:'sc_3r',demandRole:'PRODUCT',evidenceIds:['ev_3r']}]}
  ]}
 ]};
 const q7=value.phasePlan[1].activities[0],q8=value.phasePlan[1].activities[1];let review=0,repairIssues=[];
 const result=await ensurePedagogicalQuality({mode:'PLAN',value,context:{instruction:'En act_2 y act_3 se requiere procedimiento.'},maxRepairs:1,run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairIssues=JSON.parse(prompt.userPrompt).issues;
   const repaired=structuredClone(value);repaired.phasePlan[1].activities[0].responseDemand.procedure='NOT_REQUIRED';
   repaired.phasePlan[1].activities[1].responseDemand.product='Muestra los pasos para construir la tangente y entrega la ecuación final y=2x−1.';
   return repaired;
  }
  review++;
  if(review>1)return {status:'PASS',issues:[]};
  return {status:'NEEDS_REVIEW',issues:[
   {severity:'BLOCKER',code:'DEMAND_CONFLICT',concern:'CURRENT_PLAN_CONTRADICTION',basis:'CURRENT_PLAN_CONTRADICTION',evidenceRefs:[{source:'PLAN',path:'phasePlan[1].activities[0].responseDemand.procedure',quote:'REQUIRED'}],path:'phasePlan[1].activities[0].responseDemand.product',quote:q7.responseDemand.product,
    message:'El producto contiene el procedimiento, por lo que procedure=REQUIRED duplica la exigencia como dimensión separada.',
    suggestedAction:'Cambiar procedure a NOT_REQUIRED y mantener el producto.'},
   {severity:'BLOCKER',code:'DEMAND_CONFLICT',concern:'CURRENT_PLAN_CONTRADICTION',basis:'CURRENT_PLAN_CONTRADICTION',evidenceRefs:[{source:'INSTRUCTION',path:'instruction',quote:'En act_2 y act_3 se requiere procedimiento.'}],path:'phasePlan[1].activities[1].responseDemand.product',quote:q8.responseDemand.product,
    message:'El producto pide la ecuación final y omite los pasos de construcción solicitados.',
    suggestedAction:'Añadir los pasos de construcción al producto, conservando la dimensión procedure.'}
  ]};
 }});
 assert.equal(result.repaired,true);
 assert.equal(result.value.phasePlan[1].activities[0].responseDemand.procedure,'REQUIRED');
 assert.equal(result.value.phasePlan[1].activities[1].responseDemand.procedure,'REQUIRED');
 assert.match(result.value.phasePlan[1].activities[1].responseDemand.product,/pasos.*construir/i);
 assert.equal(repairIssues.some(issue=>issue.path==='phasePlan[1].activities[0].responseDemand.product'),false,
  'un informe de duplicación no debe tratar el procedimiento separado y puntuado como una demanda redundante');
});
test('C03 PLAN repair applies only cited paths and preserves unrelated explicit constraints',async()=>{
 const value={title:'Taller de funciones',objective:'Determinar dominio y recorrido.',curriculumFocus:['ALG-FUN-02'],phasePlan:[{name:'Aplicación',itemCount:1,activities:[{
  activityId:'act_domain',purpose:'Analizar una función racional.',responseDemand:{version:2,product:'Determina f(x) y conserva la condición x≠0.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
  preparation:{assumedKnowledge:['Operaciones con funciones'],newLearning:'Analizar el dominio.',support:'Apoyo previo para interpretar la actividad.',rationale:'Activa conocimientos previos.',contextActivityIds:[]},
  evidenceUnits:[{id:'ev_domain',description:'Dominio de f(x), con la condición x≠0.'}]
 }]}]};
 const blocker={severity:'WARN',code:'UNPREPARED_DEMAND',concern:'PREPARATION_GAP',basis:'MISSING_PREPARATION',planPreparation:{kind:'MISSING_INTENT',supportKind:'GENERAL_RULE',relation:'BACKGROUND'},
  evidenceRefs:[{source:'PLAN',path:'phasePlan[0].activities[0].responseDemand.product',quote:'Determina f(x)'}],
  path:'phasePlan[0].activities[0].preparation.support',quote:'Apoyo previo para interpretar la actividad.',
  message:'La actividad introduce un aprendizaje sin apoyo suficiente.',suggestedAction:'Precisar el apoyo previo.'};
 let reviews=0,repairPaths=[];
 const result=await ensurePedagogicalQuality({mode:'PLAN',value,context:{},maxRepairs:1,validate:()=>[],run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){
   const request=JSON.parse(prompt.userPrompt);repairPaths=request.issues.map(issue=>issue.path);
   const malicious=structuredClone(value);
   malicious.objective='Objetivo alterado sin autorización.';
   malicious.curriculumFocus=[];
   malicious.phasePlan[0].activities[0].responseDemand.product='Determina f(x), ahora sin condición de dominio.';
   malicious.phasePlan[0].activities[0].preparation.support='Apoyo previo específico y observable.';
   malicious.phasePlan[0].activities[0].unexpectedField='clave no declarada';
   return malicious;
  }
  reviews++;
  return reviews===1?{status:'NEEDS_REVIEW',issues:[blocker]}:{status:'PASS',issues:[]};
 }});
 assert.equal(result.repaired,true);
 assert.deepEqual(repairPaths,['phasePlan[0].activities[0].preparation.support']);
 assert.equal(result.value.objective,value.objective);
 assert.deepEqual(result.value.curriculumFocus,value.curriculumFocus);
 assert.equal(result.value.phasePlan[0].activities[0].responseDemand.product,value.phasePlan[0].activities[0].responseDemand.product);
 assert.equal(result.value.phasePlan[0].activities[0].evidenceUnits[0].description,value.phasePlan[0].activities[0].evidenceUnits[0].description);
 assert.equal(result.value.phasePlan[0].activities[0].preparation.support,'Apoyo previo específico y observable.');
 assert.equal('unexpectedField' in result.value.phasePlan[0].activities[0],false);
});
test('C03 review contract version changes the review checkpoint identity',async()=>{
 const value={phasePlan:[]};let reviewUnit='';
 const result=await ensurePedagogicalQuality({mode:'PLAN',value,context:{},maxRepairs:0,run:async(stage,unit)=>{
  assert.equal(stage,'DESIGN_REVIEW');reviewUnit=unit;return {status:'PASS',issues:[]};
 }});
 assert.equal(result.repaired,false);
 const currentPayload={content:value,context:{},repairDecisions:[],reviewContractVersion:AUTHORING_REVIEW_CONTRACT_VERSION,
  policy:'plan-repair-monotonicity-2',designRules:PEDAGOGICAL_DESIGN_RULES};
 const oldPayload={...currentPayload,reviewContractVersion:'2'};
 const expectedCurrent=crypto.createHash('sha256').update(JSON.stringify(currentPayload)).digest('hex').slice(0,24);
 const previous=crypto.createHash('sha256').update(JSON.stringify(oldPayload)).digest('hex').slice(0,24);
 assert.equal(reviewUnit,`${expectedCurrent}_0`,'la identidad persistida incorpora la versión actual del contrato');
 assert.notEqual(reviewUnit,`${previous}_0`,'un dictamen/checkpoint de la versión anterior no coincide con la revisión actual');
});
test('C03 repeated semantic PLAN finding stops before a second repair call',async()=>{
 const value={phasePlan:[{name:'Aplicación',itemCount:1,activities:[{activityId:'act_repeat',responseDemand:{product:'Calcular f′(x)',justification:'NOT_REQUIRED'},
  preparation:{newLearning:'Regla de derivación',support:'Apoyo inicial.'}}]}]};
 let reviews=0,repairs=0;
 const resultIssue=(quote,message)=>({severity:'WARN',code:'UNPREPARED_DEMAND',concern:'PREPARATION_GAP',basis:'MISSING_PREPARATION',planPreparation:{kind:'MISSING_INTENT',supportKind:'GENERAL_RULE',relation:'BACKGROUND'},
  evidenceRefs:[{source:'PLAN',path:'phasePlan[0].activities[0].responseDemand.product',quote:'Calcular f′(x)'}],
  path:'phasePlan[0].activities[0].preparation.support',quote,message,suggestedAction:'Añade apoyo que prepare el aprendizaje.'});
 await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value,context:{},maxRepairs:2,validate:()=>[],run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairs++;
   const repaired=structuredClone(value);repaired.phasePlan[0].activities[0].preparation.support='Apoyo revisado con palabras diferentes.';return repaired;
  }
  reviews++;
  if(reviews===1)return {status:'NEEDS_REVIEW',issues:[resultIssue('Apoyo inicial.','El apoyo no prepara el aprendizaje.') ]};
  return {status:'NEEDS_REVIEW',issues:[resultIssue('Apoyo revisado con palabras diferentes.','Sigue faltando una preparación suficiente, pese a cambiar la explicación.') ]};
 }}),error=>error.code==='AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS'&&error.issues?.[0]?.path==='phasePlan[0].activities[0].preparation.support');
 assert.equal(reviews,2,'se revisa el artefacto reparado una vez para detectar que persiste el mismo bloqueo');
 assert.equal(repairs,1,'un defecto semánticamente repetido no consume una segunda llamada de reparación');
});
test('C03 distinct PLAN finding on another activity may use the remaining repair budget',async()=>{
 const value={phasePlan:[{name:'Aplicación',itemCount:2,activities:[
  {activityId:'act_first',responseDemand:{product:'Calcular f′(x)',justification:'NOT_REQUIRED'},preparation:{newLearning:'Regla de derivación',support:'Apoyo inicial.'}},
  {activityId:'act_second',responseDemand:{product:'Interpretar el crecimiento',justification:'NOT_REQUIRED'},preparation:{newLearning:'Lectura de la derivada',support:'Segundo apoyo inicial.'}}
 ]}]};
 const makeBlocker=(index,quote)=>({severity:'WARN',code:'UNPREPARED_DEMAND',concern:'PREPARATION_GAP',basis:'MISSING_PREPARATION',planPreparation:{kind:'MISSING_INTENT',supportKind:'GENERAL_RULE',relation:'BACKGROUND'},
  evidenceRefs:[{source:'PLAN',path:`phasePlan[0].activities[${index}].responseDemand.product`,quote:index===0?'Calcular f′(x)':'Interpretar el crecimiento'}],
  path:`phasePlan[0].activities[${index}].preparation.support`,quote,message:`La actividad ${index+1} necesita apoyo previo.`,suggestedAction:'Añade apoyo previo.'});
 let reviews=0,repairs=0,current=structuredClone(value);
 const result=await ensurePedagogicalQuality({mode:'PLAN',value,context:{},maxRepairs:2,validate:()=>[],run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairs++;
   const request=JSON.parse(prompt.userPrompt);const path=request.issues[0].path;
   const index=Number(path.match(/activities\[(\d+)\]/)[1]);
   current=structuredClone(current);current.phasePlan[0].activities[index].preparation.support=`Apoyo reparado ${index+1}.`;return current;
  }
  reviews++;
  if(reviews===1)return {status:'NEEDS_REVIEW',issues:[makeBlocker(0,'Apoyo inicial.')]};
  if(reviews===2)return {status:'NEEDS_REVIEW',issues:[makeBlocker(1,'Segundo apoyo inicial.')]};
  return {status:'PASS',issues:[]};
 }});
 assert.equal(result.repaired,true);
 assert.equal(repairs,2);
 assert.equal(reviews,3);
 assert.equal(result.value.phasePlan[0].activities[0].preparation.support,'Apoyo reparado 1.');
 assert.equal(result.value.phasePlan[0].activities[1].preparation.support,'Apoyo reparado 2.');
});
test('C03 a repeated PLAN blocker cannot be downgraded when another blocker appears',async()=>{
 const value={phasePlan:[{name:'Aplicación',itemCount:2,activities:[
  {activityId:'act_first_repeat',responseDemand:{product:'Calcular f′(x)'},preparation:{support:'Apoyo inicial.'}},
  {activityId:'act_second_new',responseDemand:{product:'Interpretar el crecimiento'},preparation:{support:'Segundo apoyo inicial.'}}
 ]}]};
 const finding=(index,quote,message)=>({severity:'WARN',code:'UNPREPARED_DEMAND',concern:'PREPARATION_GAP',basis:'MISSING_PREPARATION',planPreparation:{kind:'MISSING_INTENT',supportKind:'GENERAL_RULE',relation:'BACKGROUND'},
  evidenceRefs:[{source:'PLAN',path:`phasePlan[0].activities[${index}].responseDemand.product`,quote:index===0?'Calcular f′(x)':'Interpretar el crecimiento'}],
  path:`phasePlan[0].activities[${index}].preparation.support`,quote,message,suggestedAction:'Añade apoyo previo.'});
 let reviews=0,repairs=0,current=structuredClone(value),repairIssuePaths=[];
 await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value,context:{},maxRepairs:2,validate:()=>[],run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairs++;const request=JSON.parse(prompt.userPrompt);repairIssuePaths.push(request.issues.map(issue=>issue.path));
   const index=Number(request.issues[0].path.match(/activities\[(\d+)\]/)[1]);
   current=structuredClone(current);current.phasePlan[0].activities[index].preparation.support=`Apoyo reparado ${index+1}.`;return current;
  }
  reviews++;
  if(reviews===1)return {status:'NEEDS_REVIEW',issues:[finding(0,'Apoyo inicial.','El primer apoyo sigue siendo insuficiente.')]};
  if(reviews===2)return {status:'NEEDS_REVIEW',issues:[
   finding(0,'Apoyo reparado 1.','El apoyo inicial sigue siendo insuficiente, aunque cambió la explicación.'),
   finding(1,'Segundo apoyo inicial.','La segunda actividad aún necesita apoyo previo.')
  ]};
  return {status:'PASS',issues:[]};
 }}),{code:'AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS'});
 assert.equal(reviews,2);
 assert.equal(repairs,1);
 assert.deepEqual(repairIssuePaths,[['phasePlan[0].activities[0].preparation.support']]);
});
test('a later structural repair cannot reintroduce a previously resolved structural evidence limit',async()=>{
 const structural='fase 1, actividad 1 (evidenceUnits): máximo cuatro unidades de evidencia.';
 const laterStructural='fase 1, actividad 1 (purpose): el propósito debe describir la operación observable.';
 const value={objective:'Aplicar reglas de derivación a funciones polinómicas.',phasePlan:[{name:'Práctica',itemCount:1,activities:[{activityId:'act_structural',purpose:'Derivar la función.',cognitiveOperation:'Aplicar regla de potencia.',
  responseDemand:{version:2,product:'La derivada.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
  evidenceUnits:[1,2,3,4,5].map(n=>({id:`ev_${n}`,description:`Evidencia ${n}.`}))}]}]};
 let repairs=0,reviews=0,resolvedConstraints=[];let finalError,currentValue=structuredClone(value);
 try{
  await ensurePedagogicalQuality({mode:'PLAN',value,context:{},maxRepairs:2,validate:plan=>plan.phasePlan[0].activities[0].evidenceUnits.length>4?[structural]
   :plan.phasePlan[0].activities[0].purpose==='Derivar la función.'?[laterStructural]:[],run:async(stage,_unit,prompt)=>{
   if(stage==='PEDAGOGICAL_REPAIR'){
    repairs++;
    const request=JSON.parse(prompt.userPrompt);
    if(repairs===2)resolvedConstraints=request.resolvedStructuralConstraints||[];
    const repaired=structuredClone(repairs===1?value:currentValue);
    if(repairs===1)repaired.phasePlan[0].activities[0].evidenceUnits=repaired.phasePlan[0].activities[0].evidenceUnits.slice(0,4);
    else{repaired.phasePlan[0].activities[0].evidenceUnits=[...repaired.phasePlan[0].activities[0].evidenceUnits,{id:'ev_5',description:'Evidencia PROCEDURE devuelta.'}];repaired.phasePlan[0].activities[0].purpose='Propósito revisado.';}
    currentValue=repaired;
    return repaired;
   }
   reviews++;
   return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'REDUNDANCY',concern:'CURRENT_PLAN_CONTRADICTION',basis:'CURRENT_PLAN_CONTRADICTION',evidenceRefs:[{source:'PLAN',path:'objective',quote:'Aplicar reglas de derivación a funciones polinómicas.'}],path:'phasePlan[0].activities[0].purpose',quote:'Derivar la función.',message:'El propósito necesita distinguir mejor la aplicación de la regla.',suggestedAction:'Precisar el propósito sin alterar las evidencias ya validadas.'}]};
  }});
 }catch(error){finalError=error;}
 assert.equal(repairs,2);assert.equal(reviews,0);
 assert.ok(resolvedConstraints.includes(structural),'la siguiente reparación debe conocer el bloqueo estructural ya resuelto');
 assert.equal(finalError?.code,'AUTHORING_PEDAGOGICAL_REPAIR_REGRESSION');
 assert.deepEqual(finalError?.issues,[structural]);
});
test('a future question not yet generated cannot block a curriculum-aligned PLAN demand',async()=>{
 const value={phasePlan:[{activities:[{activityId:'act_5',purpose:'Determinar el dominio al invertir una función.',criterionIds:['crit_cb_pre_02'],
  responseDemand:{version:2,product:'Dominio de la función inversa.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
  evidenceUnits:[{id:'ev_5',description:'Dominio de la inversa y su justificación.'}]}]}]};
 let repairs=0,reviewPrompt='';
 const result=await ensurePedagogicalQuality({mode:'PLAN',value,context:{selectedCurriculum:['crit_cb_pre_02'],instruction:'La consigna solicitará justificar el dominio.'},maxRepairs:0,run:async(stage,_unit,prompt)=>{
  if(stage==='DESIGN_REVIEW'){
   reviewPrompt=prompt.userPrompt;
   return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',concern:'FUTURE_QUESTION_ABSENT',basis:'FUTURE_QUESTION_ABSENT',deferTo:'WORKSHOP_REVIEW',evidenceRefs:[{source:'INSTRUCTION',path:'instruction',quote:'La consigna solicitará justificar el dominio.'}],
    path:'phasePlan[0].activities[0].responseDemand.justification',quote:'REQUIRED',
    message:'Todavía no existe el enunciado de esta pregunta para comprobar si pide justificar.',suggestedAction:'Revisar la consigna posterior.'}]};
  }
  repairs++;throw new Error(`Unexpected stage ${stage}`);
 }});
 assert.match(reviewPrompt,/FUTURE_QUESTION_ABSENT/);
 assert.equal(repairs,0);assert.equal(result.repaired,false);assert.equal(result.issues.length,1);
 assert.equal(result.issues[0].severity,'WARN');assert.equal(result.issues[0].basis,'FUTURE_QUESTION_ABSENT');
});
test('a present PLAN contradiction remains a blocker when justification is unrelated to the selected criterion',async()=>{
 const phases=[{activities:[]},{activities:[{activityId:'act_4',responseDemand:{product:'Dominio de la función.',justification:'NOT_REQUIRED'}},
  {activityId:'act_5',responseDemand:{product:'Dominio de la inversa.',justification:'REQUIRED'}},
  {activityId:'act_6',responseDemand:{product:'Transformación de la gráfica.',justification:'REQUIRED'}},
  {activityId:'act_7',purpose:'Justificar que no hay restricciones adicionales.',criterionIds:['crit_cb_pre_02'],
   responseDemand:{version:2,product:'Expresar la inversa y justificar que no hay restricciones adicionales.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
   evidenceUnits:[{id:'ev_7',description:'Expresión de la inversa y justificación de ausencia de restricciones.'}]}]},
  {activities:[] }];
 let stages=[];
 await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value:{phasePlan:phases},context:{selectedCurriculum:['crit_cb_pre_02'],instruction:'La actividad debe justificar una restricción real del dominio.'},maxRepairs:0,run:async(stage)=>{
  stages.push(stage);
  return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'DEMAND_CONFLICT',concern:'CURRENT_PLAN_CONTRADICTION',basis:'CURRENT_PLAN_CONTRADICTION',evidenceRefs:[{source:'INSTRUCTION',path:'instruction',quote:'La actividad debe justificar una restricción real del dominio.'}],
   path:'phasePlan[1].activities[3].responseDemand.justification',quote:'REQUIRED',
   message:'La justificación de ausencia de restricciones no corresponde al criterio de dominio y transformaciones.',
   suggestedAction:'Reformular la actividad hacia una restricción real de dominio.'}]};
 }}),error=>error.code==='AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED'&&error.issues[0].severity==='BLOCKER');
 assert.deepEqual(stages,['DESIGN_REVIEW']);
});
test('the staged authoring contract establishes a provenance ledger and reuses it across phases',()=>{
 const design=PromptCompiler.compileAuthoringStagePrompt({stage:'DESIGN',context:{},currentConfig:{},instruction:'Diseña un taller progresivo.'});
 assert.match(design.userPrompt,/caseAnchor/);assert.match(design.userPrompt,/actualización intencional/);
 assert.match(design.userPrompt,/caseFactLedger/);assert.match(design.userPrompt,/epistemicStatus/);assert.match(design.userPrompt,/IDs distintos/);
 const questions=PromptCompiler.compileAuthoringStagePrompt({stage:'QUESTIONS_PHASE',context:{},currentConfig:{},instruction:'Diseña un taller progresivo.',
  design:{caseAnchor:'Caso base: se registraron 12 abandonos en carga.',caseFactLedger:[{id:'fact_1',statement:'12 abandonos',epistemicStatus:'MEASUREMENT'}],phasePlan:[{name:'Transferencia',activities:[]}]},phasePlan:{name:'Transferencia',itemCount:1,activities:[{caseFactIds:['fact_1']}]},phaseIndex:1});
 assert.match(questions.userPrompt,/CASO CANÓNICO.*12 abandonos/s);
 assert.match(questions.userPrompt,/Mantén sin cambios protagonistas, cifras, citas/);
 assert.match(questions.userPrompt,/Actualización del caso/);
 assert.match(questions.userPrompt,/Cuando sí sea REQUIRED, la consigna nombra explícitamente cada dimensión indispensable de la justificación/);
 assert.match(questions.userPrompt,/una discrepancia entre preguntas del mismo factId es un error/i);
});
test('case-continuity repair sends a focused context instead of duplicating evaluations and hints',async()=>{
 const first=makeItem();first.id='q1';first.activityPlan.activityId='act_1';first.activityPlan.caseFactIds=['fact_1'];first.scenario='Caso base: 12 registros de espera.';
 first.hints=['Revisa el registro.'];
 const second=makeItem();second.id='q2';second.activityPlan.activityId='act_2';second.activityPlan.caseFactIds=['fact_1'];second.scenario='Caso base: 9 registros de espera.';
 second.hints=['Revisa el conteo registrado.','Compara el dato con el caso.'];second.expectedAnswerRegexes=['12\\s+casos'];
 second.assessmentSpec.requirements[0].description='Usa el conteo canónico.';
 const ledger=[{id:'fact_1',statement:'Se registraron 12 casos de espera.',provenance:'SYSTEM_RECORD',epistemicStatus:'MEASUREMENT',introducedInPhase:1}];
 const value={objective:'Comparar necesidades del caso.',caseLedgerVersion:1,caseFactLedger:ledger,phases:[{name:'Base',items:[first]},{name:'Aplicación',items:[second]}]};
 let reviews=0,repairContent;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{caseAnchor:'Caso base con un registro común de espera.',caseFactLedger:ledger},maxRepairs:1,
  run:async(stage,unit,prompt)=>{
   if(stage==='PEDAGOGICAL_REPAIR'){
    const request=JSON.parse(prompt.userPrompt);repairContent=request.content;
    return {patches:[
      {path:'phases[1].items[0].scenario',value:'Caso base: 12 registros de espera.'},
      {path:'phases[1].items[0].expectedAnswerRegexes',value:['12\\s+registros']},
      {path:'phases[1].items[0].hints',value:['Revisa el conteo canónico.']}
    ]};
   }
   reviews++;
   const request=JSON.parse(prompt.userPrompt);assert.match(request.caseContinuity,/estado epistémico/i);assert.match(request.caseContinuity,/BLOCKER CASE_DISCONTINUITY/);
   if(reviews===1)return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'CASE_DISCONTINUITY',path:'phases[1].items[0].scenario',
    quote:'9 registros de espera',message:'El conteo cambió sin anunciar una actualización.',suggestedAction:'Conserva el conteo canónico.'}]};
   return {status:'PASS',issues:[]};
  }});
 assert.equal(result.issues.length,0);assert.match(result.value.phases[1].items[0].scenario,/12 registros/);
 assert.deepEqual(result.value.phases[1].items[0].expectedAnswerRegexes,['12\\s+registros']);
 assert.deepEqual(result.value.phases[1].items[0].hints,['Revisa el conteo canónico.']);
 assert.equal(repairContent.caseAnchor,'Caso base con un registro común de espera.');
 assert.deepEqual(repairContent.caseFactLedger,ledger);assert.deepEqual(repairContent.phases[1].items[0].activityPlan.caseFactIds,['fact_1']);
 assert.deepEqual(repairContent.phases.map(p=>p.items.map(i=>i.activityId)),[['act_1'],['act_2']]);
 assert.deepEqual(repairContent.phases[1].items[0].hints,second.hints,'la reparación de continuidad inspecciona las pistas de la pregunta afectada');
 assert.deepEqual(repairContent.phases[1].items[0].expectedAnswerRegexes,second.expectedAnswerRegexes);
 assert.deepEqual(repairContent.phases[1].items[0].assessmentSpec.requirements[0].description,'Usa el conteo canónico.');
 assert.equal(repairContent.phases[0].items[0].hints,undefined,'las pistas de preguntas no afectadas no inflan el contexto');
});
test('a no-op plan repair is reported after one LLM repair instead of repeating the same invalid artifact',async()=>{
 const value={phasePlan:[{name:'Cierre',itemCount:1,activities:[{activityId:'act_1',evidenceUnits:[{id:'ev_1',description:'Producto local'}],
   prerequisiteActivityIds:[],preparation:{contextActivityIds:['act_missing']},scoringComponents:[{id:'part_1',evidenceIds:['ev_missing']}]}]}]};
 let repairs=0;
 await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value,context:{},maxRepairs:3,validate:()=>['Referencias de evidencia/prerrequisitos inválidas.'],run:async(stage)=>{
   if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return structuredClone(value)};
   throw new Error('No se llama al revisor cuando hay bloqueos estructurales.');
 }}),error=>error.code==='AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS');
 assert.equal(repairs,1);assert.deepEqual(value.phasePlan[0].activities[0].preparation.contextActivityIds,['act_missing']);
});
test('explicit teacher demand schedules are enforced on the plan before rubric or question generation',async()=>{
 const instruction='Progresión: reconoce señales del caso; agrupa necesidades. No exijas evidencia ni justificación en todas las preguntas. Justifica una decisión solo en la actividad de transferencia.';
 const schedule=extractExplicitDemandSchedule(instruction);
 assert.ok(schedule.some(rule=>rule.dimension==='justification'&&rule.mode==='ONLY_AT_LOCATION'&&rule.location==='TRANSFER'));
 assert.ok(schedule.some(rule=>rule.dimension==='justification'&&rule.coLocateWithDecision===false),'phase location alone does not require decision and justification in one item');
 assert.ok(schedule.some(rule=>rule.dimension==='support'&&rule.mode==='NOT_EVERY_ACTIVITY'));
 const activity=(id,role,demand)=>({activityId:id,role,purpose:'Avanzar en una operación concreta.',cognitiveOperation:'Analizar',responseDemand:{justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED',...demand}});
 const design={objective:'Aprender por pasos.',phasePlan:[
  {name:'Base',difficultyBand:'FOUNDATION',activities:[activity('act_1','FOUNDATION',{justification:'REQUIRED',support:'REQUIRED'})]},
  {name:'Transferencia',difficultyBand:'TRANSFER',activities:[activity('act_2','TRANSFER',{justification:'NOT_REQUIRED',support:'REQUIRED'}),activity('act_3','TRANSFER',{justification:'REQUIRED',support:'REQUIRED'})]}
 ]};
 design.phasePlan[1].activities[0].responseDemand.product='Elegir la necesidad prioritaria del caso.';
 design.phasePlan[1].activities[1].responseDemand.product='Presentar la oportunidad seleccionada.';
 const invalid=validateExplicitDemandSchedule(design,schedule);
 assert.ok(invalid.some(issue=>issue.includes('reserva justification para transferencia')));
 assert.ok(invalid.some(issue=>issue.includes('support no debe ser obligatoria en todas')));
 const corrected=structuredClone(design);corrected.phasePlan[0].activities[0].responseDemand.justification='NOT_REQUIRED';corrected.phasePlan[0].activities[0].responseDemand.support='NOT_REQUIRED';
 corrected.phasePlan[1].activities[0].responseDemand.justification='REQUIRED';corrected.phasePlan[1].activities[0].responseDemand.support='REQUIRED';
 corrected.phasePlan[1].activities[1].responseDemand.justification='NOT_REQUIRED';
 let repairs=0,reviewed=false,repairPrompt;
 const result=await ensurePedagogicalQuality({mode:'PLAN',value:design,context:{instruction,explicitDemandSchedule:schedule},normalize:value=>value,
  validate:value=>validateExplicitDemandSchedule(value,schedule),run:async(stage,_unit,prompt)=>{
   if(stage==='PEDAGOGICAL_REPAIR'){repairs++;repairPrompt=JSON.parse(prompt.userPrompt);return corrected;}
   if(stage==='DESIGN_REVIEW'){reviewed=true;return {status:'PASS',issues:[]};}
   throw new Error(`Unexpected stage ${stage}`);
  }});
 assert.equal(repairs,1);assert.equal(reviewed,true);assert.equal(result.repaired,true);
 assert.deepEqual(validateExplicitDemandSchedule(result.value,schedule),[]);
 assert.ok(repairPrompt.repairGuidance.some(rule=>rule.includes('justification')&&rule.includes('TRANSFER')));
 assert.deepEqual(validateExplicitDemandSchedule(corrected,schedule),[],'a rule that forbids demanding support in every question allows it in a subset');
});
test('explicit same-activity wording co-locates a decision and its justification',()=>{
 const schedule=extractExplicitDemandSchedule('Justifica una decisión solo en la misma actividad de transferencia.');
 assert.ok(schedule.some(rule=>rule.dimension==='justification'&&rule.location==='TRANSFER'&&rule.coLocateWithDecision===true));
 const design={phasePlan:[
  {name:'Base',difficultyBand:'FOUNDATION',activities:[{activityId:'act_1',role:'FOUNDATION',purpose:'Identificar señales',cognitiveOperation:'Reconocer',responseDemand:{product:'REQUIRED',justification:'NOT_REQUIRED'}}]},
  {name:'Transferencia',difficultyBand:'TRANSFER',activities:[
   {activityId:'act_2',role:'TRANSFER',purpose:'Priorizar una oportunidad',cognitiveOperation:'Elegir',responseDemand:{product:'REQUIRED',justification:'NOT_REQUIRED'}},
   {activityId:'act_3',role:'TRANSFER',purpose:'Justificar la elección',cognitiveOperation:'Justificar',responseDemand:{product:'REQUIRED',justification:'REQUIRED'}}
  ]}
 ]};
 assert.ok(validateExplicitDemandSchedule(design,schedule).some(issue=>issue.includes('vincula la decisión con su justificación')));
 design.phasePlan[1].activities[0].purpose='Elegir y justificar en la misma actividad la oportunidad prioritaria con un dato del caso.';
 design.phasePlan[1].activities[0].responseDemand.justification='REQUIRED';
 assert.deepEqual(validateExplicitDemandSchedule(design,schedule),[]);
});
test('explicit final-question wording is narrower than transfer-phase wording',()=>{
 const schedule=extractExplicitDemandSchedule('Justifica una decisión solo en la última pregunta del taller, que ocurre en transferencia.');
 assert.ok(schedule.some(rule=>rule.dimension==='justification'&&rule.location==='FINAL_ACTIVITY'&&rule.coLocateWithDecision===false));
});
test('concrete plan conflicts reported as WARN are repaired before downstream generation',async()=>{
 for(const code of ['DEMAND_CONFLICT','HIDDEN_REQUIREMENT']){
  let repairs=0,reviews=0;
  const instruction='La demanda requerida debe quedar para el cierre.';
  const out=await ensurePedagogicalQuality({mode:'PLAN',value:{objective:'Identifica y justifica todo al inicio.',phasePlan:[]},context:{instruction},run:async(stage)=>{
   if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return {objective:'Identifica un dato al inicio.',phasePlan:[]};}
   reviews++;return reviews===1?{status:'NEEDS_REVIEW',issues:[{severity:'WARN',code,concern:'CURRENT_PLAN_CONTRADICTION',basis:'CURRENT_PLAN_CONTRADICTION',evidenceRefs:[{source:'INSTRUCTION',path:'instruction',quote:'La demanda requerida debe quedar para el cierre.'}],path:'objective',quote:'justifica',message:'La demanda se adelanta.',suggestedAction:'Distribuirla al cierre.'}]}:{status:'PASS',issues:[]};
  }});
  assert.equal(repairs,1,code);assert.equal(out.repaired,true,code);
 }
});
test('a hidden scoring requirement in a workshop is repaired before accepting the candidate',async()=>{
 const item=makeItem();item.assessmentSpec.requirements[0].description='Cita textualmente dos síntomas del caso.';
 const value={phases:[{items:[item]}]};let reviews=0,repairs=0;
 const out=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async(stage)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairs++;
   return [{path:'phases[0].items[0].question',value:'Identifica los dos síntomas del caso y nombra ambos.'}];
  }
  reviews++;
  return reviews===1?{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'HIDDEN_REQUIREMENT',path:'phases[0].items[0].question',quote:'Identifica dos síntomas del problema.',message:'El requisito calificado exige cita literal para acreditar, pero la consigna no la pide; una respuesta semánticamente correcta podría perder puntos.',suggestedAction:'Aclarar si se exige literalidad o aceptar paráfrasis.'}]}:{status:'PASS',issues:[]};
 }});
 assert.equal(repairs,1);assert.equal(reviews,2);assert.equal(out.repaired,true);
 assert.match(out.value.phases[0].items[0].question,/nombra ambos/i);
});
test('a workshop repair synchronizes every linked representation when justification is optional',async()=>{
 const item=makeItem();
 item.question='Clasifica cada parte y da una breve razón para cada clasificación.';
 item.expectedSolution='Clasifica los datos y explica brevemente cada decisión.';
 item.explanation='Se valora la clasificación y la razón que la acompaña.';
 item.hints=['Primero clasifica cada parte. Después explica brevemente por qué.'];
 item.assessmentSpec.requirements[0].description='Clasifica los dos síntomas y justifica brevemente cada clasificación.';
 item.activityPlan.responseDemand.justification='OPTIONAL';
 item.expectedAnswerRegexes=['private-answer-key'];
 const value={pedagogicalDesignVersion:2,phases:[{items:[item]}]};let reviewCount=0;let repairGuidance=[];let repairPayload;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{},run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairPayload=JSON.parse(prompt.userPrompt);repairGuidance=repairPayload.repairGuidance;
   return {patches:[
    {path:'phases[0].items[0].question',value:'Clasifica los dos datos del caso.'},
    {path:'phases[0].items[0].expectedSolution',value:'Separa los dos datos según sean síntomas observables.'},
    {path:'phases[0].items[0].explanation',value:'La clasificación es suficiente para esta actividad.'},
    {path:'phases[0].items[0].hints',value:['Compara qué describe cada dato.']},
    {path:'phases[0].items[0].assessmentSpec.requirements[0].description',value:'Identifica y clasifica los dos síntomas presentes.'}
   ]};
  }
  reviewCount++;
  return reviewCount===1?{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',path:'phases[0].items[0].question',quote:item.question,evidenceRefs:[{source:'WORKSHOP',path:'phases[0].items[0].activityPlan.responseDemand.justification',quote:'OPTIONAL'}],message:'La consigna solicita dar una razón aunque el plan no exige justificación.',suggestedAction:'Retirar la petición de razón y alinear el descriptor.'}]}:{status:'PASS',issues:[]};
 }});
 const repaired=result.value.phases[0].items[0];
 assert.equal(repaired.activityPlan.responseDemand.justification,'OPTIONAL');
 for(const field of ['question','expectedSolution','explanation','hints'])assert.doesNotMatch(JSON.stringify(repaired[field]),/raz[oó]n|justific|por qu[eé]/i,field);
 assert.doesNotMatch(repaired.assessmentSpec.requirements[0].description,/raz[oó]n|justific|por qu[eé]/i);
 assert.ok(repairGuidance.some(text=>/assessmentSpec\.requirements/.test(text)));
 assert.ok(repairGuidance.some(text=>/responseDemand\.justification/.test(text)));
 assert.doesNotMatch(JSON.stringify(repairPayload.content),/private-answer-key/);
 assert.match(repairPayload.assessmentContract,/expectedAnswerRegexes/);
 assert.equal(result.repaired,true);
});
test('a stylistic or uncertain HIDDEN_REQUIREMENT warning is not promoted into an automatic blocker',async()=>{
 const value={phases:[{items:[makeItem()]}]};let repairs=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{},run:async stage=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return {patches:[{path:'phases[0].items[0].question',value:'Otra redacción.'}]};}
  return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'HIDDEN_REQUIREMENT',path:'phases[0].items[0].question',quote:'Identifica dos síntomas',
   message:'La frase puede inducir una paráfrasis interpretativa y es algo ambigua sobre si se permite reformular.',suggestedAction:'Aclarar la redacción si el docente lo considera necesario.'}]};
 }});
 assert.equal(repairs,0);assert.equal(result.issues[0].severity,'WARN');
 assert.equal(result.value.phases[0].items[0].question,value.phases[0].items[0].question);
});
test('a reviewer cannot call proportionality hidden when the question states it with its risk factors',async()=>{
 const item=makeItem();item.question='Para R1 (probabilidad muy alta e impacto alto), elige una respuesta proporcional y justifica brevemente.';
 const value={phases:[{items:[item]}]};let repairs=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{},run:async stage=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return {patches:[]};}
  return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'HIDDEN_REQUIREMENT',path:'phases[0].items[0].question',quote:'elige una respuesta proporcional',
   message:'El descriptor pide proporcionalidad, pero la pregunta solo pide elegir una opción.',suggestedAction:'Comunicar la proporcionalidad.'}]};
 }});
 assert.equal(repairs,0);assert.equal(result.issues.length,0);
});
test('a reviewer cannot claim response alternatives are missing when the question lists them explicitly',async()=>{
 const item=makeItem();item.question='Elige una respuesta proporcional (mitigación o contingencia) para el riesgo y justifica brevemente.';
 const value={phases:[{items:[item]}]};let repairs=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{},run:async stage=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return {patches:[]};}
  return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'HIDDEN_REQUIREMENT',path:'phases[0].items[0].question',quote:'Elige una respuesta proporcional (mitigación o contingencia)',
   message:'La consigna no presenta alternativas concretas entre las que elegir.',suggestedAction:'Incluye opciones.'}]};
 }});
 assert.equal(repairs,0);assert.equal(result.issues.length,0);
});
test('hidden-requirement warnings outside the editable repair scope do not become blockers',async()=>{
 const value={phases:[{items:[makeItem()]}]};let repairs=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'RUBRIC',context:{},run:async(stage)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return {patches:[{path:'rubricCriteria',value:[]}]};}
  return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'HIDDEN_REQUIREMENT',path:'phases[0].items[0].question',quote:'Identifica dos síntomas',message:'El requisito excede la consigna.',suggestedAction:'Alinear el requisito.'}]};
 }});
 assert.equal(result.repaired,false);assert.equal(repairs,0);assert.equal(result.issues[0].severity,'WARN');
});
test('stage contracts reject legacy workshop-shaped output during DESIGN and normalize either patch envelope',()=>{
 const design={phasePlan:[{name:'Inicio',itemCount:1,activities:[]}]};
 assert.deepEqual(normalizeAuthoringStageOutput({reply:JSON.stringify({design})},'design','DESIGN'),design);
 assert.throws(()=>normalizeAuthoringStageOutput({reply:{title:'Taller viejo',phases:[]}},'design','DESIGN'),e=>e.code==='AUTHORING_STAGE_SCHEMA_INVALID'&&e.stage==='DESIGN');
 assert.deepEqual(normalizeAuthoringStageOutput({design},'design','PEDAGOGICAL_REPAIR'),design,
  'la reparación de un plan requiere el envelope design y el plan completo');
 assert.throws(()=>normalizeAuthoringStageOutput({evaluation:{suggestedScore:4}},'design','PEDAGOGICAL_REPAIR'),
  e=>e.code==='AUTHORING_STAGE_SCHEMA_INVALID'&&e.stage==='PEDAGOGICAL_REPAIR',
  'una respuesta de otra etapa no puede convertirse en candidato');
 assert.throws(()=>normalizeAuthoringStageOutput({design:{phasePlan:[]}},'design','PEDAGOGICAL_REPAIR'),
  e=>e.code==='AUTHORING_STAGE_SCHEMA_INVALID'&&e.stage==='PEDAGOGICAL_REPAIR',
  'una reparación sin actividades debe fallar cerrada');
 assert.deepEqual(normalizeAuthoringStageOutput({reply:JSON.stringify({patches:[{path:'phases[0].items[0].question',value:'Nueva pregunta'}]})},'patches','PEDAGOGICAL_REPAIR'),[{path:'phases[0].items[0].question',value:'Nueva pregunta'}]);
 assert.deepEqual(normalizeAuthoringStageOutput([{path:'phases[0].items[0].question',value:'Nueva pregunta'}],'patches','PEDAGOGICAL_REPAIR'),[{path:'phases[0].items[0].question',value:'Nueva pregunta'}]);
});
test('a valid complete-workshop patch crosses review, normalization and application without changing scoring',async()=>{
 const value={pedagogicalDesignVersion:2,phases:[{items:[{...makeItem(),question:'Identifica y justifica el problema.',maxPoints:10}]}]};
 const beforeScoring=JSON.stringify(value.phases.map(p=>p.items.map(i=>({id:i.id,maxPoints:i.maxPoints,assessmentSpec:i.assessmentSpec}))));let reviews=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{},run:async(stage)=>{
   if(stage==='COHERENCE_REVIEW'){
    reviews++;return reviews===1?{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'OVERLOAD',path:'phases[0].items[0].question',quote:'Identifica y justifica',message:'La actividad acumula dos demandas.',suggestedAction:'Conservar solo el producto principal.'}]}:{status:'PASS',issues:[]};
   }
   return [{path:'phases[0].items[0].question',value:'Identifica dos síntomas del caso.'}];
 }});
 assert.equal(result.repaired,true);assert.equal(result.value.phases[0].items[0].question,'Identifica dos síntomas del caso.');
 assert.equal(JSON.stringify(result.value.phases.map(p=>p.items.map(i=>({id:i.id,maxPoints:i.maxPoints,assessmentSpec:i.assessmentSpec})))),beforeScoring);
});
test('coherence review retry receives the rejected observation and exact source paths',async()=>{
 const value={objective:'Reconocer síntomas observables.',phases:[{items:[makeItem()]}]};let calls=0;let retryPayload;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async(_stage,_unit,prompt)=>{
  calls++;const payload=JSON.parse(prompt.userPrompt);
  if(calls===1)return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'STYLE',path:'phases[0].items[0].question',quote:'texto inexistente',message:'La frase es extensa.',suggestedAction:'Revisar.'}]};
  retryPayload=payload;
  return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'STYLE',path:'phases[0].items[0].question',quote:'Identifica dos síntomas',message:'La consigna podría simplificarse.',suggestedAction:'Acortar la consigna.'}]};
 }});
 assert.equal(calls,2);assert.equal(result.issues.length,1);
 assert.ok(retryPayload.citationRules.validSources.some(source=>source.sourceId===sourceIdForPath(retryPayload,'phases[0].items[0].question')));
 assert.equal(retryPayload.citationRules.rejectedReview.issues[0].quoteCharacters,'texto inexistente'.length);
 assert.equal(Object.hasOwn(retryPayload.citationRules.rejectedReview.issues[0],'quote'),false);
 assert.match(retryPayload.citationRules.instruction,/Cita el texto exacto/i);
});
test('effective assessment context is read-only and does not invent a per-requirement product path',()=>{
 const item=makeItem();item.activityPlan.responseDemand.justification='REQUIRED';item.assessmentSpec.requirements[0].demandRole='JUSTIFICATION';
 const content=pedagogicalReviewContent({assessmentDefaults:{behavior:{evidencePolicy:'NONE'}},phases:[{items:[item]}]});
 const projected=content.phases[0].items[0];
 assert.equal(projected.effectiveAssessmentPolicies[0].demandRole,'JUSTIFICATION');
 assert.equal(projected.effectiveAssessmentPolicies[0].settings.evidencePolicy,'NONE');
 assert.equal('responseDemand' in projected.effectiveAssessmentPolicies[0],false);
 assert.equal(projected.assessmentSpec.requirements[0].description,item.assessmentSpec.requirements[0].description);
});
test('C02 workshop review compares planned preparation, student-facing scenario and private answer',async()=>{
 const item=makeItem();
 item.activityPlan.preparation.support='Revisa primero qué información está dada y qué relación debes identificar.';
 item.scenario='Orientación previa: separa los datos del problema de la relación que buscas.\n\nCaso: una función describe la variación observada.';
 item.expectedSolution='La relación es lineal y su pendiente es constante.';
 const value={objective:'Reconocer relaciones a partir de datos.',phases:[{items:[item]}]};let prompt;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{instruction:'Incluye una orientación antes de la consigna.'},run:async(stage,_unit,request)=>{
  assert.equal(stage,'COHERENCE_REVIEW');prompt=request;return {status:'PASS',issues:[]};
 }});
 assert.equal(result.repaired,false);assert.deepEqual(result.issues,[]);
 const payload=JSON.parse(prompt.userPrompt),reviewed=payload.content.phases[0].items[0];
 assert.equal(reviewed.activityPlan.preparation.support,item.activityPlan.preparation.support);
 assert.equal(reviewed.scenario,item.scenario);assert.equal(reviewed.expectedSolution,item.expectedSolution);
 assert.equal(payload.context.instruction,'Incluye una orientación antes de la consigna.');
 assert.match(prompt.systemPrompt,/scenario/);
 assert.match(prompt.systemPrompt,/preparation\.support/);
 assert.match(prompt.systemPrompt,/PREPARATION_NOT_MATERIALIZED/);
 assert.match(prompt.systemPrompt,/una promesa futura no materializa sus datos/i);
});
// Controlled reviewer classifications test transport/repair safety, not semantic
// correctness of a historical C07 judgement. Expected codes/severities are unchanged.
function preparationEvidence(item,code='PREPARATION_REVEALS_ANSWER'){
 const missing=code==='PREPARATION_NOT_MATERIALIZED',root='phases[0].items[0]';
 return {preparation:{kind:missing?'MISSING':'EXPOSURE',supportKind:missing?'RESOURCE':'TARGET_SOLUTION',relation:missing?'BACKGROUND':'ASSESSED_PRODUCT',action:missing?'MATERIALIZE':'REMOVE_EXPOSURE'},
 evidenceRefs:[{source:'WORKSHOP',path:root+'.question',quote:item.question},{source:'WORKSHOP',path:root+(missing?'.activityPlan.preparation.support':'.expectedSolution'),quote:missing?item.activityPlan.preparation.support:item.expectedSolution},
 ...(!missing&&item.assessmentSpec?.requirements?.length?[{source:'WORKSHOP',path:root+'.assessmentSpec.requirements[0].description',quote:item.assessmentSpec.requirements[0].description}]:[])]};
}
test('C02 missing or answer-revealing preparation is repaired only in public scenario',async()=>{
 const cases=[
  {code:'PREPARATION_NOT_MATERIALIZED',scenario:'El docente presentará una guía antes del ejercicio.',quote:'El docente presentará una guía',replacement:'Orientación previa: identifica primero los datos que conoces y la relación que debes analizar.'},
  {code:'PREPARATION_REVEALS_ANSWER',scenario:'Orientación previa: la respuesta es 42. Resuelve la operación indicada.',quote:'la respuesta es 42',replacement:'Orientación previa: observa cómo se relacionan los factores antes de calcular.'}
 ];
 for(const sample of cases){
  const item=makeItem();item.question='Determina el resultado de la operación.';item.expectedSolution='42';
  item.hints=['Identifica los datos del enunciado.'];
  item.assessmentSpec.supportHints=[{id:'scenario_hint',level:1,strategy:'GUIDED_QUESTION',status:'DRAFT',text:item.hints[0]}];
  item.activityPlan.preparation.support='Activa una estrategia pertinente antes de resolver y conserva la respuesta para el estudiante.';
  item.scenario=sample.scenario;
  const value={objective:'Resolver una operación y explicar el método.',phases:[{items:[item]}]};let reviewCalls=0,repairPayload;
  const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{instruction:'Presenta una orientación breve antes de la consigna.'},run:async(stage,_unit,prompt)=>{
   if(stage==='COHERENCE_REVIEW'){
    reviewCalls++;
    if(reviewCalls===1)return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',...preparationEvidence(item,sample.code),code:sample.code,path:'phases[0].items[0].scenario',quote:sample.quote,
     message:sample.code==='PREPARATION_NOT_MATERIALIZED'?'La intención de preparación no se convirtió en una orientación para el estudiante.':'El escenario revela la respuesta que se solicita.',
     suggestedAction:sample.code==='PREPARATION_NOT_MATERIALIZED'?'Materializar la ayuda planificada.':'Retirar la solución expuesta.'}]};
    return {status:'PASS',issues:[]};
   }
   assert.equal(stage,'PEDAGOGICAL_REPAIR');repairPayload=JSON.parse(prompt.userPrompt);
   return [{path:'phases[0].items[0].scenario',value:sample.replacement}];
  }});
  const repaired=result.value.phases[0].items[0];
  assert.equal(result.repaired,true,sample.code);assert.equal(result.issues.length,0,sample.code);
  assert.equal(reviewCalls,2,sample.code);assert.equal(repaired.scenario,sample.replacement,sample.code);
  assert.equal(repaired.expectedSolution,'42',sample.code);assert.equal(repaired.question,item.question,sample.code);
  assert.equal(repaired.activityPlan.preparation.support,item.activityPlan.preparation.support,sample.code);
  assert.deepEqual(repaired.hints,item.hints,sample.code);assert.deepEqual(repaired.assessmentSpec.supportHints,item.assessmentSpec.supportHints,sample.code);
  assert.deepEqual(repaired.activityPlan.evidenceUnits,item.activityPlan.evidenceUnits,sample.code);
  assert.equal(repairPayload.content.phases[0].items[0].activityPlan.preparation.support,item.activityPlan.preparation.support,sample.code);
  assert.match(repairPayload.repairGuidance.join('\n'),/Cambia únicamente la fuente afectada/i,sample.code);
  assert.match(repairPayload.repairGuidance.join('\n'),/Conserva un apoyo permitido, question, expectedSolution/i,sample.code);
 }
});
test('C08 re-reviews the applied patch and rejects stale C07 evidence citations',async()=>{
 const item=makeItem();
 const original='La derivada de x^n es n·x^(n−1).';
 const repaired='Orientación previa: identifica el exponente y recuerda que existe una regla para derivar potencias de x.';
 item.scenario=original;item.expectedSolution='3x^2';
 const value={objective:'Derivar una función monómica.',phases:[{items:[item]}]};
 let reviews=0,repairs=0,retryError='';
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{instruction:'Ofrece orientación previa sin revelar el resultado.'},run:async(stage,_unit,prompt)=>{
  const request=JSON.parse(prompt.userPrompt);
  if(stage==='COHERENCE_REVIEW'){
   reviews++;
   if(reviews===1)return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',...preparationEvidence(item),code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
    path:'phases[0].items[0].scenario',quote:original,message:'La orientación revela la regla aplicada al ejercicio.',
    evidenceRefs:[...preparationEvidence(item).evidenceRefs,{source:'WORKSHOP',path:'phases[0].items[0].scenario',quote:original}],suggestedAction:'Orienta sin revelar la regla aplicada.'}]};
   if(reviews===2){
    const reviewed=request.content.phases[0].items[0];
    assert.equal(reviewed.scenario,repaired,'la segunda revisión recibe exactamente el escenario ya parchado');
    assert.equal(reviewed.expectedSolution,'3x^2','la respuesta privada permanece disponible para revisar sin hacerse pública');
    // Variante controlada de cita obsoleta (no la cronología literal de C07): el cuerpo apunta a texto actual, pero la referencia auxiliar cita el estado anterior.
    return {status:'NEEDS_REVIEW',issues:[
     {severity:'BLOCKER',...preparationEvidence(item),code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
      path:'phases[0].items[0].scenario',quote:original,message:'La orientación conserva la regla previa al parche.',
      evidenceRefs:[...preparationEvidence(item).evidenceRefs,{source:'WORKSHOP',path:'phases[0].items[0].scenario',quote:original}],suggestedAction:'Revisa la orientación.'},
     {severity:'BLOCKER',...preparationEvidence(item),code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
      path:'phases[0].items[0].scenario',quote:'Orientación previa: identifica el exponente',message:'Una segunda referencia auxiliar sigue apuntando al texto previo.',
      evidenceRefs:[...preparationEvidence(item).evidenceRefs,{source:'WORKSHOP',path:'phases[0].items[0].scenario',quote:original}],suggestedAction:'Verifica la cita auxiliar.'}
    ]};
   }
   retryError=request.previousReviewError||'';
   assert.match(retryError,/evidence-reference-unverifiable/);
   assert.match(retryError,/quote-not-in-source/);
   assert.ok(request.citationRules.rejectedReview?.issues?.length,'el reintento identifica la cita rechazada');
   return {status:'PASS',issues:[]};
  }
  assert.equal(stage,'PEDAGOGICAL_REPAIR');repairs++;
  return {patches:[{path:'phases[0].items[0].scenario',value:repaired}]};
 }});
 assert.equal(result.repaired,true);assert.equal(reviews,3);assert.equal(repairs,1);
 assert.equal(result.value.phases[0].items[0].scenario,repaired);
 assert.equal(result.value.phases[0].items[0].expectedSolution,'3x^2');
 assert.deepEqual(result.issues,[],'la cita antigua no se conserva como defecto después de que el revisor devuelve PASS con el estado actual');
 assert.match(retryError,/citas o referencias no verificables/);
});
test('C08 keeps an answer leak blocked when the repair adds only cosmetic wording',async()=>{
 const item=makeItem();
 const original='Orientación previa: observa el ejemplo análogo: la derivada de cos(x) es −sin(x). Reconoce el patrón de cambio entre las funciones trigonométricas y escribe tu resultado.';
 item.scenario=original;item.question='Escribe la derivada de sin(x).';item.expectedSolution='cos(x)';
 const value={objective:'Derivar funciones trigonométricas básicas.',phases:[{items:[item]}]};
 let reviews=0,repairs=0;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{},maxRepairs:2,run:async(stage)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return {patches:[{path:'phases[0].items[0].scenario',value:`${original} Esta respuesta se revisará manualmente.`}]};}
  reviews++;
  return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',...preparationEvidence(item),code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
   path:'phases[0].items[0].scenario',quote:'la derivada de cos(x) es −sin(x)',message:'La orientación todavía revela una regla que conduce a la respuesta.',
   evidenceRefs:[...preparationEvidence(item).evidenceRefs,{source:'WORKSHOP',path:'phases[0].items[0].scenario',quote:'la derivada de cos(x) es −sin(x)'}],suggestedAction:'Retira la regla que anticipa el resultado.'}]};
 }}),error=>error.code==='AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS'&&error.issues?.[0]?.code==='PREPARATION_REVEALS_ANSWER');
 assert.equal(reviews,2,'la revisión vuelve a comprobar el campo reparado');
 assert.equal(repairs,1,'un defecto que persiste no consume otra llamada de reparación');
});
test('C06 answer-revealing hints are projected and repaired at the cited hint path with aliases synchronized',async()=>{
 const item=makeItem();
 const originalHints=[
  'Identifica la relación que debes usar.',
  'La respuesta solicitada es 42.',
  'Comprueba si el resultado conserva esa relación.'
 ];
 const supportHints=originalHints.map((text,index)=>({id:`hint_${index+1}`,level:index+1,strategy:'GUIDED_QUESTION',status:'DRAFT',text}));
 item.hints=[...originalHints];item.assessmentSpec.supportHints=structuredClone(supportHints);
 item.question='Calcula el resultado a partir de la relación indicada.';
 item.scenario='Usa la relación entre las cantidades y responde la pregunta.';
 item.expectedSolution='42';
 const value={objective:'Aplicar una relación matemática a los datos.',phases:[{items:[item]}]};
 const replacement='Revisa la operación aplicada y contrasta las cantidades antes de escribir el resultado.';
 let reviews=0,repairs=0,repairPayload;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{instruction:'Ofrece tres pistas graduadas sin revelar el resultado antes del intento.'},run:async(stage,_unit,prompt)=>{
  const payload=JSON.parse(prompt.userPrompt);
  if(stage==='COHERENCE_REVIEW'){
   reviews++;
   if(reviews===1)return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',...preparationEvidence(item),code:'PREPARATION_REVEALS_ANSWER',
    path:'phases[0].items[0].assessmentSpec.supportHints[1].text',quote:originalHints[1],
    message:'La pista de nivel 2 revela la respuesta antes del intento.',suggestedAction:'Reescribe solo esa pista para guiar sin dar el resultado.'}]};
   const reviewed=payload.content.phases[0].items[0];
   const replacementSource=payload.citationRules.validSources.find(source=>source.text===replacement&&source.aliasCount>0);
   assert.ok(replacementSource);
   assert.equal(reviewed.hints[1],`[alias of source: ${replacementSource.sourceId}]`);
   assert.equal(reviewed.assessmentSpec.supportHints[1].text,replacement);
   assert.equal(reviewed.scenario,item.scenario);
   return {status:'PASS',issues:[]};
  }
  assert.equal(stage,'PEDAGOGICAL_REPAIR');repairs++;repairPayload=payload;
  const projected=payload.content.phases[0].items[0];
  assert.equal(projected.hints[1],originalHints[1]);
  assert.equal(projected.assessmentSpec.supportHints[1].text,originalHints[1]);
  const guidance=payload.repairGuidance.join('\n');
  assert.match(guidance,/pista.*phases\[0\]\.items\[0\]\.assessmentSpec\.supportHints/i);
  assert.match(guidance,/Cambia únicamente el texto citado/i);
  assert.doesNotMatch(guidance,/reescribe únicamente scenario/i);
  return {patches:[{path:'phases[0].items[0].assessmentSpec.supportHints[1].text',value:replacement}]};
 }});
 const repaired=result.value.phases[0].items[0];
 assert.equal(result.repaired,true);assert.deepEqual(result.issues,[]);
 assert.equal(reviews,2);assert.equal(repairs,1);
 assert.equal(repaired.hints[1],replacement);
 assert.equal(repaired.assessmentSpec.supportHints[1].text,replacement);
 assert.equal(repaired.hints.length,3);assert.equal(repaired.assessmentSpec.supportHints.length,3);
 assert.equal(repaired.assessmentSpec.supportHints[0].id,supportHints[0].id);
 assert.equal(repaired.assessmentSpec.supportHints[1].level,supportHints[1].level);
 assert.equal(repaired.assessmentSpec.supportHints[2].text,originalHints[2]);
 assert.equal(repaired.scenario,item.scenario);assert.equal(repaired.expectedSolution,'42');
 assert.equal(repairPayload.issues[0].path,'phases[0].items[0].assessmentSpec.supportHints[1].text');
 const reverse=applyPedagogicalPatches(value,[{path:'phases[0].items[0].hints[1]',value:replacement}],'FULL',[]);
 assert.equal(reverse.phases[0].items[0].assessmentSpec.supportHints[1].text,replacement);
 assert.equal(reverse.phases[0].items[0].assessmentSpec.supportHints[1].id,supportHints[1].id);
 const wholeArray=applyPedagogicalPatches(value,[{path:'phases[0].items[0].hints',value:[originalHints[0],replacement,originalHints[2]]}],'FULL',[]);
 assert.equal(wholeArray.phases[0].items[0].assessmentSpec.supportHints[1].text,replacement);
 assert.equal(wholeArray.phases[0].items[0].assessmentSpec.supportHints[1].level,supportHints[1].level);
 const structuredArray=applyPedagogicalPatches(value,[{path:'phases[0].items[0].assessmentSpec.supportHints',value:supportHints.map((hint,index)=>({...hint,text:index===1?replacement:hint.text}))}],'FULL',[]);
 assert.equal(structuredArray.phases[0].items[0].hints[1],replacement);
 assert.equal(structuredArray.phases[0].items[0].assessmentSpec.supportHints[1].id,supportHints[1].id);
 const inconsistent=structuredClone(value);inconsistent.phases[0].items[0].assessmentSpec.supportHints.pop();
 assert.throws(()=>applyPedagogicalPatches(inconsistent,[{path:'phases[0].items[0].hints[1]',value:replacement}],'FULL',[]),{code:'AUTHORING_HINT_ALIAS_MISMATCH'});
});
test('reviewer cannot cite a derived effective-policy path or send a patch to it',async()=>{
 const value={phases:[{items:[makeItem()]}]};let calls=0;let retryPayload;
 const out=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async(_stage,_unit,prompt)=>{
  calls++;const payload=JSON.parse(prompt.userPrompt);
  if(calls===1)return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',path:'phases[0].items[0].effectiveAssessmentPolicies[0].settings.evidencePolicy',quote:'NONE',message:'Ruta calculada.',suggestedAction:'Cambiarla.'}]};
  retryPayload=payload;
  return {status:'PASS',issues:[]};
 }});
 assert.equal(out.repaired,false);assert.equal(calls,2);
 assert.ok(!retryPayload.citationRules.validSources.some(source=>source.sourceId===sourceIdForPath(retryPayload,'phases[0].items[0].effectiveAssessmentPolicies[0].settings.evidencePolicy')));
 assert.match(retryPayload.citationRules.instruction,/repairable=true/i);
});
test('coherence review rejects enum-substring citations and fabricated component ids',async()=>{
 const item=makeItem();item.activityPlan.responseDemand.justification='NOT_REQUIRED';
 const value={phases:[{items:[item]}]};let calls=0,retryPayload;
 const out=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async(_stage,_unit,prompt)=>{
  calls++;
  if(calls===1)return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',path:'phases[0].items[0].activityPlan.responseDemand.justification',quote:'REQUIRED',message:'Hay un componente sc_not_in_draft que obliga a justificar.',suggestedAction:'Cambiar sc_not_in_draft.'}]};
  retryPayload=JSON.parse(prompt.userPrompt);
  return {status:'PASS',issues:[]};
 }});
 assert.equal(calls,2);assert.equal(out.repaired,false);
 assert.equal(retryPayload.citationRules.rejectedReview.issues[0].quoteCharacters,'REQUIRED'.length);
 assert.equal(Object.hasOwn(retryPayload.citationRules.rejectedReview.issues[0],'quote'),false);
});
test('coherence review retries a blocker whose own text says no defect exists',async()=>{
 const value={phases:[{items:[makeItem()]}]};let calls=0,retryPayload;
 const out=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async(_stage,_unit,prompt)=>{
  calls++;
  if(calls===1)return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'HIDDEN_REQUIREMENT',path:'phases[0].items[0].assessmentSpec.requirements[0].description',quote:'Identifica los dos síntomas presentes.',message:'No hay requisito oculto; la consigna y el criterio son coherentes.',suggestedAction:'Sin acción.'}]};
  retryPayload=JSON.parse(prompt.userPrompt);
  return {status:'PASS',issues:[]};
 }});
 assert.equal(calls,2);assert.equal(out.repaired,false);
 assert.equal(retryPayload.citationRules.rejectedReview.issues[0].code,'HIDDEN_REQUIREMENT');
});
test('a separately assessed product and justification is not rejected as a demand conflict',async()=>{
 const item=makeItem();item.activityPlan.responseDemand.justification='REQUIRED';
 item.assessmentSpec.requirements[0].demandRole='JUSTIFICATION';
 item.activityPlan.scoringComponents=[{id:'reason',demandRole:'JUSTIFICATION'}];
 const value={pedagogicalDesignVersion:2,phases:[{items:[item]}]};let repairs=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{},run:async(stage)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return [];}
  return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',path:'phases[0].items[0].activityPlan.responseDemand.product',
    quote:'Identificar dos síntomas del caso.',message:'La pregunta también pide justificar, pero JUSTIFICATION ya está declarada y evaluada por separado; no hay contradicción de fondo.',suggestedAction:'Mantener separados PRODUCT y JUSTIFICATION.'}]};
 }});
 assert.equal(result.repaired,false);assert.equal(repairs,0);assert.deepEqual(result.issues,[]);
});
test('a case-based product does not imply a separately articulated justification',async()=>{
 const item=makeItem();item.question='Identifica una necesidad a partir de una señal observable del caso.';
 item.activityPlan.responseDemand.product='Identificar una necesidad a partir de una señal explícita.';
 item.activityPlan.evidenceUnits[0].description='Necesidad identificada a partir de una señal observable.';
 const value={phases:[{items:[item]}]};let repairs=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async(stage)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return []}
  return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',path:'phases[0].items[0].question',quote:item.question,evidenceRefs:[{source:'WORKSHOP',path:'phases[0].items[0].activityPlan.responseDemand.justification',quote:'NOT_REQUIRED'}],message:'La necesidad se identifica a partir de la señal y esa relación sería una explicación del porqué.',suggestedAction:'Exigir que se explique la señal.'}]};
 }});
 assert.equal(result.repaired,false);assert.equal(repairs,0);assert.deepEqual(result.issues,[]);
});
test('P11-05 protected demand context cannot hide a defect in another item or a required reason',async()=>{
 for(const otherItem of [false,true]){
  const item=makeItem();item.question=otherItem?'Identifica una necesidad a partir de una señal del caso.':'Identifica una necesidad y justifica tu elección.';
  if(!otherItem)item.activityPlan.responseDemand.justification='REQUIRED';
  const value={phases:[{items:[item,{...makeItem(),id:'q2'}]}]};let repairs=0,reviews=0;
  await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async(stage)=>{
   if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return {patches:[]};}
   reviews++;return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',path:'phases[0].items[0].question',quote:item.question,
    evidenceRefs:[{source:'WORKSHOP',path:`phases[0].items[${otherItem?1:0}].activityPlan.responseDemand.justification`,quote:otherItem?'NOT_REQUIRED':'REQUIRED'}],
    message:'La consigna exige una dimensión incoherente con su producto.',suggestedAction:'Revisar el texto local sin alterar la demanda.'}]};
  }}),error=>error.code==='AUTHORING_PEDAGOGICAL_REPAIR_UNAVAILABLE');
  assert.equal(repairs,1);assert.equal(reviews,1);
 }
});

test('P11-05 protected enums remain invalid repair targets under sourceId',async()=>{
 const item=makeItem();let repairs=0,reviews=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value:{phases:[{items:[item]}]},context:{},run:async(stage)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;throw Error('Protected enum must not be repaired');}
  reviews++;return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',path:'phases[0].items[0].activityPlan.responseDemand.justification',quote:'NOT_REQUIRED',message:'Cambiar la demanda protegida.',suggestedAction:'Exigir justificación.'}]};
 }});
 assert.equal(reviews,2);assert.equal(repairs,0);
 assert.equal(result.issues[0].code,'REVIEW_EVIDENCE_UNVERIFIABLE');assert.equal(result.repaired,false);
});

test('a rationale used internally to classify is not a hidden written-response requirement',async()=>{
 const item=makeItem();item.question="Clasifica el enunciado como observación o hipótesis. Escribe solo la etiqueta.";
 item.assessmentSpec.requirements[0].description="El estudiante etiqueta correctamente el enunciado como hipótesis, reconociendo que atribuye una causa no confirmada.";
 const value={phases:[{items:[item]}]};let repairs=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async stage=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return []}
  return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'HIDDEN_REQUIREMENT',path:'phases[0].items[0].assessmentSpec.requirements[0].description',
   quote:'reconociendo que atribuye una causa no confirmada',message:'La consigna debería pedir explicar la clasificación.',suggestedAction:'Pedir la razón.'}]};
 }});
 assert.equal(result.repaired,false);assert.equal(repairs,0);assert.deepEqual(result.issues,[]);
});
test('structural repair receives teacher scheduling and may align the product text without changing response demands',async()=>{
 const item=makeItem();item.activityPlan.responseDemand.product='Agrupa dos necesidades y explica el criterio.';
 const value={pedagogicalDesignVersion:2,phases:[{items:[item]}]};let repairPrompt='',reviews=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,scope:'FULL',context:{explicitDemandSchedule:[{dimension:'justification',mode:'ONLY_AT_LOCATION',location:'FINAL_ACTIVITY',source:'Solo la última pregunta justifica.'}]},
  validate:cfg=>activityDemandIssues(cfg.phases[0].items[0],false),run:async (stage,_unit,prompt)=>{
   if(stage==='PEDAGOGICAL_REPAIR'){repairPrompt=JSON.parse(prompt.userPrompt).repairGuidance?.join?.('\n')||'';return [{path:'phases[0].items[0].activityPlan.responseDemand.product',value:'Agrupación de dos necesidades relacionadas.'}]}
   reviews++;return {status:'PASS',issues:[]};
  }});
 assert.equal(reviews,1);assert.equal(result.repaired,true);
 assert.equal(result.value.phases[0].items[0].activityPlan.responseDemand.justification,'NOT_REQUIRED');
 assert.match(result.value.phases[0].items[0].activityPlan.responseDemand.product,/Agrupación de dos necesidades/);
 assert.match(repairPrompt,/reservó para su ubicación explícita|distribución explícita/i);
});
test('after a bounded retry, unsupported reviewer citations become a visible pending-review warning',async()=>{
 const value={phases:[{items:[makeItem()]}]};let calls=0,repairs=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async stage=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return []}
  calls++;return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',path:'phases[0].items[0].question',
   quote:'Esta frase no existe',message:'La pregunta incluye un requisito ajeno.',suggestedAction:'Cambiar la pregunta.'}]};
 }});
 assert.equal(calls,2);assert.equal(repairs,0);assert.equal(result.issues.length,1);
 assert.equal(result.issues[0].code,'REVIEW_EVIDENCE_UNVERIFIABLE');assert.equal(result.issues[0].severity,'WARN');
 assert.match(result.issues[0].message,/citas, rutas o referencias no pudieron verificarse/);
});
test('evidence used inside the required justification is not a separate support demand',async()=>{
 const item=makeItem();item.activityPlan.responseDemand.justification='REQUIRED';
 item.assessmentSpec.requirements[0].demandRole='JUSTIFICATION';
 item.question='Justifica la necesidad elegida explicando cómo un dato del caso la respalda.';
 const value={phases:[{items:[item]}]};let repairs=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async(stage)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return []}
  return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',path:'phases[0].items[0].question',quote:item.question,evidenceRefs:[{source:'WORKSHOP',path:'phases[0].items[0].activityPlan.responseDemand.support',quote:'NOT_REQUIRED'}],message:'La consigna menciona un dato para justificar, por tanto exige soporte adicional como producto aparte.',suggestedAction:'Añadir un componente SUPPORT.'}]};
 }});
 assert.equal(result.repaired,false);assert.equal(repairs,0);assert.deepEqual(result.issues,[]);
});
test('an unrepaired blocker fails closed with a typed error and preserves the candidate',async()=>{
 const value={objective:'Reconocer síntomas.',phases:[{items:[makeItem()]}]};let stages=0;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:1,run:async stage=>{
  stages++;
  if(stage==='PEDAGOGICAL_REPAIR')return {patches:[]};
  return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'UNPREPARED_DEMAND',path:'phases[0].items[0].question',quote:'Identifica dos síntomas',message:'La demanda supera lo preparado.',suggestedAction:'Revisar la secuencia.'}]};
 }}),error=>error.code==='AUTHORING_PEDAGOGICAL_REPAIR_UNAVAILABLE'&&error.issues?.[0]?.code==='UNPREPARED_DEMAND');
 assert.equal(stages,2);assert.equal(value.phases[0].items[0].question,'Identifica dos síntomas del problema.');
});
test('pedagogical repair preserves protected fields, points and scoring versions',()=>{
 const cfg={phases:[{items:[makeItem()]}]};
 assert.throws(()=>applyPedagogicalPatches(cfg,[{path:'phases[0].items[0].maxPoints',value:100}],'FULL',[]));
 assert.throws(()=>applyPedagogicalPatches(cfg,[{path:'phases[0].items[0].question',value:'Nueva'}],'HINTS',[]));
 assert.throws(()=>applyPedagogicalPatches(cfg,[{path:'phases[0].items[0].question',value:'Nueva'}],'FULL',['phases']));
 assert.equal(applyPedagogicalPatches(cfg,[{path:'phases[0].items[0].question',value:'Nombra los síntomas.'}],'FULL',[]).phases[0].items[0].question,'Nombra los síntomas.');
  assert.throws(()=>applyPedagogicalPatches(cfg,[{path:'phases[0].items[0].question',value:'Nueva'}],'ITEM',[],{phaseIndex:0,itemIndex:1}));
  assert.equal(applyPedagogicalPatches(cfg,[{path:'phases[0].items[0].question',value:'Nueva'}],'ITEM',[],{phaseIndex:0,itemIndex:0}).phases[0].items[0].question,'Nueva');
  assert.throws(()=>applyPedagogicalPatches(cfg,[{path:'phases[0].items[0].assessmentSpec.requirements[0].responseDemand.product',value:'No existe'}],'FULL',[]),e=>e.code==='AUTHORING_PATCH_TARGET_NOT_FOUND');
});
test('pedagogical patch sets deduplicate identical paths and reject conflicting duplicates',()=>{
 const cfg={phases:[{items:[makeItem()]}]};
 const duplicate={path:'phases[0].items[0].question',value:'Nombra los síntomas.'};
 assert.equal(applyPedagogicalPatches(cfg,[duplicate,{...duplicate}],'FULL',[]).phases[0].items[0].question,'Nombra los síntomas.');
 assert.throws(()=>applyPedagogicalPatches(cfg,[duplicate,{...duplicate,value:'Clasifica los síntomas.'}],'FULL',[]),e=>e.code==='AUTHORING_PATCH_DUPLICATE_CONFLICT');
});
test('full workshop repair may align plan wording while keeping demands, IDs and scoring locked',()=>{
 const cfg={phases:[{items:[makeItem()]}]};
 const result=applyPedagogicalPatches(cfg,[{path:'phases[0].items[0].activityPlan.evidenceUnits[0].description',value:'Dos síntomas observables.'}], 'FULL',[]);
 assert.equal(result.phases[0].items[0].activityPlan.evidenceUnits[0].description,'Dos síntomas observables.');
 assert.throws(()=>applyPedagogicalPatches(cfg,[{path:'phases[0].items[0].activityPlan.responseDemand.justification',value:'REQUIRED'}],'FULL',[]));
 assert.throws(()=>applyPedagogicalPatches(cfg,[{path:'phases[0].items[0].activityPlan.criterionIds[0]',value:'other'}],'FULL',[]));
 assert.equal(cfg.phases[0].items[0].activityPlan.evidenceUnits[0].description,'Dos síntomas identificados');
});
test('full or rubric repair may align rubric text without changing criterion identity or weight',()=>{
 const cfg={rubricCriteria:[{id:'crit-1',name:'Criterio inicial',weight:100,desc:'Descriptor inicial.'}],phases:[{items:[makeItem()]}]};
 const result=applyPedagogicalPatches(cfg,[{path:'rubricCriteria',value:[{id:'crit-1',name:'Criterio alineado',weight:100,desc:'Descriptor alineado con la consigna.'}]}],'FULL',[]);
 assert.equal(result.rubricCriteria[0].desc,'Descriptor alineado con la consigna.');
 assert.throws(()=>applyPedagogicalPatches(cfg,[{path:'rubricCriteria',value:[{id:'crit-1',name:'Criterio alineado',weight:90,desc:'Descriptor.'}]}],'FULL',[]),/reponderar criterios/);
 assert.throws(()=>applyPedagogicalPatches(cfg,[{path:'rubricCriteria',value:[{id:'crit-2',name:'Otro',weight:100,desc:'Descriptor.'}]}],'RUBRIC',[]),/reponderar criterios/);
});
