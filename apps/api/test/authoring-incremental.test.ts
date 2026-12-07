import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {ensureIncrementalPedagogicalQuality as ensureIncrementalPedagogicalQualityInternal,localReviewProjection,relationReviewProjection} from '../src/application/authoring/incremental-quality.service.js';
import {ensurePedagogicalQuality} from '../src/application/authoring/pedagogical-quality.service.js';
import {pedagogicalContentHash} from '@plataforma/domain';
const fixture=()=>({rubricCriteria:[{id:'c1',weight:100}],phases:[{name:'Fase',items:[
 {id:'q1',question:'Deriva x².',scenario:'Dato inicial.',expectedSolution:'2x',hints:['Usa la regla de potencias.']},
 {id:'q2',question:'Suma 2+3.',expectedSolution:'5',hints:['Cuenta.']}
]}]});

function citationId(content:any,path:string):string|undefined {
 const match=path.match(/^(phases\[(\d+)\]\.items\[(\d+)\])/);if(!match)return undefined;
 const item=content?.phases?.[Number(match[2])]?.items?.[Number(match[3])];if(!item?.id)return undefined;
 return `src_${createHash('sha256').update(`${item.id}:${path}`).digest('hex').slice(0,20)}`;
}
const ensureIncrementalPedagogicalQuality=(input:any)=>ensureIncrementalPedagogicalQualityInternal({...input,run:async(stage:string,unit:string,prompt:any,key:string)=>{
 const result=await input.run(stage,unit,prompt,key);if(stage!=='COHERENCE_REVIEW'||!Array.isArray(result?.issues))return result;
 const payload=JSON.parse(prompt.userPrompt),issues=structuredClone(result.issues);
 for(const issue of issues){
  if(issue.path){issue.sourceId??=citationId(payload.content,issue.path);delete issue.path;}
  for(const ref of issue.evidenceRefs||[])if(ref.source==='WORKSHOP'&&ref.path){ref.sourceId??=citationId(payload.content,ref.path);delete ref.path;}
 }
 return {...result,issues};
}});

test('C09-02 incremental: local questions then phase/global relations, no generation or mutation',async()=>{
 const value=fixture(),before=structuredClone(value),calls:any[]=[];
 const out=await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,run:async(stage,unit,prompt)=>{
  const input=JSON.parse(prompt.userPrompt);calls.push({stage,unit,input});return {status:'PASS',issues:[]};
 }});
 assert.equal(calls.length,3);assert.ok(calls.every(c=>c.stage==='COHERENCE_REVIEW'));
 assert.deepEqual(calls.map(c=>c.input.reviewUnit.kind),['ITEM','ITEM','RELATIONS']);
 assert.equal(calls[0].input.content.phases[0].items[1].question,undefined);
 assert.equal(calls[1].input.content.phases[0].items[0].question,undefined);
 assert.equal(calls[2].input.content.phases[0].items[0].expectedSolution,'2x');
 assert.equal(out.manifest.units.length,2);assert.equal(out.manifest.contentHash,pedagogicalContentHash(out.value));
 assert.deepEqual(value,before);
});
test('C09-02 projections invalidate precisely shared-resource consumers and explicit dependencies',()=>{
 const value=fixture();value.phases[0].supportPlan={questionIds:['q1'],plan:{type:'TEXT',usage:'REQUIRED_INPUT',trigger:'INITIAL',content:'Entrada A'}};
 const before1=JSON.stringify(localReviewProjection(value,0,0)),before2=JSON.stringify(localReviewProjection(value,0,1));
 value.phases[0].supportPlan.plan.content='Entrada B';
 assert.notEqual(JSON.stringify(localReviewProjection(value,0,0)),before1);
 assert.equal(JSON.stringify(localReviewProjection(value,0,1)),before2);
 value.phases[0].items[1].contextDependencyIds=['q1'];
 assert.deepEqual(localReviewProjection(value,0,1).dependencies,['q1']);
 assert.equal(localReviewProjection(value,0,1).content.phases[0].items[0].reviewContextSummary.effectiveSupportPlan.content,'Entrada B');
});
test('P10-03a: la revisión local resume prerrequisitos conceptuales y conserva producto/contexto con procedencia',()=>{
 const makeItem=(id:string,activityId:string,options:any={})=>({id,question:`Consigna completa ${id}`,scenario:`Contexto visible ${id}`,expectedSolution:`Referencia privada ${id}`,
  explanation:`Explicación ${id}`,hints:[`Pista 1 ${id}`,`Pista 2 ${id}`,`Pista 3 ${id}`],expectedAnswerRegexes:[`Regex ${id}`],contextDependencyIds:options.contextItemIds||[],
  activityPlan:{activityId,role:'PRACTICE',purpose:`Propósito ${id}`,cognitiveOperation:`Operación ${id}`,difficultyBand:'GUIDED',
   curriculum:{competencyIds:[],learningObjectiveIds:[],conceptIds:[`concept_${id}`],achievementCriterionIds:[]},criterionIds:[`crit_${id}`],caseFactIds:options.caseFactIds||[],
   evidenceUnits:[{id:`ev_${id}`,description:`Producto observable ${id}`}],prerequisiteActivityIds:options.prerequisites||[],
   responseDemand:{version:2,product:`Producto ${id}`,justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
   preparation:{assumedKnowledge:[`Previo ${id}`],newLearning:`Aprendizaje ${id}`,support:`Ayuda larga ${id}`,rationale:`Razón ${id}`,contextActivityIds:options.contextActivities||[]}},
  assessmentSpec:{requirements:[{id:`req_${id}`,criterionId:`crit_${id}`,description:`Rúbrica local extensa ${id}`}],rules:[`Regla local larga ${id}`]}});
 const source=makeItem('q1','act_content',{caseFactIds:['fact_1']}),concept=makeItem('q2','act_concept'),target=makeItem('q3','act_target',
  {prerequisites:['act_content','act_concept'],contextActivities:['act_content'],contextItemIds:['q1']});
 const config={objective:'Aplicar una idea en un caso nuevo.',caseFactLedger:[{id:'fact_1',statement:'Dato medido del caso original.',provenance:'MEASURED_DATA',epistemicStatus:'MEASUREMENT',introducedInPhase:1}],
  rubricCriteria:[{id:'crit_q1',name:'Criterio previo',weight:40},{id:'crit_q2',name:'Criterio conceptual',weight:30},{id:'crit_q3',name:'Criterio destino',weight:30}],
  phases:[{id:'phase_1',name:'Base',scenario:'Contexto de fase previo extenso.',learningGoal:'Aprendizaje previo.',difficultyBand:'FOUNDATION',items:[source,concept]},
   {id:'phase_2',name:'Transferencia',scenario:'Contexto de fase destino.',learningGoal:'Aplicar el producto.',difficultyBand:'TRANSFER',items:[target]}]};
 const projected=localReviewProjection(config,1,0),content=projected.content;
 const actual=content.phases[0].items[0].reviewContextSummary,conceptual=content.phases[0].items[1].reviewContextSummary;
 assert.equal(content.phases[0].items.length,2,'los índices originales se conservan');
 assert.equal(actual.kind,'CONTENT_DEPENDENCY');assert.equal(actual.sourceItemId,'q1');assert.equal(actual.sourcePhaseIndex,0);assert.equal(actual.sourceItemIndex,0);
 assert.equal(actual.question,'Consigna completa q1');assert.equal(actual.expectedSolution,'Referencia privada q1');assert.deepEqual(actual.caseFactIds,['fact_1']);
 assert.equal(Object.hasOwn(actual,'hints'),false);assert.equal(Object.hasOwn(actual,'assessmentSpec'),false);assert.match(actual.sourceHash,/^[a-f0-9]{64}$/);
 assert.equal(conceptual.kind,'CONCEPTUAL_PREREQUISITE');assert.equal(conceptual.sourceItemId,'q2');assert.equal(conceptual.preparation.newLearning,'Aprendizaje q2');
 assert.equal(Object.hasOwn(conceptual,'question'),false);assert.equal(Object.hasOwn(conceptual,'expectedSolution'),false);assert.equal(Object.hasOwn(conceptual,'hints'),false);assert.equal(Object.hasOwn(conceptual,'assessmentSpec'),false);
 assert.equal(content.phases[1].items[0].question,'Consigna completa q3','la pregunta destino se conserva completa');
 assert.deepEqual(projected.dependencies,['q1']);assert.deepEqual(projected.conceptualDependencies,['q2']);
 assert.deepEqual(content.rubricCriteria.map((row:any)=>row.id),['crit_q3'],'la revisión local recibe solo los criterios del destino');
 assert.deepEqual(content.caseFactLedger.map((row:any)=>row.id),['fact_1'],'los datos de procedencia necesarios permanecen disponibles');
});
test('P10-03a: cinco actividades de una cadena conceptual no duplican preguntas, pistas ni evaluaciones previas',()=>{
 const items=Array.from({length:5},(_unused,index)=>({id:`q${index+1}`,question:`Pregunta extensa ${index+1}`,scenario:`Caso ${index+1}`,
  expectedSolution:`Solución ${index+1}`,hints:[`Pista uno ${index+1}`,`Pista dos ${index+1}`,`Pista tres ${index+1}`],
  assessmentSpec:{requirements:[{id:`r${index+1}`,description:`Descriptor evaluativo ${index+1}`}],rules:[`Regla ${index+1}`]},
  activityPlan:{activityId:`act_${index+1}`,role:'PRACTICE',purpose:`Propósito ${index+1}`,cognitiveOperation:`Operación ${index+1}`,difficultyBand:'GUIDED',curriculum:{},criterionIds:[`c${index+1}`],
   evidenceUnits:[{id:`ev_${index+1}`,description:`Evidencia ${index+1}`}],prerequisiteActivityIds:[],responseDemand:{version:2,product:`Producto ${index+1}`,justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
    preparation:{assumedKnowledge:[],newLearning:`Aprendizaje ${index+1}`,support:'Apoyo docente extenso',rationale:'Razón pedagógica',contextActivityIds:[]}}}));
 for(let index=1;index<items.length;index++)items[index].activityPlan.prerequisiteActivityIds=items.slice(0,index).map(item=>item.activityPlan.activityId);
 const config:any={rubricCriteria:items.map((_item,index)=>({id:`c${index+1}`,name:`Criterio ${index+1}`,weight:20})),phases:[{name:'Fase',items}]};
 const projected=localReviewProjection(config,0,4),content=projected.content,prior=content.phases[0].items.slice(0,4);
 assert.equal(prior.length,4);assert.ok(prior.every((item:any)=>item.reviewContextSummary.kind==='CONCEPTUAL_PREREQUISITE'));
 assert.ok(prior.every((item:any)=>!item.question&&!item.scenario&&!item.expectedSolution&&!item.hints&&!item.assessmentSpec));
 assert.equal(content.phases[0].items[4].question,'Pregunta extensa 5');assert.deepEqual(projected.dependencies,[]);
 assert.deepEqual(projected.conceptualDependencies,['q1','q2','q3','q4']);
});
test('P10-03a: el hash invalida solo cuando cambia el resumen de un prerrequisito o producto usado',()=>{
 const source={id:'q1',question:'Dato origen',scenario:'Caso de origen',expectedSolution:'Producto anterior',hints:['Orientación anterior'],
  activityPlan:{activityId:'act_1',role:'PRACTICE',purpose:'Practicar',cognitiveOperation:'Aplicar',difficultyBand:'GUIDED',curriculum:{},criterionIds:['c1'],caseFactIds:[],evidenceUnits:[{id:'ev_1',description:'Resultado previo'}],
   prerequisiteActivityIds:[],responseDemand:{product:'Resultado previo',version:2},preparation:{assumedKnowledge:[],newLearning:'Concepto A',support:'Apoyo',rationale:'Razón',contextActivityIds:[]}}};
 const concept={id:'q2',question:'Otra pregunta',scenario:'Otro caso',expectedSolution:'Otra respuesta',hints:['Pista conceptual'],activityPlan:{...source.activityPlan,activityId:'act_2',purpose:'Consolidar',preparation:{...source.activityPlan.preparation,newLearning:'Concepto B'}}};
 const target={id:'q3',question:'Usa el dato anterior',scenario:'Contexto nuevo',expectedSolution:'Resultado final',hints:['Pista'],contextDependencyIds:['q1'],activityPlan:{...source.activityPlan,activityId:'act_3',prerequisiteActivityIds:['act_1','act_2'],
  preparation:{...source.activityPlan.preparation,contextActivityIds:['act_1']}}};
 const config:any={rubricCriteria:[],phases:[{name:'Uno',items:[source,concept]},{name:'Dos',items:[target]}]};
 const original=JSON.stringify(localReviewProjection(config,1,0));
 source.hints[0]='Pista reescrita sin cambiar el producto';assert.equal(JSON.stringify(localReviewProjection(config,1,0)),original,'una pista no usada no invalida el resumen de contexto');
 source.expectedSolution='Producto anterior actualizado';assert.notEqual(JSON.stringify(localReviewProjection(config,1,0)),original,'un producto efectivamente reutilizado invalida su consumidor');
 const afterProduct=JSON.stringify(localReviewProjection(config,1,0));concept.activityPlan.preparation.newLearning='Concepto B actualizado';
 assert.notEqual(JSON.stringify(localReviewProjection(config,1,0)),afterProduct,'un aprendizaje previo resumido invalida el consumidor que lo declara');
});
test('P10-03a: citas de resúmenes conservan procedencia y nunca son fuentes editables',async()=>{
 const source={id:'q1',question:'Pregunta precedente',scenario:'Datos fuente',expectedSolution:'Respuesta privada',hints:['No se incluyen en resumen'],
  activityPlan:{activityId:'act_1',role:'PRACTICE',purpose:'Práctica',cognitiveOperation:'Aplicar',difficultyBand:'GUIDED',curriculum:{},criterionIds:['c1'],caseFactIds:[],evidenceUnits:[{id:'ev_1',description:'Producto previo'}],prerequisiteActivityIds:[],
   responseDemand:{version:2,product:'Producto usado',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},preparation:{assumedKnowledge:[],newLearning:'Concepto A',support:'Apoyo',rationale:'Razón',contextActivityIds:[]}}};
 const target={id:'q2',question:'Usa el producto precedente.',scenario:'Caso nuevo',expectedSolution:'Resultado',hints:['Pista'],contextDependencyIds:['q1'],activityPlan:{...source.activityPlan,activityId:'act_2',prerequisiteActivityIds:['act_1'],preparation:{...source.activityPlan.preparation,contextActivityIds:['act_1']}}};
 const config:any={rubricCriteria:[],phases:[{name:'Fase',items:[source,target]}]},projection=localReviewProjection(config,0,1).content;let reviewed=false;
 await ensurePedagogicalQuality({mode:'WORKSHOP',value:config,context:{},scope:'FULL',targetItem:{phaseIndex:0,itemIndex:1},reviewUnit:{kind:'ITEM',id:'q2'},project:()=>projection,maxRepairs:0,
  run:async(_stage,_unit,prompt)=>{const input=JSON.parse(prompt.userPrompt),sources=input.citationRules.validSources;
   const publicSource=sources.find((row:any)=>row.sourceId===citationId(input.content,'phases[0].items[0].reviewContextSummary.question'));
   const privateSource=sources.find((row:any)=>row.sourceId===citationId(input.content,'phases[0].items[0].reviewContextSummary.expectedSolution'));
   assert.ok(publicSource?.sourceId);assert.equal(publicSource.repairable,false);assert.equal(publicSource.visibility,'STUDENT_VISIBLE');
   assert.ok(privateSource?.sourceId);assert.equal(privateSource.repairable,false);assert.equal(privateSource.visibility,'PRIVATE_REFERENCE');
   assert.match(prompt.systemPrompt,/CONCEPTUAL_PREREQUISITE resume el plan previo/);assert.match(prompt.systemPrompt,/destinos editables/);
   reviewed=true;return {status:'PASS',issues:[]};}});
 assert.equal(reviewed,true);
});
test('C09-02 structural gaps stop before any LLM call',async()=>{
 const value=fixture();value.phases[0].items[0].question='Interpreta el gráfico siguiente.';
 let calls=0;await assert.rejects(()=>ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value,context:{},run:async()=>{calls++;return {status:'PASS',issues:[]}}}),{code:'AUTHORING_CONTENT_INCOMPLETE'});
 assert.equal(calls,0);
});
test('C09-02 semantic contradiction blocks without relabeling and preserves the draft',async()=>{
 const value=fixture(),before=structuredClone(value);const calls:any[]=[];
 await assert.rejects(()=>ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:0,run:async(stage,unit,prompt)=>{
  calls.push(JSON.parse(prompt.userPrompt));return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'ANSWER_INCONSISTENT',path:'phases[0].items[0].expectedSolution',quote:'2x',message:'Inconsistencia de referencia controlada.',suggestedAction:'Revisar la referencia.'}]};
 }}),{code:'AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED'});
 assert.equal(calls.length,1);assert.deepEqual(value,before);
});
test('C09-02 cross-question repair revalidates changed item and reuses the independent verdict',async()=>{
 const value=fixture(),calls:any[]=[];let fixed=false;
 const out=await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:1,run:async(stage,unit,prompt)=>{
  const input=JSON.parse(prompt.userPrompt);calls.push({stage,input});
  if(stage==='PEDAGOGICAL_REPAIR'){fixed=true;return [{path:'phases[0].items[0].scenario',value:'Dato corregido.'}]}
  if(input.reviewUnit?.kind==='RELATIONS'&&!fixed)return {status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'CASE_DISCONTINUITY',path:'phases[0].items[0].scenario',quote:'Dato inicial.',message:'Contradicción cruzada controlada.',suggestedAction:'Corregir dato.'}]};
  return {status:'PASS',issues:[]};
 }});
 assert.equal(calls.filter(c=>c.input.reviewUnit?.kind==='ITEM'&&c.input.reviewUnit.id==='q1').length,2);
 assert.equal(calls.filter(c=>c.input.reviewUnit?.kind==='ITEM'&&c.input.reviewUnit.id==='q2').length,1);
 assert.equal(out.value.phases[0].items[0].scenario,'Dato corregido.');
 assert.deepEqual(out.value.phases[0].items[1],value.phases[0].items[1]);
 assert.equal(out.manifest.contentHash,pedagogicalContentHash(out.value));
});
test('C09-02 relation projection keeps public hints from all aliases and private reference but omits local scoring rules',()=>{
 const value=fixture();value.phases[0].items[0].assessmentSpec={requirements:[{id:'r1',description:'Regla local',supportHints:[{text:'Pista compartida'}]}]};
 const projection=relationReviewProjection(value);
 assert.equal(projection.phases[0].items[0].assessmentSpec.requirements[0].description,undefined);
 assert.equal(projection.phases[0].items[0].assessmentSpec.requirements[0].supportHints[0].text,'Pista compartida');
});

test('C09-02 repair budget is shared across units, never multiplied by question count',async()=>{
 const value=fixture();value.phases[0].items[1].scenario='Dato inicial.';let repairs=0;
 await assert.rejects(()=>ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value,context:{},maxRepairs:1,run:async(stage,unit,prompt)=>{
  const input=JSON.parse(prompt.userPrompt);
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return [{path:input.issues[0].path,value:'Dato corregido.'}]}
  const index=input.reviewUnit.id==='q1'?0:1;
  const scenario=input.content.phases[0].items[index].scenario;
  return scenario==='Dato inicial.'?{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'INCOMPLETE',path:`phases[0].items[${index}].scenario`,quote:scenario,message:'Dato incompleto controlado.',suggestedAction:'Corregir dato.'}]}:{status:'PASS',issues:[]};
 }}),{code:'AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED'});
 assert.equal(repairs,1);
});
