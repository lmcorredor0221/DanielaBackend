import test from 'node:test';
import assert from 'node:assert/strict';
import {graphInputs,FunctionGraphSchema,ItemSupportPlanSchema,brokenGraphInput,authoringComponentInventory,graphScene} from '@plataforma/contracts';
import {authoringIntegrityFindings, toStudentView} from '../dist/index.js';

const axes={x:{min:-3,max:5,step:1},y:{min:-5,max:5,step:1}};
const quadratic={id:'A',family:'QUADRATIC',parameters:{a:1,h:1,k:-4},...axes,altText:'Parábola con marcas unitarias.'};
const log={id:'A',family:'LOG',parameters:{base:2},...axes,altText:'Curva que se aproxima al eje vertical.'};
const sine={id:'B',family:'SINE',parameters:{a:1,omega:1,phi:0,k:0},...axes,x:{min:-7,max:7,step:1},altText:'Onda periódica.'};
const resource=(...panels:any[])=>({type:'FUNCTION_GRAPH',trigger:'INITIAL',usage:'REQUIRED_INPUT',graph:{version:1,panels}});
const item=(question:string,supportPlan?:any)=>({id:'q',question,hints:[],expectedSolution:'PRIVATE_REFERENCE',supportPlan});
const issues=(v:any)=>authoringIntegrityFindings({phases:[{items:[v]}]}).map(r=>r.code);

test('Graph intent: Q1, Q4 and counterexamples including student production',()=>{
 for(const [text,n] of [
  ['A partir de la gráfica, escribe el dominio y el rango.',1],['Observa la gráfica siguiente.',1],
  ['Indica primero los de la gráfica A y luego los de la gráfica B.',2],
  ['Read the graph below',1],['Observe les deux graphiques.',2],['Observe o gráfico.',1],
  ['Indica dónde su gráfica corta el eje vertical.',0],['Determina el dominio sin usar la gráfica.',0],
  ['Dibuja dos gráficas de ejemplo.',0],['Traza la gráfica a partir de la fórmula.',0],['Sketch both curves.',0],
  ['Elabora su gráfica en el plano cartesiano.',0],['Draw the graph of f(x).',0]
 ])assert.equal(graphInputs({question:text}),n,String(text));
 const a=item('A partir de la gráfica, indica el rango.');
 assert.ok(issues(a).includes('AUTHORING_REQUIRED_MATERIAL_MISSING'));
 assert.ok(issues({...a,supportPlan:{type:'TEXT',usage:'REQUIRED_INPUT',trigger:'INITIAL',content:'Una curva.'}}).includes('AUTHORING_MATERIAL_TYPE_MISMATCH'));
 assert.deepEqual(issues({...a,supportPlan:resource(quadratic)}),[]);
 assert.ok(issues(item('Compara las gráficas A y B.',resource(log))).includes('AUTHORING_GRAPH_PANEL_MISSING'));
 assert.deepEqual(issues(item('Compara las gráficas A y B.',resource(log,sine))),[]);
 const row=authoringComponentInventory({activity:{activityId:'test'},item:a,stage:'QUESTION_ITEM'}).find(r=>r.component==='RESOURCE');
 assert.equal(row?.state,'MISSING');
});
test('Graph clauses reject inconsistent axes, input constraints and arbitrary fields',()=>{
 for(const invalid of [
  resource(),resource(sine),resource(log,log),resource({...quadratic,parameters:{a:0,h:1,k:-4}}),
  resource({...log,parameters:{base:1}}),resource({...log,x:{min:0,max:4,step:0}}),
  resource({...quadratic,svg:'<script>'}),resource({...log,altText:'<img onerror=...>'}),
  resource({...quadratic,parameters:{a:1,h:1,k:Infinity}}),
  {...resource(log),trigger:'ON_REQUEST'}, {...resource(log),graph:undefined}
 ])assert.equal(ItemSupportPlanSchema.safeParse(invalid).success,false,JSON.stringify(invalid));
 const v=item('Compara las gráficas A y B.',resource(log));
 assert.equal(brokenGraphInput({},v),true);
 assert.equal(brokenGraphInput({},item('A partir de la gráfica, indica el rango')),false);
});
test('Geometry is scoped, immutable and excludes private formulas in the student DTO',()=>{
 const phase={name:'Lectura',supportPlan:{questionIds:['q'],plan:resource(log,sine)},items:[
  item('Compara las gráficas A y B.'),{...item('Responde'),id:'other'}]};
 const view=toStudentView({id:'w',title:'Funciones',subjectId:'s',config:{phases:[phase]}},{id:'as',publishedVersionNumber:1});
 const [first,other]=view.phases[0].items;
 assert.equal(other.supportPlan,undefined);
 assert.doesNotMatch(JSON.stringify(view),/parameters|family|PRIVATE_REFERENCE|expectedSolution/);
 const [a,b]=first.supportPlan!.scene!.panels;
 assert.ok(a.points.every(([x])=>x>0));
 assert.ok(b.points.every(([,y])=>Math.abs(y)<=1));
 assert.ok(b.points.some(([,y])=>y>0.999));
 const [q]=graphScene(FunctionGraphSchema.parse(resource(quadratic).graph)).panels;
 assert.deepEqual(q.points[80],[1,-4]);
 assert.deepEqual(q.points[0],[-2,5]);
 assert.deepEqual(q.points.at(-1),[4,5]);
});
