import {AUTHORING_REVIEW_CONTRACT_VERSION} from '@plataforma/contracts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {ensureIncrementalPedagogicalQuality,incrementalManifestMatches,localReviewProjection,relationReviewProjection,reviewUnitDesignHash} from '../src/application/authoring/incremental-quality.service.js';
import {sealPedagogicalReview,hasTrustedPedagogicalReview,hasTrustedPartialPedagogicalReview,generatedReviewMatchesSnapshot,trustedPedagogicalReviewUnits,refreshPedagogicalReview,sealReviewUnitCheckpoint,hasTrustedReviewUnitCheckpoint,AUTHORING_REVIEW_UNIT_PIPELINE_VERSION} from '../src/application/authoring/review-quality.service.js';
import {authoringIntegrityFindings,pedagogicalContentHash,diagnoseWorkshopAuthoring,canonicalAuthoringJson,compileActivityContextDependencies,mergeWorkshopConfigPatch} from '@plataforma/domain';

const question=(id:string)=>({id,question:'Resuelve x + 2 = 5.',expectedSolution:'x = 3',hints:['Resta 2 en ambos lados.']});
const fixture=()=>({phases:[{name:'Legacy',items:[{id:'legacy',question:'Interpreta el gráfico siguiente.'}]},{name:'Destino',items:[question('target')]}]});
const target={scope:'ITEM',targetPhaseIndex:1,itemAction:'REPLACE' as const,targetItemId:'target'};
const scenarioBlocker=(prompt:any,message:string)=>{
 const payload=JSON.parse(prompt.userPrompt),source=payload.citationRules.validSources.find((row:any)=>row.field==='scenario'&&row.text==='Dato inicial.');
 return {severity:'BLOCKER',code:'INCOMPLETE',sourceId:source?.sourceId,quote:'Dato inicial.',message,suggestedAction:'Corregir dato.'};
};
const review=async(base:any,value:any=base,selection:any=target,calls:any[]=[])=>ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value,context:{},scope:selection.scope,maxRepairs:0,
  selectiveReview:{baseConfig:base,target:selection},run:async(stage,unit,prompt)=>{calls.push(JSON.parse(prompt.userPrompt).reviewUnit);return {status:'PASS',issues:[]}}} as any);

test('P1b: revisa únicamente el destino íntegro; conserva pendientes y no emite manifiesto global',async()=>{
 const base=fixture(),calls:any[]=[];const out=await review(base,base,target,calls);
 assert.deepEqual(calls,[{kind:'ITEM',id:'target'}]);
 assert.equal(out.manifest.coverage,'PARTIAL');assert.equal(out.manifest.relations.state,'NOT_REVIEWED');
 assert.deepEqual(out.manifest.pendingIntegrity,authoringIntegrityFindings(out.value));
 assert.deepEqual(out.value.phases[0],base.phases[0]);assert.equal(incrementalManifestMatches(out.value,out.manifest),false);
});

test('P1b: dependencias íntegras también se revisan; errores heredados dependientes y nuevos fuera del destino bloquean antes del LLM',async()=>{
 const base:any=fixture();base.phases[1].items.push({...question('dependent'),contextDependencyIds:['target']});
 const calls:any[]=[];const out=await review(base,base,{...target,targetItemId:'dependent'},calls);
 assert.deepEqual(calls.map(c=>c.id),['target','dependent']);assert.equal(out.manifest.units.length,2);
 for(const mutate of [(v:any)=>v.phases[1].items[1].contextDependencyIds=['legacy'],
   (v:any)=>v.phases[1].items[1].contextDependencyIds=['absent'],
   (v:any)=>v.phases[1].items[1].activityPlan={prerequisiteActivityIds:['missing_activity']},
   (v:any)=>v.phases[1].items[0].expectedSolution='',
   (v:any)=>v.phases[1].items[1].expectedSolution='',
   (v:any)=>v.phases[0].items[0].question='']){
   const changed=structuredClone(base);mutate(changed);const attempted:any[]=[];
   await assert.rejects(review(base,changed,{...target,targetItemId:'dependent'},attempted));assert.equal(attempted.length,0);
 }
});

test('P1b: fase focal revisa todas sus preguntas; sin baseline autorizado y con FULL sigue bloqueado',async()=>{
 const base:any=fixture();base.phases[1].items.push(question('second'));
 const out=await review(base,base,{scope:'PHASES',targetPhaseIndex:1});assert.equal(out.manifest.units.length,2);
 for(const scope of ['ITEM','FULL','REVIEW'])await assert.rejects(ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:base,context:{},scope,run:async()=>assert.fail('No debe invocar al LLM')}),{code:'AUTHORING_CONTENT_INCOMPLETE'});
 await assert.rejects(review(base,base,{scope:'FULL'}),{code:'AUTHORING_CONTENT_INCOMPLETE'});
});

test('P1b: recibo parcial permite reutilizar unidades auténticas, nunca aprobar ni recuperar una revisión global',async()=>{
 const out=await review(fixture());
 const config={...out.value,pedagogicalReview:{version:3,status:'PARTIAL',issues:out.issues,contentHash:pedagogicalContentHash(out.value),manifest:out.manifest}};
 const sealed=sealPedagogicalReview(config,'tenant','draft','GENERATED_OPERATION:fixture');
 assert.ok(sealed.pedagogicalReview.serverReceipt);assert.equal(hasTrustedPedagogicalReview(sealed,'tenant','draft'),false);
 assert.equal(hasTrustedPartialPedagogicalReview(sealed,'tenant','draft'),true);
 assert.equal(generatedReviewMatchesSnapshot(sealed,sealed.pedagogicalReview,2,2),false);
 assert.equal(trustedPedagogicalReviewUnits(sealed,'tenant','draft')?.length,1);
 assert.equal(trustedPedagogicalReviewUnits(sealed,'other','draft'),undefined);
 assert.equal(trustedPedagogicalReviewUnits(sealed,'tenant','other'),undefined);
 const forged=structuredClone(sealed);forged.pedagogicalReview.status='PASS';
 assert.equal(hasTrustedPedagogicalReview(forged,'tenant','draft'),false);assert.equal(trustedPedagogicalReviewUnits(forged,'tenant','draft'),undefined);
 assert.equal(sealPedagogicalReview(forged,'tenant','draft','RECOVERED_OPERATION:fixture').pedagogicalReview.serverReceipt.signature,sealed.pedagogicalReview.serverReceipt.signature);
 const changed=structuredClone(config);changed.phases[1].items[0].question='Modificada';
 assert.equal(sealPedagogicalReview(changed,'tenant','draft','GENERATED_OPERATION:fixture').pedagogicalReview.serverReceipt,undefined);
 const stale=structuredClone(sealed);stale.phases[1].items[0].question='Modificada';assert.equal(hasTrustedPartialPedagogicalReview(stale,'tenant','draft'),false);
 for(const mutate of [(v:any)=>v.pedagogicalReview.manifest.pendingIntegrity=[],(v:any)=>v.pedagogicalReview.manifest.units=[],
   (v:any)=>v.pedagogicalReview.manifest.relations.state='PASS']){
   const altered=structuredClone(config);mutate(altered);
   assert.equal(sealPedagogicalReview(altered,'tenant','draft','GENERATED_OPERATION:fixture').pedagogicalReview.serverReceipt,undefined);
 }
 assert.ok(diagnoseWorkshopAuthoring(sealed,'Prueba','ACCEPTANCE').findings.some(f=>f.code==='PEDAGOGICAL_REVIEW_PARTIAL'&&f.severity==='ERROR'));
 await assert.rejects(refreshPedagogicalReview({tenantId:'tenant',userId:'teacher'},{id:'draft',revision:2,config:sealed},async()=>assert.fail('No debe llamar al LLM')),{code:'AUTHORING_CONTENT_INCOMPLETE'});
});

test('P1b: reparación local conserva fases ajenas y dependencias solo admiten revisión sin reparación',async()=>{
 const base:any=fixture();base.phases[1].items[0].scenario='Dato inicial.';
 let repairs=0;
 const out=await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:base,context:{},scope:'ITEM',maxRepairs:1,
  selectiveReview:{baseConfig:base,target},run:async(stage,unit,prompt)=>{
   const input=JSON.parse(prompt.userPrompt);
   if(stage==='PEDAGOGICAL_REPAIR'){repairs++;return [{path:'phases[1].items[0].scenario',value:'Dato corregido.'}]}
   return input.content.phases[1].items[0].scenario==='Dato inicial.'?{status:'NEEDS_REVIEW',issues:[scenarioBlocker(prompt,'Dato controlado incompleto.')]}:{status:'PASS',issues:[]};
  }});
 assert.equal(repairs,1);assert.equal(out.value.phases[1].items[0].scenario,'Dato corregido.');assert.deepEqual(out.value.phases[0],base.phases[0]);
 base.phases[1].items.push({...question('dependent'),contextDependencyIds:['target']});let dependencyRepairs=0;
 await assert.rejects(ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:base,context:{},scope:'ITEM',maxRepairs:2,
  selectiveReview:{baseConfig:base,target:{...target,targetItemId:'dependent'}},run:async(stage,unit,prompt)=>{
   if(stage==='PEDAGOGICAL_REPAIR')dependencyRepairs++;
   return {status:'NEEDS_REVIEW',issues:[scenarioBlocker(prompt,'Dependencia incompleta.')]};
  }}),{code:'AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED'});
 assert.equal(dependencyRepairs,0);assert.equal(base.phases[1].items[0].scenario,'Dato inicial.');
});

test('P10-04a: recupera el último parche verificado y el dictamen sin promover candidato parcial',async()=>{
 const base:any=fixture();base.phases[1].items[0].scenario='Dato inicial.';
 const saved:any[]=[];let firstReviewCount=0;
 await assert.rejects(ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:base,context:{course:'Cálculo'},scope:'ITEM',maxRepairs:1,
  selectiveReview:{baseConfig:base,target},persistReviewUnitCheckpoint:async(checkpoint)=>{saved.push(structuredClone(checkpoint))},run:async(stage,unit,prompt)=>{
   const input=JSON.parse(prompt.userPrompt);
   if(stage==='PEDAGOGICAL_REPAIR')return [{path:'phases[1].items[0].scenario',value:'Dato corregido.'}];
   firstReviewCount++;
   if(input.content.phases[1].items[0].scenario==='Dato corregido.')throw Object.assign(new Error('fallo controlado después de guardar el parche'),{code:'AUTHORING_REVIEW_INCONSISTENT'});
   return {status:'NEEDS_REVIEW',issues:[scenarioBlocker(prompt,'Dato controlado incompleto.')]};
  }}),{code:'AUTHORING_REVIEW_INCONSISTENT'});
 const patched=saved.findLast(checkpoint=>checkpoint.checkpointState==='PATCHED');
 assert.deepEqual(saved.map(checkpoint=>checkpoint.checkpointState),['REVIEWED_BLOCKED','PATCHED'],
  'el dictamen bloqueante y la última salida aceptada se guardan antes de la siguiente revisión');
 assert.ok(patched,'el resultado normalizado queda persistido al aceptar el parche');
 const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,tenantId:'tenant',draftId:'draft',operationId:'op',baseRevision:3,
  requestHash:'r'.repeat(64),scope:'ITEM',targetPhaseIndex:1,provider:'mock',model:'fixture',runtimeConfigVersion:1,reviewContractVersion:AUTHORING_REVIEW_CONTRACT_VERSION};
 const signedPatch=sealReviewUnitCheckpoint({...binding,...patched});assert.equal(hasTrustedReviewUnitCheckpoint(signedPatch,binding),true);
 const recoveredCalls:any[]=[];let recoveryVerdict:any;
 const recovered=await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:base,context:{course:'Cálculo'},scope:'ITEM',maxRepairs:1,
  selectiveReview:{baseConfig:base,target},trustedReviewUnitCheckpoints:{target:signedPatch},
  persistReviewUnitCheckpoint:async(checkpoint)=>{saved.push(structuredClone(checkpoint));recoveryVerdict=checkpoint},run:async(stage,unit,prompt)=>{
   recoveredCalls.push(stage);const input=JSON.parse(prompt.userPrompt);
   assert.equal(input.content.phases[1].items[0].scenario,'Dato corregido.','reanudar conserva el último parche sin repetir la reparación');
   return {status:'PASS',issues:[]};
  }});
 assert.deepEqual(recoveredCalls,['COHERENCE_REVIEW']);assert.equal(recovered.value.phases[1].items[0].scenario,'Dato corregido.');
 assert.equal(recoveryVerdict.checkpointState,'VERDICT');assert.equal(recovered.manifest.coverage,'PARTIAL');
 assert.equal(firstReviewCount,2,'la falla ocurrió tras el parche; recuperación valida la versión reparada');

 const signedVerdict=sealReviewUnitCheckpoint({...binding,...recoveryVerdict});assert.equal(hasTrustedReviewUnitCheckpoint(signedVerdict,binding),true);
 const noRepeat:any[]=[];
 const replay=await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:recovered.value,context:{course:'Cálculo'},scope:'ITEM',maxRepairs:1,
  selectiveReview:{baseConfig:recovered.value,target},trustedReviewUnitCheckpoints:{target:signedVerdict},run:async(stage)=>{noRepeat.push(stage);return assert.fail('el dictamen vigente debe reutilizarse')}});
 assert.deepEqual(noRepeat,[]);assert.equal(replay.manifest.units[0].state,'PASS');

 const invalidated:any[]=[];const changed=structuredClone(recovered.value);changed.rubricCriteria=[{id:'new',name:'Nuevo criterio',weight:100}];
 await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:changed,context:{course:'Cálculo'},scope:'ITEM',maxRepairs:0,
  selectiveReview:{baseConfig:changed,target},trustedReviewUnitCheckpoints:{target:signedVerdict},run:async(stage)=>{invalidated.push(stage);return {status:'PASS',issues:[]}}});
 assert.ok(invalidated.includes('COHERENCE_REVIEW'),'cambiar diseño global invalida solo el checkpoint afectado');
});

test('P10-04a: la reserva del presupuesto de reparación se persiste antes de despachar el reparador',async()=>{
 const base:any=fixture();base.phases[1].items[0].scenario='Dato inicial.';const order:string[]=[];const budget={used:0,limit:1};
 const repaired=await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:base,context:{},scope:'ITEM',maxRepairs:1,repairBudget:budget,
  selectiveReview:{baseConfig:base,target},onRepairReserved:async(used)=>{order.push(`reserved:${used}`)},run:async(stage,unit,prompt)=>{
   order.push(`call:${stage}`);const input=JSON.parse(prompt.userPrompt);
   if(stage==='PEDAGOGICAL_REPAIR')return [{path:'phases[1].items[0].scenario',value:'Dato corregido.'}];
   return input.content.phases[1].items[0].scenario==='Dato inicial.'
    ?{status:'NEEDS_REVIEW',issues:[scenarioBlocker(prompt,'Falta completar el dato.')]}:{status:'PASS',issues:[]};
  }});
 assert.deepEqual(order.slice(0,3),['call:COHERENCE_REVIEW','reserved:1','call:PEDAGOGICAL_REPAIR']);
 assert.equal(repaired.value.phases[1].items[0].scenario,'Dato corregido.');
 assert.equal(budget.used,1,'la reanudación comparte el objeto de presupuesto y no repone la reparación consumida');
});

test('P10-04b: revisa solo la pregunta activa, omite placeholders incompletos y no llama RELATIONS',async()=>{
 const base:any=fixture(),calls:any[]=[];base.phases[0].items[0].question='';
 const out=await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:base,context:{course:'Cálculo'},scope:'FULL',maxRepairs:0,
  unitOnlyItemId:'target',run:async(stage,unit,prompt)=>{calls.push({stage,unit,reviewUnit:JSON.parse(prompt.userPrompt).reviewUnit});return {status:'PASS',issues:[]}}});
 assert.equal(calls.length,1);assert.equal(calls[0].stage,'COHERENCE_REVIEW');assert.deepEqual(calls[0].reviewUnit,{kind:'ITEM',id:'target'});
 assert.equal(out.manifest.coverage,'PARTIAL');assert.equal(out.manifest.units.length,1);assert.equal(out.manifest.units[0].state,'PASS');
 assert.equal(out.manifest.relations.state,'NOT_REVIEWED');assert.ok(out.manifest.pendingIntegrity.some((issue:any)=>issue.path.startsWith('phases[0].items[0]')),
  'la integridad de placeholders ajenos se informa sin bloquear la unidad activa');
});

test('P10-04b: agregar una fase posterior no cambia el contexto local ni invalida la pregunta ya revisada',async()=>{
 const q1=question('q1'),q2=question('q2');
 const before:any={objective:'Practicar cinemática.',phases:[{id:'phase1',name:'Fundamentos',items:[q1]}]};
 const after:any={...structuredClone(before),phases:[...structuredClone(before.phases),{id:'phase2',name:'Aplicación',items:[q2]}]};
 const first=localReviewProjection(before,0,0),final=localReviewProjection(after,0,0);
 assert.deepEqual(final.content,first.content,'las ranuras vacías de fase hacen estable la proyección local al añadir fases futuras');
 assert.equal(first.content.phases.length,8);
 assert.deepEqual(first.content.phases[1],{id:'review-slot-1',name:'',supportPlan:'',items:[]});
});

test('P10-04b: la revisión global reutiliza checkpoints locales vigentes y ejecuta RELATIONS al final',async()=>{
 const base:any=fixture();base.phases[0].items=[{...question('legacy'),scenario:'Escenario Q1.',explanation:'Explicación Q1.'}];
 base.phases[1].items[0]={...question('target'),scenario:'Escenario Q2.',explanation:'Explicación Q2.'};
 const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,tenantId:'tenant',draftId:'draft',operationId:'op',baseRevision:3,
  requestHash:'r'.repeat(64),scope:'FULL',targetPhaseIndex:null,provider:'mock',model:'fixture',runtimeConfigVersion:1,reviewContractVersion:AUTHORING_REVIEW_CONTRACT_VERSION};
 const checkpoints:any={};
 for(const itemId of ['legacy','target']){
  const local=await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:base,context:{course:'Cálculo'},scope:'FULL',maxRepairs:0,unitOnlyItemId:itemId,
   persistReviewUnitCheckpoint:async(checkpoint)=>{checkpoints[itemId]=sealReviewUnitCheckpoint({...binding,...checkpoint,globalDesignHash:reviewUnitDesignHash(base)})},
   run:async()=>({status:'PASS',issues:[]})});
  assert.equal(local.manifest.units[0].state,'PASS');
 }
 const calls:any[]=[];
 const final=await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:base,context:{course:'Cálculo'},scope:'FULL',maxRepairs:0,
  trustedReviewUnitCheckpoints:checkpoints,run:async(stage,unit,prompt)=>{calls.push(JSON.parse(prompt.userPrompt).reviewUnit);return {status:'PASS',issues:[]}}});
 assert.deepEqual(calls,[{kind:'RELATIONS',id:'workshop'}]);
 assert.deepEqual(final.manifest.units.map((unit:any)=>unit.id),['legacy','target']);assert.equal(final.manifest.relations.state,'PASS');
});

test('P1b: taller íntegro conserva revisión global incluso con destino selectivo',async()=>{
 const base:any=fixture();base.phases[0].items=[question('legacy')];const calls:any[]=[];
 const out=await review(base,base,target,calls);
 assert.deepEqual(calls.map(c=>c.kind),['ITEM','ITEM','RELATIONS']);assert.equal(incrementalManifestMatches(out.value,out.manifest),true);
});

for(const partial of [true,false])test(`P1b: recibo ${partial?'parcial':'global'} y cache resisten el reordenamiento de claves de JSONB`,async()=>{
   const base:any=fixture();base.rubricCriteria=[{id:'crit1',name:'Resolución',weight:100,description:'Valor final.'}];
   if(!partial)base.phases[0].items=[question('legacy')];
   const out=await review(base);
   const config={...out.value,pedagogicalReview:{version:3,status:partial?'PARTIAL':'PASS',issues:out.issues,contentHash:pedagogicalContentHash(out.value),manifest:out.manifest}};
   // PostgreSQL JSONB preserves values but need not preserve insertion order.
   const reordered=JSON.parse(canonicalAuthoringJson(config));
   const sealed=sealPedagogicalReview(reordered,'tenant','draft','GENERATED_OPERATION:fixture');
   assert.ok(sealed.pedagogicalReview.serverReceipt,partial?'Recibo parcial persistido':'Recibo global persistido');
   assert.equal(partial?hasTrustedPartialPedagogicalReview(sealed,'tenant','draft'):hasTrustedPedagogicalReview(sealed,'tenant','draft'),true);
   const calls:any[]=[];
   await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:sealed,scope:'ITEM',context:{},maxRepairs:0,
     selectiveReview:{baseConfig:sealed,target},trustedUnits:trustedPedagogicalReviewUnits(sealed,'tenant','draft'),
     run:async(stage,unit,prompt)=>{calls.push(JSON.parse(prompt.userPrompt).reviewUnit);return {status:'PASS',issues:[]}}});
   assert.deepEqual(calls.map(c=>c.kind),partial?[]:['RELATIONS']);
});

test('P1b: manifiesto global v1 conserva su verificación original sin migración implícita',async()=>{
 const base:any=fixture();base.phases[0].items=[question('legacy')];const out=await review(base);
 const oldHash=(v:any)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 const manifest=structuredClone(out.manifest);manifest.version=1;
 for(const unit of manifest.units)unit.contentHash=oldHash(localReviewProjection(out.value,unit.phaseIndex,unit.itemIndex));
 manifest.relations.inputHash=oldHash(relationReviewProjection(out.value));
 const config={...out.value,pedagogicalReview:{version:3,status:'PASS',issues:[],contentHash:pedagogicalContentHash(out.value),manifest}};
 const sealed=sealPedagogicalReview(config,'tenant','draft','GENERATED_OPERATION:legacy');
 assert.equal(hasTrustedPedagogicalReview(sealed,'tenant','draft'),true);assert.equal(sealed.pedagogicalReview.manifest.version,1);
 sealed.phases[1].items[0].question='Otra pregunta';assert.equal(hasTrustedPedagogicalReview(sealed,'tenant','draft'),false);
});

test('P1b: compilar dependencias del destino conserva campos ajenos y el hash exacto al aplicar',()=>{
 const base:any=fixture();base.pedagogicalDesignVersion=2;
 for(const phase of base.phases)for(const item of phase.items)item.activityPlan={activityId:`act_${item.id}`,responseDemand:{version:2,product:'Resultado',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},preparation:{assumedKnowledge:['Sumas'],newLearning:'Resolver una igualdad.',support:'Sin material adicional.',rationale:'Aplicación directa.',contextActivityIds:[]},prerequisiteActivityIds:[]};
 for(const scope of ['ITEM','PHASES']){
   const effective=structuredClone(base);effective.phases[1].items[0].question='Determina x cuando x + 2 = 5.';
   compileActivityContextDependencies(effective,new Set(['target']));
   assert.deepEqual(effective.phases[0],base.phases[0]);assert.deepEqual(effective.phases[1].items[0].contextDependencyIds,[]);
   const patch=scope==='ITEM'?{item:effective.phases[1].items[0]}:{phases:[effective.phases[1]]};
   const reapplied=mergeWorkshopConfigPatch(base,patch,{...target,scope});
   assert.equal(pedagogicalContentHash(effective),pedagogicalContentHash(reapplied),scope);
 }
 const dependent=structuredClone(base);dependent.phases[1].items[0].activityPlan.prerequisiteActivityIds=['act_legacy'];
 dependent.phases[1].items[0].activityPlan.preparation.contextActivityIds=['act_legacy'];
 compileActivityContextDependencies(dependent,new Set(['target']));assert.deepEqual(dependent.phases[1].items[0].contextDependencyIds,['legacy']);
 assert.deepEqual(dependent.phases[0],base.phases[0]);
 dependent.phases[1].items[0].activityPlan.preparation.contextActivityIds=['absent'];
 assert.throws(()=>compileActivityContextDependencies(dependent,new Set(['target'])),/prerrequisito anterior/);
});

test('P1b: replay del snapshot DIF preserva las tres preguntas legacy y revisa ADD en la última fase',async()=>{
 const trace=JSON.parse(readFileSync('test/fixtures/authoring/plan-scope.json','utf8'));
 const base=trace.snapshot.draft.config,value=structuredClone(base),pi=value.phases.length-1;
 value.phases[pi].items.push(question('p1b_added'));
 const calls:any[]=[];const out=await review(base,value,{scope:'ITEM',targetPhaseIndex:pi,itemAction:'ADD'},calls);
 assert.deepEqual(calls,[{kind:'ITEM',id:'p1b_added'}]);assert.equal(out.manifest.coverage,'PARTIAL');
 for(let p=0;p<base.phases.length;p++)assert.deepEqual(out.value.phases[p].items.slice(0,base.phases[p].items.length),base.phases[p].items);
});
