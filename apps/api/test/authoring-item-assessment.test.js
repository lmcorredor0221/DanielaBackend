import test from 'node:test';
import { decodeAssessmentResponse, unwrapAssessmentSpec } from '../dist/application/authoring/item-assessment.service.js';
import assert from 'node:assert/strict';
import { ItemAssessmentSpecSchema, ItemAssessmentSpecV3Schema, ItemAssessmentSpecV4Schema } from '@plataforma/contracts';
import { activityScoringAlignmentIssues, componentBandIssues, normalizeAssessmentSpec, normalizeAssessmentSpecForV3 } from '../dist/application/authoring/item-assessment.service.js';

test('assessment envelopes are unwrapped without discarding ambiguous provider content',()=>{
 const spec={version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[{id:'r1',criterionId:'c1',label:'Identificación',description:'Nombra el dato solicitado.',kind:'CONTENT'}],options:['Una alternativa suficientemente larga para expresar una idea completa.']};
 assert.deepEqual(unwrapAssessmentSpec({format:spec}),spec);
 assert.equal(ItemAssessmentSpecV3Schema.safeParse(unwrapAssessmentSpec({format:spec})).success,true);
 const ambiguous={format:spec,assessmentSpec:{...spec,evidencePolicy:'LITERAL_REQUIRED'}};
 assert.deepEqual(unwrapAssessmentSpec(ambiguous),ambiguous);
 assert.equal(ItemAssessmentSpecV3Schema.safeParse(ambiguous).success,false);
});

test('a safe terminal JSON cut is recovered without replacing model-authored assessment content',()=>{
 const decoded=decodeAssessmentResponse('{"version":3,"requirements":[{"id":"req_1"}');
 assert.deepEqual(decoded.value,{version:3,requirements:[{id:'req_1'}]});
 assert.equal(decoded.closedTerminalJson,true);
 assert.deepEqual(decodeAssessmentResponse('{"version":3}').value,{version:3});
});

test('truncated strings and trailing commas are never guessed or repaired',()=>{
 for(const raw of ['{"version":3,"label":"unfinished','{"version":3,"requirements":[],']){
  const decoded=decodeAssessmentResponse(raw);
  assert.equal(decoded.value,undefined);
  assert.ok(decoded.error);
  assert.equal(decoded.closedTerminalJson,undefined);
 }
});

test('referenced authored hints resolve their exact text instead of treating IDs as guidance',()=>{
 const h={id:'hint_1',text:'¿Qué parte del relato puedes observar directamente?',level:1,strategy:'GUIDED_QUESTION',status:'DRAFT'};
 const out=normalizeAssessmentSpecForV3({responseType:'OPEN_TEXT',evidencePolicy:'NONE',supportHints:[h],requirements:[{id:'r1',criterionId:'c1',label:'Dato',description:'Identifica un dato visible.',kind:'CONTENT',supportHints:['hint_1']}]});
 assert.equal(out.version,3);assert.equal(out.requirements[0].supportHints[0].text,h.text);assert.equal(ItemAssessmentSpecV3Schema.safeParse(out).success,true);
});

test('assessment hint normalization fills metadata while preserving model-authored text', () => {
  const hintText='¿Qué dato observable del caso puede ayudarte a justificar tu decisión?';
  const normalized=normalizeAssessmentSpecForV3({
    version:3,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',
    requirements:[{id:'req_1',criterionId:'crit_1',label:'Evidencia',description:'Justifica la respuesta con evidencia del caso.',kind:'EVIDENCE'}],
    supportHints:[{text:hintText}],supportPlan:{type:'NONE',trigger:'ON_REQUEST'}
  });
  const parsed=ItemAssessmentSpecV3Schema.safeParse(normalized);
  assert.equal(parsed.success,true);
  assert.equal(parsed.data.supportHints[0].text,hintText);
  assert.equal(parsed.data.supportHints[0].id,'hint_1');
  assert.equal(parsed.data.supportHints[0].level,1);
  assert.equal(parsed.data.supportHints[0].strategy,'GUIDED_QUESTION');
});

test('method policy survives assessment normalization and V3 contract validation',()=>{
 const methodPolicy={mode:'RESTRICTED',allowedMethods:['Sustitución','Eliminación'],examples:['Representar el sistema con matrices']};
 const normalized=normalizeAssessmentSpec({version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',methodPolicy,
  requirements:[{id:'procedure',criterionId:'c1',label:'Procedimiento',description:'Muestra uno de los procedimientos permitidos.',kind:'CONTENT',demandRole:'PROCEDURE'}]});
 assert.deepEqual(normalized.methodPolicy,methodPolicy);
 assert.equal(ItemAssessmentSpecV3Schema.safeParse(normalized).success,true);
});

test('V4 normalization infers its root version and repairs the nested scoring schema version only',()=>{
 const raw={responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[{id:'r1',criterionId:'c1',evidenceIds:['ev_1'],label:'Producto',description:'Nombra el producto observable solicitado.',kind:'CONTENT',demandRole:'PRODUCT'}],
  supportHints:[{id:'hint_1',text:'Vuelve al caso y localiza el dato concreto que puedes nombrar.',status:'DRAFT'}],
  componentScoring:{version:4,components:[{id:'c_product',label:'Producto',criterionId:'c1',weightBps:10000,requirementIds:['r1'],
   levels:[{id:'none',achievementBps:0,label:'No logrado',descriptor:'No presenta el producto solicitado.'},{id:'partial',achievementBps:5000,label:'Parcial',descriptor:'Presenta una parte del producto solicitado.'},{id:'complete',achievementBps:10000,label:'Logrado',descriptor:'Presenta de forma suficiente el producto solicitado.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'}]}};
 const normalized=normalizeAssessmentSpec(raw);
 assert.equal(normalized.version,4);assert.equal(normalized.componentScoring.version,1);
 assert.equal(ItemAssessmentSpecV4Schema.safeParse(normalized).success,true);
 assert.equal(normalizeAssessmentSpecForV3(raw).version,4);
});

test('assessment hint normalization preserves valid metadata and assigns unique defaults', () => {
  const normalized=normalizeAssessmentSpecForV3({
    version:3,supportHints:[
      {id:'custom_hint',level:1,strategy:'BREAKDOWN',text:'Separa los datos conocidos de las dudas.'},
      {text:'Compara este caso con otro contexto antes de decidir.'}
    ],requirements:[]
  });
  assert.deepEqual(normalized.supportHints.map(({id,level,strategy})=>({id,level,strategy})),[
    {id:'custom_hint',level:1,strategy:'BREAKDOWN'},
    {id:'hint_2',level:2,strategy:'ANALOGOUS_EXAMPLE'}
  ]);
  assert.equal(normalized.supportHints[1].text,'Compara este caso con otro contexto antes de decidir.');
});

test('assessment hint normalization leaves legacy V2 contracts untouched', () => {
  const legacy={version:2,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements:[
    {id:'req_1',criterionId:'crit_1',label:'Evidencia',description:'Explica el dato que respalda tu conclusión.',kind:'EVIDENCE'}
  ]};
  const normalized=normalizeAssessmentSpecForV3(legacy);
  assert.deepEqual(normalized,legacy);
  assert.equal(ItemAssessmentSpecSchema.safeParse(normalized).success,true);
});

test('V4 components must exactly conserve the independently scored plan',()=>{
 const activityPlan={scoringComponents:[
  {id:'symptom',label:'Síntoma observable',criterionId:'c1',demandRole:'PRODUCT',evidenceIds:['ev_1'],weightBps:6000,mathRole:'RESULT'},
  {id:'cause',label:'Relación con la causa',criterionId:'c1',demandRole:'JUSTIFICATION',evidenceIds:['ev_2'],weightBps:4000,mathRole:'EXPLANATION'}
 ]};
 const spec={version:4,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[
  {id:'req_symptom',criterionId:'c1',evidenceIds:['ev_1'],label:'Síntoma',description:'Nombra el síntoma observable solicitado.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]},
  {id:'req_cause',criterionId:'c1',evidenceIds:['ev_2'],label:'Relación causal',description:'Relaciona el síntoma con una causa observada.',kind:'CONTENT',demandRole:'JUSTIFICATION',rules:[],behavior:{},supportHints:[]}
 ],rules:[],behavior:{},supportHints:[],componentScoring:{version:1,components:activityPlan.scoringComponents.map((component,index)=>({
  id:component.id,label:component.label,criterionId:component.criterionId,weightBps:component.weightBps,mathRole:component.mathRole,requirementIds:[index?'req_cause':'req_symptom'],
  levels:[{id:'none',achievementBps:0,label:'No demostrado',descriptor:'No presenta evidencia suficiente del producto solicitado.'},
   {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'Muestra un avance pero falta completar una parte pertinente.'},
   {id:'full',achievementBps:10000,label:'Logrado',descriptor:'Presenta de forma suficiente el producto de aprendizaje solicitado.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'}))}};
 assert.deepEqual(activityScoringAlignmentIssues(spec,activityPlan),[]);
 const drifted=structuredClone(spec);drifted.componentScoring.components[0].weightBps=5000;
 assert.ok(activityScoringAlignmentIssues(drifted,activityPlan).length>0);
 const roleDrift=structuredClone(spec);roleDrift.componentScoring.components[1].mathRole='PROCESS';
 assert.ok(activityScoringAlignmentIssues(roleDrift,activityPlan).some(issue=>/alcance del plan aprobado/.test(issue)));
 assert.ok(activityScoringAlignmentIssues(spec,{})[0].includes('atómica'));
});

test('V4 allows a shared curricular evidence unit when explicit component mappings distinguish two achievements',()=>{
 const plan={scoringComponents:[
  {id:'result',label:'Resultado',criterionId:'c1',demandRole:'PRODUCT',weightBps:6000,evidenceIds:['ev_shared']},
  {id:'reason',label:'Razón',criterionId:'c1',demandRole:'JUSTIFICATION',weightBps:4000,evidenceIds:['ev_shared']}
 ]};
 const spec={version:4,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[
  {id:'r_result',criterionId:'c1',evidenceIds:['ev_shared'],label:'Resultado',description:'Presenta el resultado solicitado con la condición indicada.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]},
  {id:'r_reason',criterionId:'c1',evidenceIds:['ev_shared'],label:'Explicación',description:'Explica por qué la condición solicitada se cumple en este caso.',kind:'CONTENT',demandRole:'JUSTIFICATION',rules:[],behavior:{},supportHints:[]}
 ],rules:[],behavior:{},supportHints:[],componentScoring:{version:1,components:plan.scoringComponents.map((component,index)=>({
  id:component.id,label:component.label,criterionId:component.criterionId,weightBps:component.weightBps,requirementIds:[index?'r_reason':'r_result'],
  levels:[{id:'none',achievementBps:0,label:'No demostrado',descriptor:`No demuestra el logro de ${component.label} con evidencia suficiente.`},
   {id:'partial',achievementBps:5000,label:'Parcial',descriptor:`Demuestra una parte observable del logro de ${component.label}, pero falta un aspecto propio.`},
   {id:'full',achievementBps:10000,label:'Logrado',descriptor:`Demuestra de forma suficiente el logro de ${component.label} con evidencia pertinente.`}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'}))}};
 assert.equal(ItemAssessmentSpecV4Schema.safeParse(spec).success,true);
 assert.deepEqual(activityScoringAlignmentIssues(spec,plan),[]);
 const wrongEvidence=structuredClone(spec);wrongEvidence.requirements[1].evidenceIds=['ev_other'];
 assert.ok(activityScoringAlignmentIssues(wrongEvidence,plan).some(issue=>/criterio y evidencia planificados/.test(issue)));
 const doubleCredit=structuredClone(spec);doubleCredit.componentScoring.components[1].requirementIds=['r_result'];
 assert.equal(ItemAssessmentSpecV4Schema.safeParse(doubleCredit).success,false,'un mismo requisito no puede recibir crédito en dos componentes');
});

test('V4 rejects textually duplicated bands but keeps distinct levels and cross-component evidence reuse',()=>{
 const spec=structuredClone({version:4,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[
  {id:'r1',criterionId:'c1',evidenceIds:['ev_1'],label:'Resultado',description:'Presenta el resultado que solicita la pregunta.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]}
 ],rules:[],behavior:{},supportHints:[],componentScoring:{version:1,components:[{id:'c1',label:'Resultado',criterionId:'c1',weightBps:10000,requirementIds:['r1'],
  levels:[{id:'none',achievementBps:0,label:'No demostrado',descriptor:'No presenta evidencia suficiente del resultado solicitado.'},
   {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'Presenta una parte del resultado solicitado, pero deja un aspecto propio pendiente.'},
   {id:'full',achievementBps:10000,label:'Logrado',descriptor:'Presenta y sustenta de forma suficiente el resultado solicitado.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'}]}});
 assert.deepEqual(componentBandIssues(spec),[]);
 spec.componentScoring.components[0].levels[1].descriptor=' NO PRESENTA evidencia suficiente, del resultado solicitado!! ';
 assert.equal(ItemAssessmentSpecV4Schema.safeParse(spec).success,true,'stored V4 parsing remains backward-compatible');
 assert.ok(componentBandIssues(spec).some(issue=>/descriptores.*distintos/.test(issue)));
});
