import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { diagnoseWorkshopAuthoring } from '../../packages/domain/dist/index.js';

const source=fs.readFileSync(new URL('../../mockup/js/core/domain.js',import.meta.url),'utf8');
const start=source.indexOf('App.authoringContentWarnings=cfg=>');
const end=source.indexOf('/* Motor Transversal de Apoyos Visuales',start);
assert.ok(start>=0&&end>start,'Encuentra las reglas de autoría del cliente.');
const App={QS:[
  {k:'sources',id:'sources',completion:'sources',label:'Fuentes'},
  {k:'visualStyle',id:'visualStyle',completion:'text',label:'Apoyos visuales'}
]};
vm.runInNewContext(source.slice(start,end),{App});

const objective='Que el estudiante formule un reto reformulado que identifique al usuario, evidencie información y distinga la causa raíz de los síntomas.';
const workshop={objective,knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],rubricCriteria:[
  {id:'crit1',weight:40},{id:'crit2',weight:35},{id:'crit3',weight:25}
],phases:[{items:[
  {id:'q1',question:'¿Quién es el usuario?',curriculum:{criterionIds:['crit1']},assessmentSpec:{supportPlan:{type:'NONE'}}},
  {id:'q2',question:'¿Cuál es la evidencia?',curriculum:{criterionIds:['crit1','crit2']},assessmentSpec:{supportPlan:{type:'NONE'}}},
  {id:'q3',question:'¿Cuál es el reto?',curriculum:{criterionIds:['crit2','crit3']},assessmentSpec:{supportPlan:{type:'NONE'}}}
]}]};

const uiWarnings=App.cfgWarnings(workshop);
const domain=diagnoseWorkshopAuthoring(workshop,'Taller de innovación');
assert.ok(!uiWarnings.some(issue=>String(issue.code||'').startsWith('OBJECTIVE_')),'La UI no marca como inválido un objetivo observable conjugado.');
assert.ok(!App.cfgPending(workshop).length,'Fuentes AI_ONLY y apoyos NONE no quedan pendientes en la UI.');
assert.equal(JSON.stringify(uiWarnings.map(issue=>issue.code).filter(Boolean)),JSON.stringify(domain.findings.map(issue=>issue.code)),
  'La UI y el servicio de dominio comparten los mismos códigos de diagnóstico.');

const contextTransition={...workshop,phases:[{items:[
  {id:'q1',scenario:'El estudiante parte de su experiencia; el caso está por definir.',question:'¿Qué observaste?',assessmentSpec:{supportPlan:{type:'NONE'}}},
  {id:'q2',scenario:'Caso concreto: una empresa recibe reclamos.',question:'¿Qué evidencia usarías?',assessmentSpec:{supportPlan:{type:'NONE'}}}
]}]};
const transitionUi=App.cfgWarnings(contextTransition).map(issue=>issue.code);
const transitionDomain=diagnoseWorkshopAuthoring(contextTransition,'Taller de innovación').findings.map(issue=>issue.code);
assert.deepEqual(JSON.parse(JSON.stringify(transitionUi)),JSON.parse(JSON.stringify(transitionDomain)),
  'La advertencia no bloqueante de continuidad también coincide entre UI y dominio.');

const strict={...workshop,knowledgeMode:'STRICT_DOCS'};
assert.ok(App.cfgPending(strict).includes('Fuentes'),'STRICT_DOCS sí exige fuentes.');
assert.ok(App.cfgWarnings(strict).some(issue=>issue.code==='KNOWLEDGE_SOURCE_REQUIRED'));
const undecided={...workshop,phases:[{items:[{id:'q1',question:'Pregunta sin apoyo decidido'}]}]};
assert.ok(App.cfgPending(undecided).includes('Apoyos visuales'),'Un recurso sin decisión permanece pendiente.');

console.log('mockup: diagnósticos cliente alineados con dominio');
