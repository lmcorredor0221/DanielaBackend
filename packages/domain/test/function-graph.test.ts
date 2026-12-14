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

test('Graph coherence: forbid contradictions across formula, axes, task, labels and private key',()=>{
 const question='Para f(x) = 3 · 2^x + 1, indica la asíntota horizontal y el corte vertical.';
 const exp={id:'A',family:'EXPONENTIAL',parameters:{a:3,base:2,h:0,k:1},x:{min:-5,max:2,step:1},y:{min:0,max:14,step:2},altText:'Curva exponencial creciente.'};
 const plan={...resource(exp),usage:'SCAFFOLD',trigger:'ON_REQUEST',graph:{version:2,panels:[exp]}};
 const example={...item(question,plan),expectedSolution:'Asíntota y = 1. Intersección (0, 4).'};
 assert.ok(issues(item(question,resource(quadratic))).length);
 assert.deepEqual(issues(example),[]);
 assert.deepEqual(issues({...example,question:'Para f(x)=6·2^(x−1)+1, indica la asíntota horizontal.'}),[]);
 for(const mutation of [{question:question.replace('+ 1','+ 2')},{question:question+' Usa x ≥ 1.'},{expectedSolution:'Asíntota y = 3. (0, 4).'},{question:'Dibuja la gráfica de f(x)=3·2^x+1.'}])
   assert.ok(issues({...example,...mutation}).length,JSON.stringify(mutation));
 const points=graphScene(FunctionGraphSchema.parse(plan.graph)).panels[0].points;
 for(const [x,y] of [[-1,2.5],[0,4],[1,7],[2,13]])assert.ok(points.some(([u,v])=>u===x&&v===y));
 assert.ok(issues(item('A partir de la gráfica cuadrática con vértice en (1, −2), calcula el rango',resource(quadratic))).length);
 assert.ok(issues(item('Compara la curva logarítmica A y la curva trigonométrica B.',resource({...sine,id:'A'},{...log,id:'B'}))).length);
 assert.ok(issues(item('Observa la gráfica.',resource({...quadratic,altText:'El rango es [−4, ∞).'}))).length);
 assert.equal(graphInputs({question:'Lee la gráfica de barras'}),0);
 assert.equal(graphInputs({question:'En la gráfica proporcionada, ¿qué ocurre si x = 0?'}),1);
});
test('The session must not preload a future graph or a locked hint',()=>{
 const phase={items:[item('Indica el rango',{...resource(quadratic),usage:'SCAFFOLD',trigger:'ON_REQUEST'}),{...item('Observa la gráfica',resource(log)),id:'future'}]};
 const view=toStudentView({id:'w',title:'Funciones',subjectId:'s',config:{phases:[phase]}},{id:'as',publishedVersionNumber:1},{currentItemIndex:0});
 assert.doesNotMatch(JSON.stringify(view),/"points"/);
});

test('A restricted domain marks actual endpoints and leaves display limits independent',()=>{
 for(const openMin of [false,true]){
  const panel={...quadratic,variable:'t',parameters:{a:1,h:1,k:2},domain:{min:1,openMin},altText:'Parábola ascendente.'};
  const plan={...resource(panel),graph:{version:2,panels:[panel]}};
  const q=item('Dada f(t)=(t−1)²+2 con t '+(openMin?'>':'≥')+' 1, analiza la gráfica.',plan);
  assert.deepEqual(issues(q),[]);
  const scene=graphScene(FunctionGraphSchema.parse(plan.graph)).panels[0];
  assert.deepEqual(scene.points[0],[1,2]);assert.deepEqual(scene.ends,[openMin?'open':'closed','arrow']);
  assert.ok(scene.points.every(([x,y])=>x>=1&&Math.abs(y-((x-1)**2+2))<1e-8));
  assert.ok(issues({...q,question:q.question.replace('f(t)','f(x)')}).length);
 }
 assert.equal(FunctionGraphSchema.safeParse({version:2,panels:[{...log,parameters:{base:1.000001}}]}).success,false);
 assert.equal(FunctionGraphSchema.safeParse({version:2,panels:[{...quadratic,parameters:{a:1e-6,h:1,k:0}}]}).success,false);
});
test('An optional graph requires an authorized current item and server-side diagnosis',()=>{
 const phase={items:[item('Identifica la curva.',{...resource(quadratic),trigger:'WHEN_STUCK',usage:'SCAFFOLD'})]};
 const render=(session:any)=>toStudentView({id:'a',title:'A',subjectId:'a',config:{phases:[phase]}},{id:'a',publishedVersionNumber:1},session).phases[0].items[0];
 assert.equal(render({requestedGraph:'q'}).supportPlan,undefined);
 assert.equal(render({struggling:true,requestedGraph:'other'}).supportPlan,undefined);
 assert.equal(render({struggling:true}).graphAvailable,true);
 assert.equal(render({struggling:true,requestedGraph:'q'}).supportPlan?.scene?.panels.length,1);
});
test('Canonical item owns visual support on V3/V4 across repeated saves, including previous NONE',async()=>{
 const {normalizeDraftContent}=await import('../dist/index.js');
 const normalize=(row:any)=>normalizeDraftContent({subjectId:'s',config:{phases:[{name:'Fase',items:[JSON.parse(JSON.stringify(row))]}]}}).config.phases[0].items[0];
 for(const version of [3,4]){
  const spec={version,responseType:'OPEN_TEXT',evidencePolicy:'NONE',supportPlanMode:'CUSTOM',
    requirements:[{id:'r',criterionId:'a',label:'Rango',description:'Describe el rango.'}],
    ...(version===4?{componentScoring:{version:1,components:[{id:'c',label:'Gráfica',criterionId:'a',requirementIds:['r'],weightBps:10000,
     levels:[0,5000,10000].map((achievementBps,i)=>({id:'l'+i,label:'Nivel '+i,achievementBps,descriptor:'Descriptor del nivel '+i})),defaultPartialLevelId:'l1'}]}}:{})};
  for(const plan of [resource(quadratic),{type:'TABLE',trigger:'INITIAL',usage:'REQUIRED_INPUT',columns:['Tiempo'],rows:['Uno'],values:[['3']]}]){
    const original={...item('Lee el dato.',plan),supportPlanMode:'CUSTOM',curriculum:{criterionIds:['a']},assessmentSpec:spec};
    const first=normalize(original);
    assert.equal(first.assessmentSpec.version,version);
    assert.equal(first.assessmentSpec.supportPlanMode,undefined);assert.equal(first.supportPlan.type,plan.type);
    assert.deepEqual(normalize(first),first);
    assert.equal(normalize({...original,assessmentSpec:{...spec,supportPlan:{type:'NONE'},supportPlanMode:undefined}}).supportPlan.type,plan.type);
    assert.equal(normalize({...original,supportPlan:undefined,assessmentSpec:{...spec,supportPlan:plan}}).supportPlan.type,plan.type);
    assert.throws(()=>normalize({...original,supportPlan:undefined}));
    assert.throws(()=>normalize({...original,assessmentSpec:{...spec,supportPlan:resource(log)}}));
  }
 }
});

test('Workshop reference values, review invalidation and mixed intentions',async()=>{
 const {readFileSync}=await import('node:fs');
 const {auditAuthoringResourceMath,graphSuggestion}=await import('../dist/index.js');
 const [one,two,three,four,five]=JSON.parse(readFileSync(new URL('../../../e2e/fixtures/graph-questions.json',import.meta.url),'utf8')).flatMap((p:any)=>p.items);
 assert.equal(graphSuggestion(two).family,'EXPONENTIAL');
 assert.ok(graphSuggestion(three).blocked);
 assert.ok(graphSuggestion(five).blocked);
 assert.equal(graphInputs({...three,hints:['Observa la gráfica.']}),0);
 assert.ok(issues({...five,supportPlan:one.supportPlan}).length);
 assert.ok(issues({...one,assessmentSpecNeedsReview:{spec:{version:3}}}).includes('AUTHORING_GRAPH_ASSESSMENT_STALE'));
 for(const [row,index,key,value] of [[one,0,'k',-2],[one,0,'a',-1],[four,0,'base',3],[four,1,'a',2]]){
  const changed=structuredClone(row);changed.supportPlan.graph.panels[index].parameters[key]=value;
  assert.equal(auditAuthoringResourceMath({item:changed}).status,'INCONSISTENT');
 }
 const [a,b]=graphScene(four.supportPlan.graph).panels;
 for(const [u,v] of [[1,0],[2,1],[4,2]])assert.ok(a.points.some(([x,y])=>x===u&&y===v));
 assert.ok(a.points.every(([x,y])=>x>0&&Math.abs(y-Math.log2(x))<1e-10));
 assert.ok(b.points.every(([x,y])=>Math.abs(y-Math.sin(x))<1e-10));
 assert.ok(b.points.some(([,y])=>y===1)&&b.points.some(([,y])=>y===-1));
 const original=auditAuthoringResourceMath({item:one});
 assert.notEqual(auditAuthoringResourceMath({item:{...one,hints:['Otra pista']}}).sourceHash,original.sourceHash);
 assert.equal(original.status,'VERIFIED');
});
