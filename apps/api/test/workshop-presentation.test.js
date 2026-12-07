import assert from 'node:assert/strict';
import test from 'node:test';
import presentation from '../../../mockup/js/core/workshop-presentation.js';
const {competencySelection,contexts,contextForQuestion}=presentation;

test('competencySelection prefers canonical competencyIds and reads legacy compIds without mutation',()=>{
 const legacy={compIds:['c1','c1',' c2 ']};
 assert.deepEqual(competencySelection(legacy),{ids:['c1','c2'],source:'compIds',conflict:false,invalidCanonical:false,invalidLegacy:false});
 assert.deepEqual(legacy,{compIds:['c1','c1',' c2 ']});
 assert.deepEqual(competencySelection({competencyIds:['c2','c1'],compIds:['c1','c2']}),{
  ids:['c2','c1'],source:'competencyIds',conflict:false,invalidCanonical:false,invalidLegacy:false
 });
});

test('empty canonical selection does not fall back to historical alias; conflicts stay visible and are not unioned',()=>{
 assert.deepEqual(competencySelection({competencyIds:[],compIds:['old']}),{
  ids:[],source:'competencyIds',conflict:true,invalidCanonical:false,invalidLegacy:false
 });
 assert.deepEqual(competencySelection({competencyIds:['canonical'],compIds:['legacy']}),{
  ids:['canonical'],source:'competencyIds',conflict:true,invalidCanonical:false,invalidLegacy:false
 });
 assert.equal(competencySelection({competencyIds:'bad',compIds:['legacy']}).ids.length,0);
 assert.equal(competencySelection({competencyIds:'bad',compIds:['legacy']}).invalidCanonical,true);
});

const rows=[
 {pi:0,ii:0,phase:'Fase 1',item:{id:'q1',question:'¿Qué observas?',scenario:'Caso inicial\nDato A'}},
 {pi:0,ii:1,phase:'Fase 1',item:{id:'q2',question:'¿Qué significa?',scenario:'Caso ampliado\nDato A y B',expectedSolution:'NO DEBE PROYECTARSE'}},
 {pi:1,ii:0,phase:'Fase 2',item:{id:'q3',question:'¿Qué concluyes?',scenario:'Caso inicial\nDato A'}},
 {pi:2,ii:0,phase:'Fase 3',item:{id:'q4',question:'¿Cómo transfieres?',scenario:'Caso nuevo'}}
];

test('contexts show only the active and already presented scenarios, coalescing exact duplicates',()=>{
 const model=contexts(rows,{activeIndex:2});
 assert.equal(model.active.id,'item:q1');
 assert.equal(model.active.isCurrent,true);
 assert.deepEqual(model.active.references.map(row=>row.label),['Fase 1 · Pregunta 1','Fase 2 · Pregunta 1']);
 assert.equal(model.groups.length,1);
 assert.equal(model.groups[0].text,'Caso ampliado\nDato A y B');
 assert.equal(model.all.some(row=>row.text==='Caso nuevo'),false,'un caso futuro no debe asomarse');
 assert.equal(JSON.stringify(model).includes('NO DEBE PROYECTARSE'),false,'no debe leer ni serializar la solución privada');
});

test('active context follows the current item when a workshop changes case',()=>{
 const model=contexts(rows,{activeIndex:3});
 assert.equal(model.active.text,'Caso nuevo');
 assert.deepEqual(model.active.references.map(row=>row.label),['Fase 3 · Pregunta 1']);
 assert.deepEqual(model.groups.map(group=>group.text),['Caso inicial\nDato A','Caso ampliado\nDato A y B']);
});

test('chat case resolution uses item identity and refuses ambiguous question-text matches',()=>{
 const duplicateRows=[
  {pi:0,ii:0,phase:'Fase 1',item:{id:'same_a',question:'¿Qué observas?',scenario:'Contexto A'}},
  {pi:1,ii:0,phase:'Fase 2',item:{id:'same_b',question:'¿Qué observas?',scenario:'Contexto B'}}
 ];
 const model=contexts(duplicateRows,{activeIndex:1});
 assert.equal(contextForQuestion(duplicateRows,{itemId:'same_b',t:'¿Qué observas?'},model).group.text,'Contexto B');
 assert.equal(contextForQuestion(duplicateRows,{phaseIndex:0,itemIndex:0,t:'¿Qué observas?'},model).group.text,'Contexto A');
 assert.equal(contextForQuestion(duplicateRows,{t:'¿Qué observas?'},model),null,'el texto repetido no identifica un caso');
 const legacyRows=[{pi:0,ii:0,phase:'Fase única',item:{question:'Única',scenario:'Caso histórico'}}];
 const legacyModel=contexts(legacyRows,{activeIndex:0});
 assert.equal(contextForQuestion(legacyRows,{t:'Única'},legacyModel).group.text,'Caso histórico');
});

test('completed sessions have no active case and expose only contexts that were worked',()=>{
 const model=contexts(rows,{completed:true,activeIndex:-1});
 assert.equal(model.active,null);
 assert.deepEqual(model.all.map(row=>row.text),['Caso inicial\nDato A','Caso ampliado\nDato A y B','Caso nuevo']);
 assert.equal(model.all.some(row=>row.isCurrent),false);
});

test('items without a scenario do not create a case context',()=>{
 assert.deepEqual(contexts([{pi:0,ii:0,phase:'Fase',item:{id:'q',scenario:'  '}}],{activeIndex:0}),{
  active:null,groups:[],all:[],hasCases:false,completed:false
 });
});
