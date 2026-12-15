import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalAuthoringJson,normalizeDraftContent } from '../src/pedagogy/authoring-draft.ts';
import { diagnoseWorkshopAuthoring,authoringContentFindings } from '../src/pedagogy/authoring-diagnostics.ts';
import fs from 'node:fs';
import vm from 'node:vm';

test('C09-01: persisted legacy template is incomplete without rewriting its questions',()=>{
  const snapshot=JSON.parse(fs.readFileSync(new URL('../../../test/fixtures/authoring/content-diagnosis.json',import.meta.url),'utf8'));
  const config=snapshot.drafts[0].config,before=structuredClone(config);
  const diagnosis=diagnoseWorkshopAuthoring(config,'Taller');
  assert.deepEqual(diagnosis.findings.filter(f=>f.code==='AUTHORING_TEMPLATE_INCOMPLETE').map(f=>f.path),
    ['phases[0].items[0]','phases[1].items[0]','phases[2].items[0]']);
  assert.ok(diagnosis.pending.includes('Preguntas'));
  assert.deepEqual(config,before);
});

test('C09-01: empty draft and empty phases expose actionable findings while remaining saveable',()=>{
  for(const phases of [[],[{name:'Práctica',items:[]}]]){
    const draft=normalizeDraftContent({subjectId:'s',config:{phases}});
    const diagnosis=diagnoseWorkshopAuthoring(draft.config);
    assert.ok(diagnosis.findings.some(f=>f.code==='AUTHORING_QUESTIONS_MISSING'&&f.action));
    assert.deepEqual(draft.config.phases,phases);
  }
});

test('C09-01: short valid questions and generic instructions with actual context are not template defects',()=>{
  const config={phases:[{items:[
    {question:'Deriva x².',expectedSolution:'2x'},
    {question:'Resuelve el ejercicio planteado y explica tu procedimiento.',scenario:'Deriva f(x)=x².',expectedSolution:'2x'},
    {question:'Observa el apoyo visual de esta fase y explica con tus palabras cómo llegaste a tu resultado y por qué funciona.',expectedSolution:'2x'}
  ]}]};
  assert.equal(diagnoseWorkshopAuthoring(config).findings.filter(f=>f.code==='AUTHORING_TEMPLATE_INCOMPLETE').length,0);
});

test('C09-01: browser and API agree on incomplete content; phase scaffolding has no invented questions',()=>{
  const actions=new Map<string,Function>();
  const browser:any={App:{q:{},S:()=>({}),QS:[],act:(name:string,handler:Function)=>actions.set(name,handler)},U:{}};
  vm.runInNewContext(fs.readFileSync(new URL('../../../mockup/js/core/domain.js',import.meta.url),'utf8'),browser);
  const snapshot=JSON.parse(fs.readFileSync(new URL('../../../test/fixtures/authoring/content-diagnosis.json',import.meta.url),'utf8'));
  const inputs=[snapshot.drafts[0].config,{}, {phases:[{name:'Vacía'}]}, {phases:[{items:[{question:'Deriva x².',expectedSolution:'2x'}]}]}, {phases:[{items:[{q:'Escribe el enunciado de la actividad...',expect:['.*']}]}]}];
  for(const config of inputs){
    const before=structuredClone(config);
    const projected=browser.App.authoringContentWarnings(config).map((f:any)=>({code:f.code,path:f.path,message:f.m}));
    assert.deepEqual(JSON.parse(JSON.stringify(projected)),authoringContentFindings(config).map(({code,path,message})=>({code,path,message})));
    assert.deepEqual(config,before);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(browser.App.buildPhases({phaseNames:['Nueva']}))),[{name:'Nueva',items:[]}]);
});

test('canonical JSON ignores object insertion order but preserves question and hint order',()=>{
  assert.equal(canonicalAuthoringJson({b:1,a:{z:2,y:3}}),canonicalAuthoringJson({a:{y:3,z:2},b:1}));
  assert.notEqual(canonicalAuthoringJson({hints:['a','b']}),canonicalAuthoringJson({hints:['b','a']}));
  for(const changed of [{title:'Otro'},{subjectId:'other'},{publication:{weight:40}},{config:{hints:['nueva']}}]) {
    const original={title:'Taller',subjectId:'s',publication:{weight:50},config:{hints:['inicial']}};
    assert.notEqual(canonicalAuthoringJson(original),canonicalAuthoringJson({...original,...changed}));
  }
});

test('an incomplete manual draft has no invented title, subject, question, reference or publication policy',()=>{
  const result=normalizeDraftContent({subjectId:'s',config:{schemaVersion:2,phases:[{name:'Pendiente'}]}});
  assert.equal(result.title,'');assert.equal(result.subjectId,'s');assert.equal(result.config.creationMode,'MANUAL');
  assert.deepEqual(result.config.phases,[{name:'Pendiente',items:[]}]);assert.deepEqual(result.publication,{});
  assert.throws(()=>normalizeDraftContent({subjectId:''}));
});

test('legacy aliases normalize once and ambiguous aliases fail without modifying input',()=>{
  const input={subjectId:'s',config:{lang:'es',phases:[{items:[{q:'Pregunta',sampleAnswer:'Privada',hints:['A','B']}]}]}};
  const before=structuredClone(input);const result=normalizeDraftContent(input);
  assert.equal(result.config.language,'es');assert.equal(result.config.phases[0].items[0].question,'Pregunta');
  assert.equal(result.config.phases[0].items[0].expectedSolution,'Privada');assert.deepEqual(input,before);
  assert.deepEqual(normalizeDraftContent(result),result);
  assert.throws(()=>normalizeDraftContent({subjectId:'s',config:{lang:'es',language:'en'}}),/no coinciden/);
});

test('workshop content language accepts Spanish, English, French and Portuguese and persists canonically',()=>{
  for(const language of ['es','en','fr','pt']){
    const fromCanonical=normalizeDraftContent({subjectId:'s',config:{language,phases:[]}});
    const fromLegacy=normalizeDraftContent({subjectId:'s',config:{lang:language,phases:[]}});
    assert.equal(fromCanonical.config.language,language);
    assert.equal(fromLegacy.config.language,language);
    assert.equal('lang' in fromCanonical.config,false);
    assert.equal('lang' in fromLegacy.config,false);
  }
  assert.throws(()=>normalizeDraftContent({subjectId:'s',config:{language:'de'}}),/idioma/i);
});

test('competency aliases resolve to one canonical selection and retain explicit zero and false values',()=>{
  const result=normalizeDraftContent({subjectId:'s',config:{compIds:['c1'],knowledgeSourceIds:[],effortTolerancePercent:0,weight:0,isGraded:false}});
  assert.deepEqual(result.config.competencyIds,['c1']);assert.equal('compIds' in result.config,false);
  assert.deepEqual(result.config.knowledgeSourceIds,[]);assert.equal(result.config.effortTolerancePercent,0);
  assert.equal(result.config.weight,0);assert.equal(result.config.isGraded,false);
  assert.throws(()=>normalizeDraftContent({subjectId:'s',config:{compIds:['old'],competencyIds:['new']}}),/Conflicto/);
  assert.throws(()=>normalizeDraftContent({subjectId:'s',config:{knowledgeSourceIds:['s','s']}}),/duplicado/);
});

test('existing IDs remain stable on reorder and inserted questions receive a noncolliding ID',()=>{
  const initial=normalizeDraftContent({subjectId:'s',config:{schemaVersion:2,phases:[{items:[{question:'Primera'},{question:'Segunda'}]}]}});
  const saved=initial.config.phases[0].items;
  const updated=normalizeDraftContent({...initial,config:{...initial.config,phases:[{items:[{},saved[1],saved[0]]}]}});
  const ids=updated.config.phases[0].items.map((item:any)=>item.id);
  assert.equal(ids[1],saved[1].id);assert.equal(ids[2],saved[0].id);assert.equal(new Set(ids).size,3);
  assert.throws(()=>normalizeDraftContent({subjectId:'s',config:{phases:[{items:[{id:'same'},{id:'same'}]}]}}),/duplicado/);
});

test('client approvals and server snapshots are removed while mixed provenance and private content remain',()=>{
  const value=normalizeDraftContent({subjectId:'s',creationMode:'DOCUMENT',config:{approval:{approvedById:'forged'},assessmentPolicySnapshot:{revision:999},
    contextSnapshot:{tenantId:'foreign'},knowledgeMode:'STRICT_DOCS',phases:[{items:[{expectedSolution:'Privada',provenance:{origin:'AI',sourceIds:['src']}}]}]}});
  assert.equal(value.config.creationMode,'DOCUMENT');assert.equal(value.config.knowledgeMode,'STRICT_DOCS');
  for(const key of ['approval','assessmentPolicySnapshot','contextSnapshot']) assert.equal(key in value.config,false);
  assert.equal(value.config.phases[0].items[0].expectedSolution,'Privada');assert.equal(value.config.phases[0].items[0].provenance.origin,'AI');
  assert.throws(()=>normalizeDraftContent({subjectId:'s',creationMode:'MIXED'}));
});

test('publication values persist without coercion and invalid data fails actionably',()=>{
  const publication={targetSectionIds:['section'],recipientStudentIds:['student'],dueDate:1000,weight:33.3333,isGraded:true,evalMode:'Manual'};
  for(const notify of [true,false]){
    assert.equal(normalizeDraftContent({subjectId:'s',publication:{...publication,notify}}).publication.notify,notify);
  }
  assert.throws(()=>normalizeDraftContent({subjectId:'s',publication:{...publication,notify:'false'}}));
  assert.deepEqual(normalizeDraftContent({subjectId:'s',publication}).publication,publication);
  for(const invalid of [{weight:null},{weight:'30'},{weight:30.12345},{dueDate:1.5},{isGraded:'false'},{targetSectionIds:['s','s']},{evalMode:'automatic'},{tenantId:'other'}]) {
    assert.throws(()=>normalizeDraftContent({subjectId:'s',publication:invalid}));
  }
});

test('canonical JSON rejects non-JSON data, cycles and excessive content',()=>{
  const circular:any={};circular.self=circular;
  for(const value of [circular,{value:NaN},{value:Infinity},{value:undefined},{value:1n},{value:new Date()},JSON.parse('{"__proto__":{}}')]) {
    assert.throws(()=>canonicalAuthoringJson(value));
  }
  assert.throws(()=>canonicalAuthoringJson({content:'a'.repeat(2000001)}));
});
