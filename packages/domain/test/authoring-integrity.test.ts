import test from 'node:test';
import assert from 'node:assert/strict';
import {diagnoseWorkshopAuthoring} from '../src/pedagogy/authoring-diagnostics.js';
import {pedagogicalContentHash,pedagogicalReviewContent} from '../src/pedagogy/design-quality.js';
import {ItemSupportPlanSchema,PhaseSupportPlanSchema} from '@plataforma/contracts';

const config=(item:any)=>({phases:[{name:'Fase',items:[{id:'q1',...item}]}]});
const findings=(value:any)=>(diagnoseWorkshopAuthoring as any)(value,'Taller','ACCEPTANCE').findings;
const valid=()=>config({question:'Deriva x².',expectedSolution:'2x'});
const table=()=>({type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',title:'Mediciones',rows:['A'],columns:['Tiempo'],values:[['2']],reviewed:false});

test('C09-02 legacy templates remain saveable but cannot pass acceptance',()=>{
 const value=config({q:'Resuelve el ejercicio planteado y explica tu procedimiento.',sampleAnswer:'respuesta'});
 assert.equal(diagnoseWorkshopAuthoring(value).findings.find(f=>f.code==='AUTHORING_TEMPLATE_INCOMPLETE')?.severity,'WARN');
 assert.equal(findings(value).find((f:any)=>f.code==='AUTHORING_TEMPLATE_INCOMPLETE')?.severity,'ERROR');
 assert.ok(findings({phases:[]}).some((f:any)=>f.code==='AUTHORING_QUESTIONS_MISSING'&&f.severity==='ERROR'));
 assert.equal(findings(valid()).filter((f:any)=>f.severity==='ERROR').length,0);
 assert.equal(findings(config({question:'¿Cómo se denomina la contestación a una pregunta?',expectedSolution:'respuesta'})).filter((f:any)=>f.severity==='ERROR').length,0,'Una palabra válida no se declara plantilla fuera de su contexto; la suficiencia se revisa semánticamente');
});
test('C09-02 references, data and material are checked regardless of schema flags',()=>{
 assert.ok(findings(config({question:'Deriva x².'})).some((f:any)=>f.code==='AUTHORING_REFERENCE_MISSING'));
 assert.ok(findings(config({question:'Interpreta el gráfico siguiente.',expectedSolution:'Creciente'})).some((f:any)=>f.code==='AUTHORING_REQUIRED_MATERIAL_MISSING'&&f.severity==='ERROR'));
 const value=config({question:'Usa la tabla adjunta.',expectedSolution:'2',supportPlan:table()});
 assert.equal(findings(value).filter((f:any)=>f.severity==='ERROR').length,0);
 value.phases[0].items[0].supportPlan.values=[];
 assert.ok(findings(value).some((f:any)=>f.code==='AUTHORING_MATERIAL_INVALID'));
});
test('C09-02 input tables require data; optional organizers have empty cells legitimately',()=>{
 const required=table();
 assert.ok(ItemSupportPlanSchema.safeParse(required).success);
 assert.equal(ItemSupportPlanSchema.safeParse({...required,values:[]}).success,false);
 assert.equal(PhaseSupportPlanSchema.safeParse({questionIds:['q1'],plan:{...required,values:[]}}).success,false);
 const optional={type:'TABLE',rows:['Observación'],columns:['Evidencia']};
 assert.ok(ItemSupportPlanSchema.safeParse(optional).success);
 assert.ok(PhaseSupportPlanSchema.safeParse({questionIds:['q1'],plan:optional}).success);
 assert.equal(ItemSupportPlanSchema.safeParse({...optional,rows:[]}).success,false);
});
test('C09-05 visual references in hints and explanations require effective input materials across subject matter',()=>{
 const missingFromHint=config({question:'Resuelve la situación y explica tu decisión.',expectedSolution:'La razón es 2.',hints:['Compara los datos del gráfico siguiente.']});
 const missingFromExplanation=config({question:'Resuelve la situación y explica tu decisión.',expectedSolution:'La razón es 2.',explanation:'La tendencia se observa en la gráfica siguiente.'});
 for(const title of ['Álgebra','Comunicación científica']){
  for(const value of [missingFromHint,missingFromExplanation]){
   const result=(diagnoseWorkshopAuthoring as any)(value,title,'ACCEPTANCE');
   assert.ok(result.findings.some((f:any)=>f.code==='AUTHORING_REQUIRED_MATERIAL_MISSING'&&f.severity==='ERROR'),`${title}: ${JSON.stringify(value)}`);
  }
 }
 const materialized=config({question:'Resuelve la situación y explica tu decisión.',expectedSolution:'La razón es 2.',explanation:'La tabla presenta los datos de comparación.',supportPlan:table()});
 assert.equal(findings(materialized).filter((f:any)=>f.severity==='ERROR').length,0);
 const intentionallyOptional=config({question:'Describe tu estrategia.',expectedSolution:'Se identifica la tendencia.',supportPlanMode:'NONE'});
 assert.equal(findings(intentionallyOptional).filter((f:any)=>f.code==='AUTHORING_REQUIRED_MATERIAL_MISSING').length,0);
});
test('C09-05 unsupported resources block acceptance without rejecting valid empty organizers',()=>{
 const unsupported=config({question:'Compara tus observaciones.',expectedSolution:'La temperatura aumenta.',supportPlan:{type:'VIDEO',usage:'REQUIRED_INPUT',trigger:'INITIAL',url:'javascript:alert(1)'}});
 assert.ok(findings(unsupported).some((f:any)=>f.code==='AUTHORING_MATERIAL_INVALID'&&f.severity==='ERROR'));
 const optional=config({question:'Organiza tus observaciones.',expectedSolution:'Las ideas se agrupan por evidencia.',supportPlan:{type:'TABLE',rows:['Observación'],columns:['Evidencia']}});
 assert.equal(findings(optional).filter((f:any)=>f.severity==='ERROR').length,0);
});
test('C09-02 hash covers effective material, inheritance, aliases and legacy visual',()=>{
 const value=valid();const before=pedagogicalContentHash(value);
 value.phases[0].items[0].supportPlan=table();
 assert.notEqual(pedagogicalContentHash(value),before);
 assert.deepEqual((pedagogicalReviewContent(value) as any).phases[0].items[0].effectiveSupportPlan,table());
 const hash=pedagogicalContentHash(value);value.phases[0].items[0].supportPlanMode='NONE';
 assert.notEqual(pedagogicalContentHash(value),hash);
 const legacy=config({q:'Deriva x².',sampleAnswer:'2x',visual:'<p>Datos</p>'});
 const prior=pedagogicalContentHash(legacy);legacy.phases[0].items[0].visual='<p>Otros datos</p>';
 assert.notEqual(pedagogicalContentHash(legacy),prior);
});
