import test from 'node:test';
import assert from 'node:assert/strict';
import {defaults,settingsSchema,decide,masteryRows} from '../dist/application/evaluation/mastery.js';

const fact=(category,i)=>({at:i+1,itemId:'q'+i,assignmentId:'a'+i,category,criterion:'one',closedAt:0,open:false,failed:false});
const run=(events,config={})=>decide({...defaults,...config},events.map(fact));

test('Pesos, límites de suficiencia y secuencia de resultados',()=>{
 assert.deepEqual([0,1,2,3,4].map(c=>run([c]).points),[100,85,70,50,0]);
 assert.equal(run([]).state,'Sin evidencia');
 assert.equal(run([4]).action,'review');
 assert.equal(run([4,4]).action,'tutor');
 assert.equal(run([4,4]).state,'Apoyo preventivo');
 assert.equal(run([4,4,0,0]).action,'review');
 assert.equal(run([0,0,4,4]).action,'tutor');
 assert.equal(run([3,3,3,3]).action,'workshop');
 assert.equal(run([3,3,0,0]).action,'review');
 assert.equal(run([0,4,4]).action,'both');
 assert.equal(run([0,0,4,4,4]).state,'Brecha focal');
 assert.equal(run([3,0,0,3]).state,'Sin señal nueva');
 assert.equal(run([0,0,4,4],{target:50}).action,'review');
 assert.equal(run([0,4,4],{priority:'review'}).action,'review');
 assert.equal(run([4,4,0,0,0,0,0]).state,'Sin señal nueva');
 assert.equal(run([4,4],{minimum:2,priority:'workshop'}).action,'workshop');
 for(const bad of [{h2:91},{urgent:75},{minimum:6},{freq:5,window:4},{closure:4},{early:'both'},{verify:'tutor'},{grade:72}])
   assert.equal(settingsSchema.safeParse({...defaults,...bad}).success,false);
});
test('Una ocasión, varios criterios y recursos existentes no confirman por sí solos',()=>{
 const facts=[0,4,4].map(fact);
 assert.equal(decide(defaults,facts.map(f=>({...f,assignmentId:'same'}))).action,'review');
 assert.equal(decide(defaults,facts.map((f,i)=>({...f,criterion:String(i)}))).action,'review');
 assert.equal(decide(defaults,facts.map(f=>({...f,open:true}))).state,'En seguimiento');
 const history=facts.map(f=>({...f,closedAt:4}));
 assert.equal(decide(defaults,history).state,'Superada');
 assert.equal(decide(defaults,[...history,fact(4,5)]).state,'Provisional');
 const prior=[0,0,4,4].map(fact);prior[2].failed=true;
 assert.equal(decide(defaults,prior).state,'Brecha prioritaria');
});
test('Sin duplicar preguntas, prácticas, pendientes, componentes parciales ni objetivos ambiguos',()=>{
 const link={id:'x',name:'Foco'};
 const links={competencies:[link],concepts:[link],criteria:[link],objectives:[link,{...link,id:'y'}]};
 const items=[0,1,2,3,4].map(i=>({...fact(0,i),graded:i!==4,links}));
 const rows=items.map((f,i)=>({...f,studentId:'student',status:'CORRECT',helps:2,sessionStatus:'COMPLETED',published:i!==1,pending:i===2,
   gaps:i===3?[{gapType:'PARTIAL'}]:[]}));
 const result=masteryRows(items,[...rows,rows[0]],defaults);
 assert.equal(result.length,3);
 for(const r of result){
   assert.equal(r.total,4);assert.equal(r.valid,1);assert.equal(r.points,70);
   assert.deepEqual(r.counts,[0,0,1,0,0]);
 }
});
