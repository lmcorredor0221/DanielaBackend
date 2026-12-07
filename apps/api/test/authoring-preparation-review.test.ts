import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {ensurePedagogicalQuality as ensurePedagogicalQualityInternal} from '../src/application/authoring/pedagogical-quality.service.js';
import {AUTHORING_PREPARATION_GUIDANCE,authoringReviewPromptGuidance} from '@plataforma/contracts';
import {PEDAGOGICAL_DESIGN_RULES} from '@plataforma/agents';

const path='phases[0].items[0]';
const fixture=()=>({objective:'Aplicar una relación a un caso nuevo.',phases:[{items:[{id:'q1',question:'Resuelve x + 2 = 5.',expectedSolution:'x = 3',scenario:'Se presentará un ejemplo antes de responder.',hints:[],
 activityPlan:{activityId:'act_1',responseDemand:{product:'Resolver una igualdad nueva.'},preparation:{support:'Mostrar un ejemplo distinto antes de aplicar.'}}}]}]});
const withHintAliases=(value:any,text='Contrasta primero la estructura con un ejemplo distinto.')=>{
 const hint={id:'hint_1',level:1,strategy:'GUIDED_QUESTION',text,status:'DRAFT'};
 value.phases[0].items[0].activityPlan.responseDemand={version:2,product:'Resuelve la igualdad y entrega su valor.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'};
 value.phases[0].items[0].hints=[text];
 value.phases[0].items[0].assessmentSpec={version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',
  requirements:[{id:'req_1',criterionId:'crit_1',label:'Respuesta',description:'Expresa una respuesta válida.',rules:[],behavior:{},supportHints:[{...hint,id:'req_hint_1'}]}],
  rules:[],behavior:{},supportGuidance:text,supportHints:[hint]};
 return value;
};
function citationId(content:any,path:string):string|undefined {
 const match=path.match(/^(phases\[(\d+)\]\.items\[(\d+)\])/);
 if(!match)return undefined;
 const item=content?.phases?.[Number(match[2])]?.items?.[Number(match[3])];
 if(!item?.id)return undefined;
 let canonical=path;
 const hint=path.match(/^(.+?)\.hints\[(\d+)\]$/);
 if(hint&&item.assessmentSpec?.supportHints?.[Number(hint[2])]?.text===item.hints?.[Number(hint[2])])
  canonical=`${hint[1]}.assessmentSpec.supportHints[${hint[2]}].text`;
 const material=`${item.id}:${canonical}`;
 return `src_${createHash('sha256').update(material).digest('hex').slice(0,20)}`;
}
const ensurePedagogicalQuality=(input:any)=>ensurePedagogicalQualityInternal({...input,run:async(stage:string,unit:string,prompt:any,key:string)=>{
 const result=await input.run(stage,unit,prompt,key);
 if(stage!=='COHERENCE_REVIEW'||!Array.isArray(result?.issues))return result;
 const payload=JSON.parse(prompt.userPrompt),issues=structuredClone(result.issues);
 for(const issue of issues){
  if(issue.path&&!issue.sourceId){issue.sourceId=citationId(payload.content,issue.path);delete issue.path;}
  for(const ref of issue.evidenceRefs||[])if(ref.source==='WORKSHOP'&&ref.path&&!ref.sourceId){ref.sourceId=citationId(payload.content,ref.path);delete ref.path;}
 }
 return {...result,issues};
}});
const finding=(value:any,kind='MISSING',overrides:any={})=>{
 const item=value.phases[0].items[0],missing=kind==='MISSING';
 return {severity:'BLOCKER',code:missing?'PREPARATION_NOT_MATERIALIZED':'PREPARATION_REVEALS_ANSWER',path:path+'.scenario',quote:item.scenario,
  message:missing?'El apoyo prometido todavía no está materializado.':'El texto público proporciona el producto evaluado.',suggestedAction:missing?'Materializar un ejemplo distinto.':'Retirar la solución del ejercicio.',
  preparation:{kind,supportKind:missing?'ANALOGOUS_EXAMPLE':'TARGET_SOLUTION',relation:missing?'DISTINCT_TASK':'ASSESSED_PRODUCT',action:missing?'MATERIALIZE':'REMOVE_EXPOSURE'},
  evidenceRefs:[{source:'WORKSHOP',path:path+'.question',quote:item.question},{source:'WORKSHOP',path:path+(missing?'.activityPlan.preparation.support':'.expectedSolution'),quote:missing?item.activityPlan.preparation.support:item.expectedSolution},
   ...(!missing&&item.assessmentSpec?.requirements?.[0]?.description?[{source:'WORKSHOP',path:path+'.assessmentSpec.requirements[0].description',quote:item.assessmentSpec.requirements[0].description}]:[])],...overrides};
};

test('P2: generación, revisión y reparación comparten política por producto; corpus fijo con proveedor controlado',async()=>{
 const corpus=JSON.parse(readFileSync('apps/api/test/fixtures/authoring-preparation-corpus.json','utf8'));
 assert.equal(corpus.historicalReports.find((row:any)=>row.id==='c07-initial-review-overblocked-method-guidance').expectedKind,'ALLOWED');
 assert.equal(corpus.historicalReports.find((row:any)=>row.id==='c07-retry-attributed-hint-to-scenario').classification,'INVALID_SOURCE_CITATION');
 assert.ok(PEDAGOGICAL_DESIGN_RULES.includes(AUTHORING_PREPARATION_GUIDANCE));
 for(const stage of ['DESIGN','QUESTIONS_PHASE','WORKSHOP_REVIEW'] as const)assert.ok(authoringReviewPromptGuidance(stage).includes(AUTHORING_PREPARATION_GUIDANCE));
 for(const row of corpus.cases){
  const value=fixture(),item=value.phases[0].items[0];Object.assign(item,{question:row.question,scenario:row.scenario,expectedSolution:row.expectedSolution});
  item.activityPlan.preparation.support=row.support;item.activityPlan.responseDemand={version:2,product:row.product||row.question,
   justification:row.justification||'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'};
  const kind=row.expectedKind,allowed=kind==='ALLOWED',decision=['UNCERTAIN','PLAN_CONFLICT'].includes(kind);
  const issue=finding(value,kind,{code:{MISSING:'PREPARATION_NOT_MATERIALIZED',EXPOSURE:'PREPARATION_REVEALS_ANSWER',UNCERTAIN:'PREPARATION_UNCERTAIN',PLAN_CONFLICT:'PREPARATION_PLAN_CONFLICT'}[kind],
   preparation:{kind,supportKind:row.supportKind,relation:row.relation,action:{MISSING:'MATERIALIZE',EXPOSURE:'REMOVE_EXPOSURE',UNCERTAIN:'TEACHER_REVIEW',PLAN_CONFLICT:'REGENERATE'}[kind]},
   ...(decision?{path:path+'.activityPlan.preparation.support',quote:row.support}:{}),severity:kind==='UNCERTAIN'?'WARN':'BLOCKER'});
  let calls=0;
  const run=ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,run:async(stage,unit,prompt)=>{
   calls++;assert.equal(stage,'COHERENCE_REVIEW');assert.ok(prompt.systemPrompt.includes(AUTHORING_PREPARATION_GUIDANCE));
   return allowed?{status:'PASS',issues:[]}:{status:'NEEDS_REVIEW',issues:[issue]};
  }});
  if(allowed){const result=await run;assert.deepEqual(result.issues,[],row.id);assert.deepEqual(result.value,value,row.id)}
  else await assert.rejects(run,{code:decision?'AUTHORING_REVIEW_DECISION_REQUIRED':'AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED'},row.id);
  assert.equal(calls,1,row.id);
 }
});

test('P10-02: los dos informes iniciales de C07 separan orientación de método y cita de fuente inválida',async()=>{
 const corpus=JSON.parse(readFileSync('apps/api/test/fixtures/authoring-preparation-corpus.json','utf8'));
 const method=corpus.historicalReports.find((row:any)=>row.id==='c07-initial-review-overblocked-method-guidance');
 const invalid=corpus.historicalReports.find((row:any)=>row.id==='c07-retry-attributed-hint-to-scenario');
 const value=withHintAliases(fixture()),item=value.phases[0].items[0];
 item.scenario=`Orientación previa: ${method.quote}.`;
 item.question=method.question;item.expectedSolution='T\'(t) = e^(2t)(6t^2 + 6t + 2)';
 item.activityPlan.responseDemand.product=method.product;
 item.hints.push('',invalid.quote);
 let reviews=0,repairs=0;
 const allowed=await ensurePedagogicalQuality({mode:'WORKSHOP',value:structuredClone(value),context:{},maxRepairs:0,run:async stage=>{
  assert.equal(stage,'COHERENCE_REVIEW');reviews++;return {status:'PASS',issues:[]};
 }});
 assert.deepEqual(allowed.issues,[],'la orientación que nombra el método solicitado no se marca como solución sin evidencia de que lo materialice');
 assert.equal(reviews,1);
 const invalidIssue=finding(value,'EXPOSURE',{quote:invalid.quote});let attempts=0;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:2,run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return [{path:path+'.scenario',value:'No debe llegar a reparación.'}]}
  attempts++;
  if(attempts===2){const retry=JSON.parse(prompt.userPrompt);assert.match(retry.previousReviewError,/quote-not-in-source/);assert.equal(Object.hasOwn(retry.citationRules.rejectedReview.issues[0],'path'),false)}
  return {status:'NEEDS_REVIEW',issues:[structuredClone(invalidIssue)]};
 }}),{code:'AUTHORING_REVIEW_INCONSISTENT'});
 assert.equal(attempts,2);assert.equal(repairs,0,'la cita de la pista no atribuida a scenario no llega al reparador');
});

test('P2: reparar ayuda no permite alterar la referencia privada para hacerla coincidir',async()=>{
 const value=fixture();let calls=0;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async stage=>{
  calls++;return stage==='PEDAGOGICAL_REPAIR'?[{path:path+'.expectedSolution',value:'otra respuesta'}]:{status:'NEEDS_REVIEW',issues:[finding(value)]};
 }}),{code:'AUTHORING_REVIEW_DECISION_REQUIRED'});
 assert.equal(calls,2);assert.equal(value.phases[0].items[0].expectedSolution,'x = 3');
});

test('P2: contexto del reparador conserva ruta, demanda y preparación de una pregunta no inicial',async()=>{
 const value=fixture(),target=structuredClone(value.phases[0].items[0]);target.id='q2';
 value.phases[0].items.push(target);const before=structuredClone(value.phases[0].items[0]);let reviews=0;
 const issue=finding(value);issue.path=issue.path.replace('items[0]','items[1]');
 issue.evidenceRefs=issue.evidenceRefs.map((ref:any)=>({...ref,path:ref.path.replace('items[0]','items[1]')}));
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async(stage,unit,prompt)=>{
  if(stage==='COHERENCE_REVIEW')return ++reviews===1?{status:'NEEDS_REVIEW',issues:[issue]}:{status:'PASS',issues:[]};
  const payload=JSON.parse(prompt.userPrompt);assert.equal(payload.content.phases[0].items[0],null);
  assert.equal(payload.content.phases[0].items[1].id,'q2');
  assert.deepEqual(payload.content.phases[0].items[1].activityPlan.responseDemand,target.activityPlan.responseDemand);
  return [{path:issue.path,value:'En y + 4 = 6, resta 4 a ambos lados antes de aplicar a tu caso.'}];
 }});
 assert.deepEqual(result.value.phases[0].items[0],before);assert.equal(result.value.phases[0].items[1].id,'q2');
});

test('P10-02: el servidor deriva código, severidad y acción desde kind y entrega contexto evaluativo al reparador',async()=>{
 const value=withHintAliases(fixture()),item=value.phases[0].items[0];
 item.scenario='La respuesta de x + 2 = 5 es x = 3.';
 item.activityPlan.criterionIds=['crit_1'];
 value.rubricCriteria=[{id:'crit_1',name:'Resultado correcto',desc:'Determina correctamente el valor de la incógnita.',weight:100}];
 const issue=finding(value,'EXPOSURE',{code:'PREPARATION_NOT_MATERIALIZED',severity:'WARN',suggestedAction:'Materializa otra ayuda.',
  preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'MATERIALIZE'}});
 let reviews=0,repairs=0,decision:any;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async(stage,_unit,prompt)=>{
  if(stage==='COHERENCE_REVIEW'){
   reviews++;
   assert.equal((prompt.systemPrompt.match(/Política de preparación v2/g)||[]).length,1,'la política compartida aparece una sola vez en el prompt revisor');
   if(reviews===1)return {status:'NEEDS_REVIEW',issues:[issue]};
   const payload=JSON.parse(prompt.userPrompt);decision=payload.repairDecisions[0];
   return {status:'PASS',issues:[]};
  }
  assert.equal(stage,'PEDAGOGICAL_REPAIR');repairs++;
  const payload=JSON.parse(prompt.userPrompt),normalized=payload.issues[0];
  assert.equal(normalized.code,'PREPARATION_REVEALS_ANSWER');
  assert.equal(normalized.severity,'BLOCKER');
  assert.equal(normalized.preparation.action,'REMOVE_EXPOSURE');
  assert.match(normalized.suggestedAction,/Retira/);
  assert.equal(payload.content.rubricCriteria[0].id,'crit_1');
  assert.equal(payload.content.phases[0].items[0].assessmentSpec.requirements[0].description,'Expresa una respuesta válida.');
  assert.match(payload.repairGuidance.join('\n'),/no cambies la r[uú]brica/i);
  return [{path:path+'.scenario',value:'Compara la estructura con un ejemplo distinto y luego resuelve la igualdad.'}];
 }});
 assert.equal(reviews,2);assert.equal(repairs,1);assert.equal(result.repaired,true);
 assert.equal(decision.action,'REMOVE_EXPOSURE');assert.match(decision.policyHash,/^[a-f0-9]{64}$/);
 assert.equal(result.value.rubricCriteria[0].id,'crit_1');
});

test('P8.1: el retry explica qué cita local requiere un hallazgo de preparación WORKSHOP',async()=>{
 const value=fixture(),issue=finding(value,'EXPOSURE');
 issue.evidenceRefs=issue.evidenceRefs.filter((ref:any)=>ref.path!==path+'.question');
 let reviews=0;let retryPayload:any;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,run:async(stage,_unit,prompt)=>{
  assert.equal(stage,'COHERENCE_REVIEW');
  const payload=JSON.parse(prompt.userPrompt);
  if(++reviews===1)return {status:'NEEDS_REVIEW',issues:[issue]};
  retryPayload=payload;
  return {status:'PASS',issues:[]};
 }});
 assert.equal(reviews,2);
 assert.match(retryPayload.citationRules.preparationEvidence,/WORKSHOP/);
 assert.match(retryPayload.citationRules.preparationEvidence,/pregunta|question/);
 assert.match(retryPayload.citationRules.preparationEvidence,/expectedSolution/);
 assert.deepEqual(result.issues,[]);
});

test('P8.2: una inversión MISSING/EXPOSURE con base PLAN inválida no desaparece tras retry PASS',async()=>{
 const value=fixture(),item=value.phases[0].items[0];
 item.question='Deriva el cociente y nombra la regla aplicada.';
 item.expectedSolution='Aplica la regla del cociente y simplifica la derivada.';
 item.scenario='Orientación previa: recuerda la fórmula de la regla del cociente y luego identifica numerador y denominador.';
 item.activityPlan.preparation.support='Repasa la estructura del cociente antes de derivar.';
 item.activityPlan.responseDemand.product='Derivar el cociente y nombrar la regla aplicada.';
 let reviews=0,repairs=0;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:2,run:async(stage,_unit,prompt)=>{
  const payload=JSON.parse(prompt.userPrompt);
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairs++;
   return [{path:path+'.scenario',value:'Observa que la función está escrita como cociente de dos expresiones.'}];
  }
  reviews++;
  if(reviews===1)return {status:'NEEDS_REVIEW',issues:[finding(payload.content,'EXPOSURE')]};
  if(reviews===2){
   assert.equal(payload.repairDecisions.length,1);
   assert.equal(payload.repairDecisions[0].action,'REMOVE_EXPOSURE');
   assert.doesNotMatch(payload.format.review.issues[0].basis.split(' (')[0],/MISSING_PREPARATION/);
   assert.match(payload.format.review.issues[0].basis,/MISSING_PREPARATION solo PLAN/);
   assert.match(payload.citationRules.preparationEvidence,/exclusiv[oa] de PLAN/);
   const issue=finding(payload.content,'MISSING');
   issue.concern='PREPARATION_GAP';issue.basis='MISSING_PREPARATION';
   return {status:'NEEDS_REVIEW',issues:[issue]};
  }
  return {status:'PASS',issues:[]};
 }}),(error:any)=>error.code==='AUTHORING_REVIEW_REPAIR_CONFLICT'
   &&error.reviewConflict.previous.action==='REMOVE_EXPOSURE'
   &&error.reviewConflict.current.action==='MATERIALIZE');
 assert.equal(reviews,2);
 assert.equal(repairs,1);
});

test('P8.3: una cita local de preparación omitida y repetida termina tras un solo retry, antes de reparar',async()=>{
 const value=fixture(),issue=finding(value,'EXPOSURE');
 issue.evidenceRefs=issue.evidenceRefs.filter((ref:any)=>ref.path!==path+'.question');
 let reviews=0,repairs=0;let retryPayload:any;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:2,run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return [{path:path+'.scenario',value:'Orientación modificada.'}]}
  reviews++;
  const payload=JSON.parse(prompt.userPrompt);
  assert.match(payload.citationRules.preparationEvidence,/pregunta|question/);
  if(reviews===2)retryPayload=payload;
  return {status:'NEEDS_REVIEW',issues:[structuredClone(issue)]};
 }}),{code:'AUTHORING_REVIEW_INCONSISTENT'});
 assert.equal(reviews,2);
 assert.equal(repairs,0);
 assert.match(retryPayload.previousReviewError,/preparation-needs-local-demand/);
 assert.equal(Object.hasOwn(retryPayload.citationRules.rejectedReview.issues[0],'path'),false);
 assert.ok(retryPayload.citationRules.rejectedReview.issues[0].evidenceRefs.every((ref:any)=>!Object.hasOwn(ref,'path')));
 assert.match(retryPayload.citationRules.rejectedReview.issues[0].sourceId,/^src_[a-f0-9]{20}$/);
});

test('P9.1: un hallazgo distinto en el mismo scenario no consume el guard de repetición',async()=>{
 const value=fixture(),item=value.phases[0].items[0];
 item.question='Deriva la expresión y justifica por qué corresponde la regla del producto y no la del cociente.';
 item.expectedSolution='La expresión es un producto de dos factores; se deriva con la regla del producto.';
 item.scenario='Si la expresión es un producto, aplica la regla del producto; si es un cociente, aplica la regla del cociente.';
 item.activityPlan.preparation.support='Contrasta la estructura de un producto y un cociente sin resolver el ejercicio.';
 let reviews=0,repairs=0;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:2,run:async(stage,_unit,prompt)=>{
  const payload=JSON.parse(prompt.userPrompt),current=payload.content.phases[0].items[0];
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairs++;
   return [{path:path+'.scenario',value:repairs===1
    ?'Antes de derivar, revisa la estructura de la expresión y decide qué regla corresponde. Considera la función indicada y calcula su derivada usando la regla del producto.'
    :'Antes de derivar, compara las formas generales de producto y cociente. Decide cuál estructura aparece en la función y luego resuelve sin que la orientación adelante la regla.'}];
  }
  reviews++;
  if(reviews===1)return {status:'NEEDS_REVIEW',issues:[finding(value,'EXPOSURE')]};
  if(reviews===2){
   const sources=payload.citationRules.validSources,scenario=sources.find((source:any)=>source.field==='scenario'),question=sources.find((source:any)=>source.field==='question'),expected=sources.find((source:any)=>source.field==='expected_solution');
   const issue=finding(value,'EXPOSURE');
   issue.sourceId=scenario.sourceId;delete issue.path;issue.quote=scenario.text;
   issue.evidenceRefs=[
    {source:'WORKSHOP',sourceId:scenario.sourceId,quote:scenario.text},
    {source:'WORKSHOP',sourceId:question.sourceId,quote:question.text},
    {source:'WORKSHOP',sourceId:expected.sourceId,quote:expected.text}
   ];
   issue.message='La orientación ya no revela la respuesta, pero todavía no materializa la ayuda planificada que compara ambas estructuras.';
   return {status:'NEEDS_REVIEW',issues:[issue]};
  }
  return {status:'PASS',issues:[]};
 }});
 assert.equal(reviews,3);
 assert.equal(repairs,2);
 assert.equal(result.repaired,true);
 assert.deepEqual(result.issues,[]);
});

test('P9.2: el mismo hallazgo con la misma cita tras una reparación sí detiene nuevos intentos',async()=>{
 const value=fixture(),item=value.phases[0].items[0];
 item.scenario='La orientación entrega x = 3 antes de que el estudiante resuelva la igualdad.';
 const repeated=finding(value,'EXPOSURE');let reviews=0,repairs=0;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:2,run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairs++;
   return [{path:path+'.scenario',value:item.scenario+' Conserva la explicación y continúa.'}];
  }
  reviews++;
  return {status:'NEEDS_REVIEW',issues:[structuredClone(repeated)]};
 }}),{code:'AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS'});
 assert.equal(reviews,2);
 assert.equal(repairs,1);
});

test('P2: no invierte materializar y retirar sobre el mismo producto tras una reparación',async()=>{
 const value=fixture(),before=structuredClone(value);let reviews=0,repairs=0,history:any;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:2,run:async(stage,unit,prompt)=>{
  const payload=JSON.parse(prompt.userPrompt);
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return [{path:path+'.scenario',value:'Para x + 2 = 5, x = 3.'}]}
  reviews++;history=payload.repairDecisions;
  return {status:'NEEDS_REVIEW',issues:[finding(payload.content,reviews===1?'MISSING':'EXPOSURE')]};
 }}),(error:any)=>error.code==='AUTHORING_REVIEW_REPAIR_CONFLICT'&&error.reviewConflict.previous.action==='MATERIALIZE'&&error.reviewConflict.current.action==='REMOVE_EXPOSURE');
 assert.equal(repairs,1);assert.equal(reviews,2);assert.equal(history.length,1);assert.match(history[0].afterHash,/^[a-f0-9]{64}$/);assert.deepEqual(value,before);
});

test('P2: incertidumbre o plan incompatible requieren decisión; no se fuerzan patches ni aprobación',async()=>{
 for(const kind of ['UNCERTAIN','PLAN_CONFLICT']){
  const value=fixture();let repairs=0;
  const issue=finding(value,kind,{severity:kind==='UNCERTAIN'?'WARN':'BLOCKER',code:kind==='UNCERTAIN'?'PREPARATION_UNCERTAIN':'PREPARATION_PLAN_CONFLICT',
   path:path+'.activityPlan.preparation.support',quote:value.phases[0].items[0].activityPlan.preparation.support,
   preparation:{kind,supportKind:'OTHER',relation:kind==='UNCERTAIN'?'UNDETERMINED':'ASSESSED_PRODUCT',action:kind==='UNCERTAIN'?'TEACHER_REVIEW':'REGENERATE'}});
  await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async stage=>{if(stage==='PEDAGOGICAL_REPAIR')repairs++;return {status:'NEEDS_REVIEW',issues:[issue]}}}),{code:'AUTHORING_REVIEW_DECISION_REQUIRED'});
  assert.equal(repairs,0);
 }
});

test('P2: cita obsoleta persistente no produce recibo de revisión aprobable',async()=>{
 const value=fixture(),issue=finding(value);issue.quote='Texto de una versión anterior';let calls=0;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async()=>{calls++;return {status:'NEEDS_REVIEW',issues:[issue]}}}),{code:'AUTHORING_REVIEW_INCONSISTENT'});assert.equal(calls,2);
});

test('P2: replay literal de C07 ordenado por receivedAt rechaza el contrato ambiguo sin inventar revisión humana',async()=>{
 const saved=JSON.parse(readFileSync('test/fixtures/authoring/preparation-review.json','utf8'));
 const steps=Object.entries(saved.checkpoints).filter(([key])=>/stage_(COHERENCE_REVIEW|PEDAGOGICAL_REPAIR_WORKSHOP)/.test(key)).sort((a:any,b:any)=>a[1].receivedAt-b[1].receivedAt) as any[];
 assert.deepEqual(steps.map(([key])=>key.split('_').slice(1,3).join('_')),['COHERENCE_REVIEW','PEDAGOGICAL_REPAIR','COHERENCE_REVIEW']);
 const original=JSON.parse(steps[0][1].output.reply).review;
 const value=structuredClone(saved.checkpoints.partialCandidate);
 // Restore only public fields quoted by the first stored review. The historical
 // payload was not retained; this replay tests report integrity, not LLM accuracy.
 for(const issue of original.issues){const m=issue.path.match(/^phases\[(\d+)\]\.items\[(\d+)\]\.scenario$/);if(m)value.phases[Number(m[1])].items[Number(m[2])].scenario=issue.quote;}
 let repairs=0;await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async stage=>{if(stage==='PEDAGOGICAL_REPAIR')repairs++;return original}}),{code:'AUTHORING_REVIEW_INCONSISTENT'});
 assert.equal(repairs,0);
});

test('P10-01: el revisor recibe una fuente canónica por texto duplicado y sin políticas calculadas como citas',async()=>{
 const value=withHintAliases(fixture());let reviewPayload:any;
 const hint=value.phases[0].items[0].hints[0];
 await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,run:async(_stage,_unit,prompt)=>{
  reviewPayload=JSON.parse(prompt.userPrompt);return {status:'PASS',issues:[]};
 }});
 const publicSources=reviewPayload.citationRules.validSources.filter((source:any)=>source.text===hint);
 assert.equal(publicSources.length,1);
 assert.equal(publicSources[0].field,'hint_or_guidance');
 assert.equal(publicSources[0].availability,'AVAILABLE_TO_STUDENT');
 assert.equal(publicSources[0].origin,'DRAFT_CONTENT_FIELD');
 assert.equal(publicSources[0].aliasCount,3);
 assert.match(publicSources[0].sourceId,/^src_[a-f0-9]{20}$/);
 assert.match(publicSources[0].contentHash,/^[a-f0-9]{64}$/);
 const privateSource=reviewPayload.citationRules.validSources.find((source:any)=>source.field==='expected_solution');
 assert.equal(privateSource.visibility,'PRIVATE_REFERENCE');
 assert.equal(privateSource.availability,'PRIVATE_REFERENCE');
 assert.equal(privateSource.origin,'PRIVATE_ANSWER_REFERENCE');
 assert.equal(Object.hasOwn(reviewPayload.content.phases[0].items[0],'effectiveAssessmentPolicies'),false);
 assert.ok(!JSON.stringify(reviewPayload.citationRules.validSources).includes(`${path}.assessmentSpec`));
 assert.equal(reviewPayload.content.phases[0].items[0].hints[0], `[alias of source: ${publicSources[0].sourceId}]`);
 assert.ok(!reviewPayload.citationRules.preparationEvidence.includes('phases[i]'));
});

test('P10-01: un recurso realmente heredado queda disponible como evidencia con procedencia y alias',async()=>{
 const value=fixture(),resourceText='Consulta la tabla disponible para revisar las unidades antes de responder.';
 value.phases[0].supportPlan={questionIds:['q1'],plan:{type:'TEXT',title:'Ficha de unidades',content:resourceText}};
 value.phases[0].items[0].supportPlanMode='INHERIT';let reviewPayload:any;
 await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,run:async(_stage,_unit,prompt)=>{
  reviewPayload=JSON.parse(prompt.userPrompt);return {status:'PASS',issues:[]};
 }});
 const sources=reviewPayload.citationRules.validSources.filter((source:any)=>source.text===resourceText);
 assert.equal(sources.length,1);
 assert.equal(sources[0].field,'resolved_resource');
 assert.equal(sources[0].visibility,'STUDENT_VISIBLE');
 assert.equal(sources[0].availability,'AVAILABLE_TO_STUDENT');
 assert.equal(sources[0].origin,'RESOLVED_SUPPORT_RESOURCE');
 assert.equal(sources[0].repairable,false);
 assert.equal(sources[0].aliasCount,1);
 assert.match(sources[0].label,/q1/);
 assert.equal(reviewPayload.content.phases[0].items[0].effectiveSupportPlan.content,`[alias of source: ${sources[0].sourceId}]`);
 assert.equal(reviewPayload.content.phases[0].supportPlan.plan.content,resourceText);
});

test('P12-06a-02: textos largos aparecen una sola vez y las citas sourceId siguen verificables',async()=>{
 const value=withHintAliases(fixture()),item=value.phases[0].items[0];
 const longHint='Pista extensa con notación Unicode: Δθ, π, ángulo y ∑; usa una transformación equivalente. '.repeat(18);
 const longQuestion='A partir de los datos del problema, establece una ecuación, resuélvela y explica por qué cada operación conserva la igualdad. '.repeat(9);
 const longScenario='El laboratorio mide una magnitud en condiciones controladas, registra incertidumbre y compara el resultado con una referencia independiente. '.repeat(28);
 const longExpected='Referencia privada de verificación con cálculo intermedio, unidades y una forma algebraica equivalente. '.repeat(12);
 const longRequirement='El estudiante presenta una respuesta verificable, conserva las unidades y justifica el procedimiento con la relación aplicable. '.repeat(8);
 const longResource='Recurso compartido con datos de referencia, unidades, condiciones de aplicación y una tabla extensa para consulta del estudiante. '.repeat(20);
 item.hints[0]=longHint;item.assessmentSpec.supportHints[0].text=longHint;item.assessmentSpec.requirements[0].supportHints[0].text=longHint;item.assessmentSpec.supportGuidance=longHint;
 item.question=longQuestion;item.scenario=longScenario;item.expectedSolution=longExpected;item.assessmentSpec.requirements[0].description=longRequirement;
 value.phases[0].supportPlan={questionIds:['q1'],plan:{type:'TEXT',title:'Tabla de referencia',content:longResource}};item.supportPlanMode='INHERIT';
 let firstPayload:any;
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,run:async(_stage,_unit,prompt)=>{
  const payload=JSON.parse(prompt.userPrompt);firstPayload=payload;
  const hint=payload.citationRules.validSources.find((source:any)=>source.text===longHint);
  return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'HINT_SCOPE',sourceId:hint.sourceId,quote:longHint,
   message:'La pista extensa requiere revisión docente.',suggestedAction:'Revisar la pista.'}]};
 }});
 const content=firstPayload.content, sources=firstPayload.citationRules.validSources;
 const find=(text:string)=>sources.find((source:any)=>source.text===text);
 for(const text of [longHint,longQuestion,longScenario,longExpected,longRequirement,longResource])
  assert.equal(JSON.stringify(firstPayload).split(text).length-1,1,'el texto canónico completo viaja una sola vez');
 const hint=find(longHint),question=find(longQuestion),scenario=find(longScenario),expected=find(longExpected),requirement=find(longRequirement),resource=find(longResource);
 assert.ok(result.issues.some((issue:any)=>issue.path==='phases[0].items[0].assessmentSpec.supportHints[0].text'),'la cita exacta sourceId se valida contra el manifiesto original');
 assert.equal(hint.aliasCount,3);assert.equal(expected.visibility,'PRIVATE_REFERENCE');assert.equal(expected.availability,'PRIVATE_REFERENCE');
 assert.equal(resource.field,'resolved_resource');assert.equal(resource.aliasCount,1);assert.equal(question.field,'question');assert.equal(scenario.field,'scenario');
 assert.equal(content.phases[0].items[0].question,`[source: ${question.sourceId}]`);
 assert.equal(content.phases[0].items[0].scenario,`[source: ${scenario.sourceId}]`);
 assert.equal(content.phases[0].items[0].expectedSolution,`[source: ${expected.sourceId}]`);
 assert.equal(content.phases[0].items[0].assessmentSpec.requirements[0].description,`[source: ${requirement.sourceId}]`);
 assert.equal(content.phases[0].items[0].assessmentSpec.supportHints[0].text,`[source: ${hint.sourceId}]`);
 assert.equal(content.phases[0].items[0].hints[0],`[alias of source: ${hint.sourceId}]`);
 assert.equal(content.phases[0].items[0].effectiveSupportPlan.content,`[alias of source: ${resource.sourceId}]`);
 assert.equal(content.phases[0].supportPlan.plan.content,`[source: ${resource.sourceId}]`);
 assert.equal(content.phases[0].items[0].id,'q1','los identificadores cortos quedan inline');
 const uncompacted=structuredClone(firstPayload),uncompactedItem=uncompacted.content.phases[0].items[0],aliasMarker='[duplicate source omitted; cite its canonical source ID]';
 uncompactedItem.question=longQuestion;uncompactedItem.scenario=longScenario;uncompactedItem.expectedSolution=longExpected;
 uncompactedItem.assessmentSpec.requirements[0].description=longRequirement;uncompactedItem.assessmentSpec.supportHints[0].text=longHint;
 uncompactedItem.hints[0]=aliasMarker;uncompactedItem.assessmentSpec.requirements[0].supportHints[0].text=aliasMarker;
 uncompactedItem.assessmentSpec.supportGuidance=aliasMarker;uncompactedItem.effectiveSupportPlan.content=aliasMarker;
 uncompacted.content.phases[0].supportPlan.plan.content=longResource;
 assert.ok(JSON.stringify(firstPayload).length<JSON.stringify(uncompacted).length,'la tabla canónica ya no duplica textos largos dentro del árbol');
});

test('P12-06a-03: el retry corrige informes grandes con razones compactas, sin reenviar texto rechazado',async()=>{
 const value=withHintAliases(fixture()),quoteMarker='P12-06a-03-INVALID-QUOTE-DO-NOT-RESEND Δ '.repeat(420);
 const messageMarker='P12-06a-03-INVALID-MESSAGE-DO-NOT-RESEND '.repeat(420);
 const actionMarker='P12-06a-03-INVALID-ACTION-DO-NOT-RESEND '.repeat(420);
 let calls=0,retryPayload:any,expectedSourceId='';
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,run:async(stage,_unit,prompt)=>{
  assert.equal(stage,'COHERENCE_REVIEW');const payload=JSON.parse(prompt.userPrompt);calls++;
  if(calls===1){
   const source=payload.citationRules.validSources.find((row:any)=>row.field==='question');
   expectedSourceId=source.sourceId;
   const invalidEvidence=Array.from({length:48},()=>({source:'WORKSHOP',sourceId:source.sourceId,quote:quoteMarker}));
   return {status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'HINT_SCOPE',sourceId:source.sourceId,quote:quoteMarker,
    message:messageMarker,suggestedAction:actionMarker,evidenceRefs:invalidEvidence}]};
  }
  retryPayload=payload;
  const serialized=JSON.stringify(payload),report=payload.citationRules.rejectedReview;
  assert.ok(JSON.stringify(report).length<1800,'el feedback del retry queda en un tamaño fijo y acotado');
  assert.doesNotMatch(serialized,/P12-06a-03-INVALID-(?:QUOTE|MESSAGE|ACTION)-DO-NOT-RESEND/);
  assert.equal(report.version,1);assert.equal(report.issues.length,1);
  assert.deepEqual(report.issues[0].reasonCodes,['quote-not-in-source','evidence-reference-unverifiable']);
  assert.equal(report.issues[0].sourceId,expectedSourceId);
  assert.equal(report.issues[0].quoteCharacters,quoteMarker.length);assert.equal(report.issues[0].messageCharacters,messageMarker.length);
  assert.equal(report.issues[0].suggestedActionCharacters,actionMarker.length);
  assert.equal(report.issues[0].evidenceRefCount,48);assert.ok(report.issues[0].omittedEvidenceRefCount>0);
  assert.ok(report.issues[0].evidenceRefs.every((ref:any)=>!('quote'in ref)&&!('path'in ref)));
  assert.ok(payload.previousReviewError.length<800);
  return {status:'PASS',issues:[]};
 }});
 assert.equal(calls,2,'una respuesta inválida habilita un solo retry de informe');
 assert.deepEqual(result.issues,[]);assert.ok(retryPayload);
});

test('P10-01: cita sourceId incorrecto se rechaza con causa verificable y el reintento no recibe paths heredados',async()=>{
 const value=withHintAliases(fixture()),item=value.phases[0].items[0];let attempts=0,rejected:any;
 await assert.rejects(ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,run:async(_stage,_unit,prompt)=>{
  const payload=JSON.parse(prompt.userPrompt);attempts++;
  if(attempts===2){rejected=payload.citationRules.rejectedReview;assert.match(payload.previousReviewError,/quote-not-in-source/);assert.match(payload.previousReviewError,/citation-path-not-allowed/);assert.match(payload.previousReviewError,/evidence-path-not-allowed/)}
  const sources=payload.citationRules.validSources;
  const scenario=sources.find((source:any)=>source.field==='scenario');
  const question=sources.find((source:any)=>source.field==='question');
  const expected=sources.find((source:any)=>source.field==='expected_solution');
  return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'PREPARATION_REVEALS_ANSWER',sourceId:scenario.sourceId,path:`${path}.scenario`,
   quote:item.hints[0],message:'La orientación puede anticipar el resultado.',suggestedAction:'Revisar la pista.',
   preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'REMOVE_EXPOSURE'},
   evidenceRefs:[{source:'WORKSHOP',sourceId:question.sourceId,path:`${path}.question`,quote:item.question},{source:'WORKSHOP',sourceId:expected.sourceId,path:`${path}.expectedSolution`,quote:item.expectedSolution}]}]};
 }}),{code:'AUTHORING_REVIEW_INCONSISTENT'});
 assert.equal(attempts,2);
 assert.equal(rejected.issues[0].sourceId.startsWith('src_'),true);
 assert.equal(Object.hasOwn(rejected.issues[0],'path'),false);
 assert.ok(rejected.issues[0].evidenceRefs.every((ref:any)=>!Object.hasOwn(ref,'path')));
});

test('P10-01: una cita canónica de pista se traduce a la ruta editable y sincroniza aliases al reparar',async()=>{
 const value=withHintAliases(fixture()),item=value.phases[0].items[0],before=item.hints[0];let reviews=0,repairs=0,canonicalHintSource='';
 const result=await ensurePedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:1,run:async(stage,_unit,prompt)=>{
  const payload=JSON.parse(prompt.userPrompt);
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairs++;
   assert.equal(payload.issues[0].path,`${path}.assessmentSpec.supportHints[0].text`);
   assert.equal(payload.issues[0].sourceId,canonicalHintSource);
   return [{path:`${path}.assessmentSpec.supportHints[0].text`,value:'Compara primero qué información aporta cada expresión.'}];
  }
  reviews++;
  if(reviews===2)return {status:'PASS',issues:[]};
  const sources=payload.citationRules.validSources;
  const hint=sources.find((source:any)=>source.text===before),question=sources.find((source:any)=>source.field==='question'),expected=sources.find((source:any)=>source.field==='expected_solution'),requirement=sources.find((source:any)=>source.text===item.assessmentSpec.requirements[0].description);
  canonicalHintSource=hint.sourceId;
  return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'PREPARATION_REVEALS_ANSWER',sourceId:hint.sourceId,quote:before,
   message:'La pista puede anticipar la respuesta pedida.',suggestedAction:'Ajustar únicamente la pista.',
   preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'REMOVE_EXPOSURE'},
   evidenceRefs:[{source:'WORKSHOP',sourceId:question.sourceId,quote:item.question},{source:'WORKSHOP',sourceId:expected.sourceId,quote:item.expectedSolution},
    {source:'WORKSHOP',sourceId:requirement.sourceId,quote:item.assessmentSpec.requirements[0].description}]}]};
 }});
 assert.equal(reviews,2);assert.equal(repairs,1);assert.equal(result.repaired,true);
 assert.equal(result.value.phases[0].items[0].hints[0],'Compara primero qué información aporta cada expresión.');
 assert.equal(result.value.phases[0].items[0].assessmentSpec.supportHints[0].text,'Compara primero qué información aporta cada expresión.');
});
