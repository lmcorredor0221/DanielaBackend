import test from 'node:test';
import assert from 'node:assert/strict';
import {AiRuntime} from '../dist/services/ai-runtime.js';
import {guidedMaterial,materialSchema,validateMaterial,generateVariant,workshopPayload} from '../dist/application/remediation/group-material.js';
import {checkPermissions,fingerprint} from '../dist/application/remediation/group-scope.js';
import {GroupDelivery,requested} from '../dist/application/remediation/group-delivery.js';
import {GroupReinforcement,groupConfirm,groupPrepare} from '../dist/application/remediation/group-reinforcement.js';

const links={competencies:[{id:'cp',name:'Testing claims'}],concepts:[{id:'co',name:'Plant growth'}],
 objectives:[{id:'o',name:'Design a fair test'}],criteria:[{id:'c',name:'Identify a confounding variable.'}]};
const target={links,source:'How should a class compare light and growth?',scenario:'The plants grow at different rates.',
 language:'en',state:'understanding',grade:'8',partial:false,hint:'What conditions differ?'};
const material=guidedMaterial(target);
const plan={id:'plan',studentId:'one',sourceRevision:8,sourceSessionId:'s',subjectId:'plants',gaps:[
 {sourceItemId:'q1',diagnosis:'NOT_ACHIEVED',competencyIds:['cp'],conceptIds:['co'],learningObjectiveIds:['o'],criterionIds:['c']}]};
const p={tenantId:'school',userId:'teacher',role:'docente'};

test('El mínimo de cierre conserva tareas distintas, alineadas y una única recuperación',()=>{
 const checks=[1,2].map(i=>({question:'What is the control variable in experiment '+i+'?',
   scenario:'Use a different set of plants for trial '+i+'.',expected:'Keep the volume of water constant.',hints:material.hints}));
 const draft=workshopPayload(plan,target,{...material,checks},'class',Date.now()+60000,null,[target.source],25);
 const items=draft.config.phases[0].items;
 const parts=draft.publication.recoveryBlueprint.roots[0].subItems;
 assert.equal(items.length,3);
 assert.deepEqual(parts.map(p=>p.remediationItemId),items.map(i=>i.id));
 assert.equal(parts.reduce((n,p)=>n+p.weightBps,0),10000);
 assert.ok(items.every(i=>i.curriculum.curriculumCriterionIds[0]==='c'));
 assert.equal(draft.publication.weight,0);
});

test('El caso nuevo conserva criterio curricular, titular, rúbrica independiente y práctica sin peso',()=>{
 const content=workshopPayload(plan,target,material,'class',Date.now()+60000,null,[target.source],25);
 assert.equal(content.config.language,'en');
 assert.deepEqual(content.publication.recipientStudentIds,['one']);
 assert.equal(content.publication.weight,0);
 assert.equal(content.publication.isGraded,false);
 assert.equal(content.publication.notify,false);
 assert.equal(content.publication.recoveryBlueprint.roots[0].sourceItemId,'q1');
 const item=content.config.phases[0].items[0];
 assert.deepEqual(item.curriculum.curriculumCriterionIds,['c']);
 assert.deepEqual(item.curriculum.criterionIds,['transfer']);
 assert.equal(item.hints.length,3);
 assert.notEqual(item.question,target.source);
});
test('Autonomía y comprensión generan consignas distintas en el idioma de la asignatura',()=>{
 const math={...target,links:{...links,criteria:[{id:'z',name:'Contrasta dos precios mediante un factor de escala.'}]},state:'autonomy',language:'es'};
 const m=guidedMaterial(math);
 assert.match(m.question,/sin pistas/);
 assert.match(m.expected,/triple/);
 validateMaterial(materialSchema.parse(m),[],math);
 assert.throws(()=>validateMaterial(m,[],target),/idioma/);
 assert.throws(()=>validateMaterial({...material,question:'Describe the water temperature change.',expected:'The temperature changes near the window.'},[],target),/criterio/);
 assert.throws(()=>validateMaterial(material,[material.question],target),/pregunta/);
 assert.throws(()=>validateMaterial({...material,hints:Array(3).fill('A repeated hint')},[],target),/pistas/);
 assert.throws(()=>validateMaterial({...material,opening:material.expected},[],target),/respuesta/);
});
test('La preparación no acepta planes, revisiones ni permisos inyectados y exige aprobación explícita',()=>{
 assert.throws(()=>checkPermissions({...p,role:'estudiante'},['tutor']),{status:403});
 assert.equal(groupConfirm.safeParse({batchId:'x',material,teacherConfirmed:false,reviseDraft:false}).success,false);
 const request={sectionId:'class',focusId:'focus',cutId:'',studentIds:['one'],signature:'abc',requestId:'r1',
  resources:['tutor'],strategy:'Pide justificar el cambio',mode:'guided',dueDate:Date.now()+60000};
 assert.equal(groupPrepare.safeParse(request).success,true);
 assert.equal(groupPrepare.safeParse({...request,planId:'foreign'}).success,false);
 assert.notEqual(fingerprint([plan]),fingerprint([{...plan,sourceRevision:9}]));
 assert.equal(requested(request,{tutor:'PAUSED'},'tutor'),false);
 assert.equal(requested(request,{blocked:'review'},'tutor'),false);
 assert.equal(requested(request,{},'workshop'),false);
});
test('IA usa intención y evidencia agregada, rechaza resultados incompletos y no recibe el listado',async t=>{
 t.mock.method(AiRuntime,'forTenant',async()=>({config:{activeProvider:'mock'}}));
 const response={status:'COMPLETED',output:{reply:JSON.stringify(material)}};
 const call=t.mock.method(AiRuntime,'dispatch',async()=>response);
 const result=await generateVariant(p,target,'Comparar los grupos','g',[3,3,2]);
 assert.deepEqual(result,material);
 const prompt=JSON.parse(call.mock.calls[0].arguments[0].input.prompt);
 assert.deepEqual(prompt.helpCounts,[3,3,2]);assert.equal(prompt.strategy,'Comparar los grupos');
 assert.equal(prompt.studentIds,undefined);
 response.output.reply='{}';
 await assert.rejects(generateVariant(p,target,'Comparar los grupos','g2',[2]),{code:'GROUP_GENERATION_FAILED'});
});
test('Una entrega fallida de seis permite reintento selectivo sin duplicar las otras cinco',async t=>{
 const records=new Map(),calls=[];
 const client={async query(sql,args){
  if(!sql.includes('map_reinforcement_deliveries'))return {rows:[]};
  const key=args[2]+'/'+args[3];
  if(sql.includes("SET status='RUNNING'")){
   if(records.get(key)==='ASSIGNED'||records.get(key)==='RUNNING')return {rowCount:0};
   records.set(key,'RUNNING');return {rowCount:1};
  }
  records.set(key,args[5]);return {rowCount:1};
 }};
 const service=new GroupReinforcement(client);
 for(const r of ['workshop','tutor'])t.mock.method(GroupDelivery.prototype,r,async(_p,_b,_id,s)=>{
  calls.push(s.planId+'/'+r);
  if(calls.length===6)throw Object.assign(new Error('Interrupción local'),{status:409});
  return {resourceId:'r',assignmentId:'a'};
 });
 async function run(){
  for(const planId of ['a','b','c'])for(const r of ['workshop','tutor'])await service.issue(p,'group',{}, {planId},r,true);
 }
 await run();assert.equal([...records.values()].filter(s=>s==='ASSIGNED').length,5);
 await Promise.all([run(),run()]);
 assert.equal(calls.length,7);
 assert.deepEqual(calls.slice(-2),['c/tutor','c/tutor']);
 assert.equal([...records.values()].filter(s=>s==='ASSIGNED').length,6);
});
