import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeWorkshopConfigPatch} from '../src/pedagogy/workshop-config.ts';
import {authoringIntegrityDeltaFindings} from '../src/pedagogy/authoring-diagnostics.ts';

const item=(id:string,q=id)=>({id,question:q,expectedSolution:'ok'});
const phase=(name:string,...items:any[])=>({name,items});

test('C09-03 ITEM ADD appends, while ITEM REPLACE targets an existing identity only',()=>{
 const base={phases:[phase('A',item('a','A1'),item('b','B1')),phase('B',item('c','C1'))]};
 const added=mergeWorkshopConfigPatch(base,{item:item('new','N')},{scope:'ITEM',targetPhaseIndex:0,itemAction:'ADD'});
 assert.deepEqual(added.phases[0].items.map((x:any)=>x.id),['a','b','new']);
 const replaced=mergeWorkshopConfigPatch(base,{item:item('b','B2')},{scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'b'});
 assert.deepEqual(replaced.phases[0].items.map((x:any)=>x.question),['A1','B2']);
 assert.equal(replaced.phases[1].items[0].question,'C1');assert.equal(base.phases[0].items[1].question,'B1');
 assert.throws(()=>mergeWorkshopConfigPatch(base,{item:item('new')},{scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'missing'}),/pregunta de destino/);
 assert.throws(()=>mergeWorkshopConfigPatch(base,{item:item('b','overwrite')},{scope:'ITEM',targetPhaseIndex:0,itemAction:'ADD'}),/duplicado/);
});

test('C09-03 PHASES with a target replaces one middle phase and preserves other phases',()=>{
 const base={phases:[phase('Entrada',item('a')),phase('Aplicación',item('b'),item('c')),phase('Cierre',item('d'))]};
 const result=mergeWorkshopConfigPatch(base,{phases:[phase('Aplicación 2',item('b','B2'),item('c','C2'))]},
  {scope:'PHASES',targetPhaseIndex:1});
 assert.deepEqual(result.phases.map((x:any)=>x.name),['Entrada','Aplicación 2','Cierre']);
 assert.deepEqual(result.phases[0],base.phases[0]);assert.deepEqual(result.phases[2],base.phases[2]);
 assert.throws(()=>mergeWorkshopConfigPatch(base,{phases:[phase('X',item('b'))]},{scope:'PHASES',targetPhaseIndex:3}),/fase de destino/);
 assert.throws(()=>mergeWorkshopConfigPatch(base,{phases:[phase('X',item('d'))]},{scope:'PHASES',targetPhaseIndex:1}),/identificador ajeno/);
});

test('C09-06 permite reparar por partes un borrador legacy sin ocultar la integridad global',()=>{
 const before={phases:[phase('Legacy',item('legacy','Observa el apoyo visual de esta fase y explica con tus palabras cómo llegaste a tu resultado y por qué funciona.')),
   phase('Nueva',item('second','Pregunta concreta'))]};
 delete (before.phases[0].items[0] as any).expectedSolution;
 const after=mergeWorkshopConfigPatch(before,{item:item('added','Pregunta nueva y específica')},
   {scope:'ITEM',targetPhaseIndex:1,itemAction:'ADD'});
 assert.deepEqual(authoringIntegrityDeltaFindings(before,after,{scope:'ITEM',targetPhaseIndex:1,itemAction:'ADD'}),[]);
 assert.ok(authoringIntegrityDeltaFindings(after,after,{scope:'FULL'}).some(f=>f.path==='phases[0].items[0].expectedSolution'),
   'la aceptación global conserva bloqueos heredados para revisión y publicación');
});

test('C09-06 el destino debe quedar íntegro aunque el mismo hallazgo ya existiera antes',()=>{
 const before={phases:[phase('A',item('replace','Observa el apoyo visual de esta fase y explica con tus palabras cómo llegaste a tu resultado y por qué funciona.'))]};
 delete (before.phases[0].items[0] as any).expectedSolution;
 const unresolved=structuredClone(before);
 const unresolvedFinding=authoringIntegrityDeltaFindings(before,unresolved,
   {scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'replace'});
 assert.ok(unresolvedFinding.some(f=>f.path==='phases[0].items[0].expectedSolution'));
 const repaired=mergeWorkshopConfigPatch(before,{item:item('replace','Pregunta específica corregida')},
   {scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'replace'});
 assert.deepEqual(authoringIntegrityDeltaFindings(before,repaired,
   {scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'replace'}),[]);
});

test('C09-06 una generación selectiva bloquea hallazgos nuevos fuera del destino y fases defectuosas',()=>{
 const before={phases:[phase('A',item('a','Pregunta original')),phase('B',item('b','Pregunta original B'))]};
 const after=mergeWorkshopConfigPatch(before,{item:item('new','Nueva pregunta')},{scope:'ITEM',targetPhaseIndex:0,itemAction:'ADD'});
 after.phases[1].items[0].question='';
 assert.ok(authoringIntegrityDeltaFindings(before,after,{scope:'ITEM',targetPhaseIndex:0,itemAction:'ADD'})
   .some(f=>f.code==='AUTHORING_QUESTION_EMPTY'&&f.path==='phases[1].items[0]'));
 const phaseBefore={phases:[phase('A',item('a','Pregunta original'))]};
 const phaseAfter=mergeWorkshopConfigPatch(phaseBefore,{phases:[phase('A',item('a','Pregunta nueva'))]},
   {scope:'PHASES',targetPhaseIndex:0});
 delete phaseAfter.phases[0].items[0].expectedSolution;
 assert.ok(authoringIntegrityDeltaFindings(phaseBefore,phaseAfter,{scope:'PHASES',targetPhaseIndex:0})
   .some(f=>f.path==='phases[0].items[0].expectedSolution'));
});
