import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWorkshopConfig, toStudentView } from '../dist/index.js';

const table={type:'TABLE',trigger:'ON_REQUEST',title:'Matriz de análisis',content:'Separa observaciones y dudas.',rows:['Dato observado','Qué falta'],columns:['Caso','Evidencia'],altText:'Tabla con dos filas para organizar datos.',reviewed:true};

test('phase resource is exposed only to the selected questions and does not expose private assessment data',()=>{
  const config=normalizeWorkshopConfig({schemaVersion:2,phases:[{name:'Análisis',supportPlan:{questionIds:['q1'],plan:table},items:[
    {id:'q1',question:'Pregunta uno',expectedSolution:'Privado',curriculum:{criterionIds:['c1']},assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[{id:'r1',criterionId:'c1',label:'Análisis',description:'Evidencia contextual.',kind:'CONTENT',rules:[],behavior:{},supportHints:[]}]}},
    {id:'q2',question:'Pregunta dos',expectedSolution:'Privado'}
  ]}]});
  const view=toStudentView({id:'w1',title:'Taller',subjectId:'s1',config},{id:'a1',publishedVersionNumber:1});
  assert.equal(view.phases[0].items[0].supportPlan.type,'TABLE');
  assert.equal(view.phases[0].items[1].supportPlan,undefined);
  assert.equal(JSON.stringify(view).includes('Privado'),false);
});

test('published textual case is exposed with its question but private answers remain hidden',()=>{
  const caseText='Un equipo observa que las ventas de productos ecológicos disminuyen y revisa quejas y datos de competencia.';
  const config=normalizeWorkshopConfig({phases:[{name:'Analizar',items:[{
    id:'case-q1',question:'Distingue los síntomas y las causas.',scenario:caseText,
    expectedSolution:'PRIVATE_CASE_SOLUTION',expectedAnswerRegexes:['PRIVATE_REGEX'],
    hints:['PRIVATE_HINT']
  }]}]});
  const view=toStudentView({id:'w',title:'T',subjectId:'s',config},{id:'a',publishedVersionNumber:1});
  assert.equal(view.phases[0].items[0].scenario,caseText);
  const serialized=JSON.stringify(view);
  assert.equal(serialized.includes('PRIVATE_CASE_SOLUTION'),false);
  assert.equal(serialized.includes('PRIVATE_REGEX'),false);
  assert.equal(serialized.includes('PRIVATE_HINT'),false);
});

test('a question may replace or disable phase support explicitly',()=>{
  const custom={type:'SEQUENCE',trigger:'INITIAL',title:'Pasos',content:'Piensa y compara.',rows:['Observar','Comparar'],columns:[],reviewed:false};
  const config=normalizeWorkshopConfig({phases:[{name:'Fase',supportPlan:{questionIds:['inherit','replace','off'],plan:table},items:[
    {id:'inherit',question:'Heredar'},
    {id:'replace',question:'Sustituir',supportPlanMode:'CUSTOM',supportPlan:custom},
    {id:'off',question:'Desactivar',supportPlanMode:'NONE'}
  ]}]});
  const view=toStudentView({id:'w',title:'T',subjectId:'s',config},{id:'a',publishedVersionNumber:1});
  assert.equal(view.phases[0].items[0].supportPlan.type,'TABLE');
  assert.equal(view.phases[0].items[1].supportPlan.type,'SEQUENCE');
  assert.equal(view.phases[0].items[2].supportPlan,undefined);
});

test('phase references are validated and legacy descriptive phase text is retained',()=>{
  assert.throws(()=>normalizeWorkshopConfig({phases:[{name:'Fase',supportPlan:{questionIds:['missing'],plan:table},items:[{id:'q1',question:'Pregunta'}]}]}),/no pertenece/);
  const legacy=normalizeWorkshopConfig({phases:[{name:'Fase',supportPlan:'Una matriz para comparar datos.',items:[{id:'q1',question:'Pregunta'}]}]});
  assert.equal(legacy.phases[0].legacySupportDescription,'Una matriz para comparar datos.');
  assert.equal(legacy.phases[0].supportPlan,undefined);
});
