import test from 'node:test';
import assert from 'node:assert/strict';
import {resolvePriorItemDependencyIds,resolvePriorItemLearningContext} from '../dist/application/workshop-learning-context.js';
import {normalizeWorkshopConfig} from '@plataforma/domain';

const config={phases:[
 {name:'Observar',items:[{id:'q1',question:'¿Qué observaste?'},{id:'q2',question:'¿A quién afecta?'}]},
 {name:'Integrar',items:[{id:'q3',question:'¿Cómo se relaciona con tu reto?',contextDependencyIds:['q1','q2']},{id:'q4',question:'Propón un ajuste.'}]}
]};

test('prior context selects only configured earlier items and the latest response per item',()=>{
 assert.deepEqual(resolvePriorItemDependencyIds(config,'q3'),['q1','q2']);
 const context=resolvePriorItemLearningContext(config,'q3',[
  {itemId:'q1',response:'respuesta inicial'},
  {itemId:'q2',response:'El grupo afectado son estudiantes nuevos.'},
  {itemId:'q1',response:'corrección contextual más reciente'},
  {itemId:'q4',response:'respuesta futura que no debe aparecer'}
 ]);
 assert.deepEqual(context.map(row=>row.response),['corrección contextual más reciente','El grupo afectado son estudiantes nuevos.']);
 assert.deepEqual(context.map(row=>row.source),['CONFIGURED_DEPENDENCY','CONFIGURED_DEPENDENCY']);
 assert.ok(context.every(row=>row.phase<3));
 assert.ok(!JSON.stringify(context).includes('respuesta futura'));
});

test('legacy default dependency is only the immediately previous item in the same phase',()=>{
 const legacy={phases:[{items:[{id:'a'},{id:'b'}]},{items:[{id:'c'},{id:'d'}]}]};
 assert.deepEqual(resolvePriorItemDependencyIds(legacy,'b'),['a']);
 assert.deepEqual(resolvePriorItemDependencyIds(legacy,'c'),[]);
 assert.deepEqual(resolvePriorItemDependencyIds(legacy,'d'),['c']);
});

test('config rejects missing, current, and future context dependencies',()=>{
 for(const reference of ['missing','q2','q3']){
  const invalid={schemaVersion:1,phases:[{items:[{id:'q1'},{id:'q2',contextDependencyIds:[reference]},{id:'q3'}]}]};
  assert.throws(()=>normalizeWorkshopConfig(invalid),/preguntas anteriores/);
 }
});
