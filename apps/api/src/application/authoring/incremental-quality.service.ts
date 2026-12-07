import crypto from 'node:crypto';
import {authoringIntegrityFindings,authoringIntegrityDeltaFindings,pedagogicalContentHash,pedagogicalReviewContent,normalizeWorkshopConfig,canonicalAuthoringJson} from '@plataforma/domain';
import {AUTHORING_REVIEW_CONTRACT_VERSION} from '@plataforma/contracts';
import {ensurePedagogicalQuality,workshopDemandIssues} from './pedagogical-quality.service.js';

type Input=Parameters<typeof ensurePedagogicalQuality>[0];
type SelectiveTarget={scope:string;targetPhaseIndex?:number|null;itemAction?:'ADD'|'REPLACE';targetItemId?:string|null};
export type ReviewRepairBudget={used:number;limit:number};
export function budgetedReviewRunner(run:Input['run'],budget:ReviewRepairBudget,onRepairReserved?:(used:number)=>Promise<void>):Input['run']{
  return async(stage,unit,prompt,key)=>{
    if(stage==='PEDAGOGICAL_REPAIR'){
      const next=budget.used+1;
      if(next>budget.limit)throw Object.assign(new Error('Se agotó el presupuesto compartido de reparación incremental.'),{code:'AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED'});
      await onRepairReserved?.(next);
      budget.used=next;
    }
    return run(stage,unit,prompt,key);
  };
}
const legacyDigest=(value:any)=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
// v2 survives JSONB key ordering; v1 is verified with its original algorithm.
const digest=(value:any)=>crypto.createHash('sha256').update(canonicalAuthoringJson(JSON.parse(JSON.stringify(value)))).digest('hex');

/** Stable context shared by explicit draft review and selective generation cache keys. */
export function pedagogicalReviewContext(config:any,authorized:any,runtimeBinding:any){
  return {objective:config.objective,curriculumFocus:config.curriculumFocus,tutorRules:authorized?.tutorRules,runtimeBinding};
}

/** Preserve target paths/indices while distinguishing conceptual preparation from consumed prior work. */
export function localReviewProjection(config:any,pi:number,ii:number){
  const all=(config.phases||[]).flatMap((phase:any,p:number)=>(phase.items||[]).map((item:any,i:number)=>({item,p,i})));
  const target=config.phases?.[pi]?.items?.[ii];
  if(!target?.id)throw Object.assign(new Error('La revisión local no tiene una pregunta destino identificada.'),{code:'AUTHORING_REVIEW_TARGET_INVALID'});
  const byItemId=new Map<string,any>(),byActivityId=new Map<string,any[]>();
  for(const row of all){
    const itemId=String(row.item?.id||'');if(itemId){if(byItemId.has(itemId))throw Object.assign(new Error('La revisión local contiene IDs de pregunta duplicados.'),{code:'AUTHORING_REVIEW_DEPENDENCY_MISSING'});byItemId.set(itemId,row)}
    const activityId=String(row.item?.activityPlan?.activityId||'');if(activityId)byActivityId.set(activityId,[...(byActivityId.get(activityId)||[]),row]);
  }
  const contentDependencies=new Map<string,any>(),conceptualDependencies=new Map<string,any>();
  const requireActivity=(activityId:string)=>{
    const rows=byActivityId.get(activityId)||[];
    if(rows.length!==1)throw Object.assign(new Error('La revisión local contiene una actividad dependiente inexistente o ambigua.'),{code:'AUTHORING_REVIEW_DEPENDENCY_MISSING'});
    return rows[0];
  };
  const requireItem=(itemId:string)=>{
    const row=byItemId.get(itemId);if(!row)throw Object.assign(new Error('La revisión local contiene una dependencia inexistente.'),{code:'AUTHORING_REVIEW_DEPENDENCY_MISSING'});return row;
  };
  const plan=target.activityPlan||{},preparation=plan.preparation||{};
  const consumedActivities=new Set<string>((preparation.contextActivityIds||[]).map(String));
  const consumedItems=new Set<string>((target.contextDependencyIds||[]).map(String));
  for(const activityId of plan.prerequisiteActivityIds||[]){
    const dependency=requireActivity(String(activityId)),dependencyId=String(dependency.item.id);
    const consumesOutput=consumedActivities.has(String(activityId))||consumedItems.has(dependencyId);
    if(consumesOutput)contentDependencies.set(dependencyId,dependency);
    else conceptualDependencies.set(dependencyId,dependency);
  }
  for(const itemId of consumedItems){const dependency=requireItem(itemId);if(String(dependency.item.id)!==target.id)contentDependencies.set(String(dependency.item.id),dependency)}
  // Older drafts may have a direct item dependency without an activity plan edge.
  for(const activityId of consumedActivities){const dependency=requireActivity(activityId);if(String(dependency.item.id)!==target.id)contentDependencies.set(String(dependency.item.id),dependency)}
  for(const id of contentDependencies.keys())conceptualDependencies.delete(id);
  const targetIds=new Set([target.id]),contentIds=new Set(contentDependencies.keys()),conceptualIds=new Set(conceptualDependencies.keys());
  const allRelevantIds=new Set([...targetIds,...contentIds,...conceptualIds]);
  const projection=pedagogicalReviewContent(config) as any;
  const criteria=new Set<string>(),facts=new Set<string>();
  for(const row of all)if(targetIds.has(row.item.id)){
    for(const id of row.item.activityPlan?.criterionIds||row.item.curriculum?.criterionIds||[])criteria.add(id);
  }
  for(const row of all)if(allRelevantIds.has(row.item.id)){
    for(const id of row.item.activityPlan?.caseFactIds||[])facts.add(id);
  }
  const summaries=new Map<string,any>();
  for(const [id,row] of conceptualDependencies){
    const item=row.item,plan=item.activityPlan||{},preparation=plan.preparation||{};
    const summary={kind:'CONCEPTUAL_PREREQUISITE',activityId:plan.activityId||null,sourceItemId:id,sourcePhaseIndex:row.p,sourceItemIndex:row.i,
      role:plan.role||null,purpose:plan.purpose||null,cognitiveOperation:plan.cognitiveOperation||null,difficultyBand:plan.difficultyBand||null,
      curriculum:plan.curriculum||null,criterionIds:plan.criterionIds||[],evidenceUnits:plan.evidenceUnits||[],responseDemand:plan.responseDemand?{product:plan.responseDemand.product}:null,
      preparation:{assumedKnowledge:preparation.assumedKnowledge||[],newLearning:preparation.newLearning||'',rationale:preparation.rationale||''}};
    summaries.set(id,{...summary,sourceHash:digest(summary)});
  }
  for(const [id,row] of contentDependencies){
    const item=row.item,plan=item.activityPlan||{};
    const summary={kind:'CONTENT_DEPENDENCY',activityId:plan.activityId||null,sourceItemId:id,sourcePhaseIndex:row.p,sourceItemIndex:row.i,
      question:item.question??item.q??item.prompt??'',scenario:item.scenario||'',expectedSolution:item.expectedSolution??item.sampleAnswer??'',
      responseDemand:plan.responseDemand?{product:plan.responseDemand.product}:null,
      evidenceUnits:plan.evidenceUnits||[],caseFactIds:plan.caseFactIds||[],contextDependencyIds:item.contextDependencyIds||[],
      effectiveSupportPlan:projection.phases?.[row.p]?.items?.[row.i]?.effectiveSupportPlan||null};
    summaries.set(id,{...summary,sourceHash:digest(summary)});
  }
  // Keep stable phase slots so adding a later phase does not invalidate every
  // already reviewed question. Unrelated phase names/IDs are cross-question
  // context and belong to RELATIONS, not the local item receipt.
  const phaseSlots=Math.max(8,projection.phases.length);
  projection.phases=Array.from({length:phaseSlots},(_,p)=>{
    const phase=projection.phases[p],sourcePhase=config.phases[p];
    if(!phase)return {id:`review-slot-${p}`,name:'',supportPlan:'',items:[]};
    const selected=all.filter((row:any)=>row.p===p&&allRelevantIds.has(row.item.id));
    const targetInPhase=selected.some((row:any)=>targetIds.has(row.item.id));
    if(!selected.length)return {id:`review-slot-${p}`,name:'',supportPlan:'',items:[]};
    const shared=phase.supportPlan;
    const supportIds=shared?.questionIds?.filter((id:string)=>id===target.id&&targetInPhase);
    const items=phase.items.map((item:any,index:number)=>{
      const source=sourcePhase?.items?.[index],id=String(source?.id||'');
      if(targetIds.has(id))return item;
      if(summaries.has(id))return {id,reviewContextSummary:summaries.get(id)};
      return {};
    });
    return {id:targetInPhase?phase.id:`review-slot-${p}`,name:targetInPhase?phase.name:'',
      ...(targetInPhase?{scenario:phase.scenario,learningGoal:phase.learningGoal,difficultyBand:phase.difficultyBand}:{}),
      supportPlan:supportIds?.length?{...shared,questionIds:supportIds}:'',items};
  });
  if(criteria.size)projection.rubricCriteria=projection.rubricCriteria?.filter((row:any)=>criteria.has(row.id));
  if(Array.isArray(projection.caseFactLedger))projection.caseFactLedger=projection.caseFactLedger.filter((row:any)=>facts.has(row.id));
  return {content:projection,dependencies:[...contentDependencies.keys()].sort(),conceptualDependencies:[...conceptualDependencies.keys()].sort()};
}

/** Cross-question audit retains every public text and private reference, without repeating local scoring rules. */
export function relationReviewProjection(config:any){
  const content=pedagogicalReviewContent(config) as any;
  for(const phase of content.phases)for(const item of phase.items){
    item.assessmentSpec=item.assessmentSpec?{requirements:(item.assessmentSpec.requirements||[]).map((r:any)=>({id:r.id,criterionId:r.criterionId,evidenceIds:r.evidenceIds,demandRole:r.demandRole,
      // Public hints must remain in the cross-question spoiler audit.
      supportHints:r.supportHints})),supportHints:item.assessmentSpec.supportHints}:undefined;
    delete item.effectiveAssessmentPolicies;
    delete item.expectedAnswerRegexes;
    delete item.mathVerification;
  }
  return content;
}

/** Hash only workshop-level design inputs shared by all item reviews. */
export function reviewUnitDesignHash(config:any):string{
  return digest({objective:config.objective,curriculumFocus:config.curriculumFocus,rubricCriteria:config.rubricCriteria,
    responsePolicy:config.responsePolicy,pedagogicalDesignVersion:config.pedagogicalDesignVersion,
    caseLedgerVersion:config.caseLedgerVersion,caseFactLedger:config.caseFactLedger});
}

/** Reuses the existing reviewer/repairer/checkpoint runner, with one manifest for the exact final snapshot. */
export async function ensureIncrementalPedagogicalQuality(input:Input&{runForUnit?:(unit:string)=>Input['run'];repairBudget?:ReviewRepairBudget;onRepairReserved?:(used:number)=>Promise<void>;trustedUnits?:any[];trustedReviewUnitCheckpoints?:Record<string,any>;persistReviewUnitCheckpoint?:(checkpoint:any)=>Promise<void>;selectiveReview?:{baseConfig:any;target:SelectiveTarget};unitOnlyItemId?:string}){
  let value=normalizeWorkshopConfig(input.value),repaired=false;
  // Only generation supplies the persisted base and the server-validated target.
  // scope alone, full generation and explicit global review cannot waive integrity.
  const selective=input.selectiveReview;
  const partial=Boolean(input.unitOnlyItemId)||authoringIntegrityFindings(value).length>0&&selective
    &&['ITEM','PHASES'].includes(selective.target.scope)&&selective.target.scope===input.scope
    &&Number.isInteger(selective.target.targetPhaseIndex);
  let unitSelection:any;
  if(input.unitOnlyItemId){
    const matches=(value.phases||[]).flatMap((phase:any,phaseIndex:number)=>(phase.items||[]).map((item:any,itemIndex:number)=>({item,phaseIndex,itemIndex})))
      .filter((row:any)=>row.item.id===input.unitOnlyItemId);
    if(matches.length!==1)throw Object.assign(new Error('La unidad de revisión activa debe identificar exactamente una pregunta.'),{code:'AUTHORING_REVIEW_TARGET_INVALID'});
    const row=matches[0];
    unitSelection=partialReviewSelection(value,{scope:'ITEM',targetPhaseIndex:row.phaseIndex,itemAction:'REPLACE',targetItemId:input.unitOnlyItemId});
  }
  const selection=input.unitOnlyItemId?unitSelection:partial?partialReviewSelection(value,selective!.target):undefined;
  // Only the receipt verifier may supply cross-revision units. Raw client metadata is never a cache authority.
  const cache=new Map<string,any>((input.trustedUnits||[]).filter(unit=>['PASS','NEEDS_REVIEW'].includes(unit.state)&&Array.isArray(unit.issues))
    .map(unit=>[unit.inputHash,{issues:unit.issues}]));
  const run=budgetedReviewRunner(input.run,input.repairBudget||{used:0,limit:Math.min(3,Math.max(0,input.maxRepairs??2))},input.onRepairReserved);
  const manifest:any[]=[];
  const assertComplete=()=>{
    const issues=input.unitOnlyItemId?selectedIntegrityFindings(value,unitSelection)
      :partial?[...authoringIntegrityDeltaFindings(selective!.baseConfig,value,selective!.target),...selectedIntegrityFindings(value,selection!)]:authoringIntegrityFindings(value);
    if(issues.length)throw Object.assign(new Error('Corrige las preguntas o materiales incompletos antes de la revisión semántica.'),{code:'AUTHORING_CONTENT_INCOMPLETE',status:422,issues});
  };
  assertComplete();
  const limit=Math.min(3,Math.max(0,Math.floor(input.maxRepairs??2)));
  // The existing reviewer bounds repairs per unit; a global change must be rechecked locally before sealing.
  for(let round=0;round<=limit;round++){
    const issues:any[]=[];manifest.length=0;
    for(const [pi,phase] of value.phases.entries())for(const [ii,item] of phase.items.entries()){
      if(input.unitOnlyItemId&&item.id!==input.unitOnlyItemId)continue;
      if(selection&&!selection.reviewedIds.includes(item.id))continue;
      const original=localReviewProjection(value,pi,ii);
      const originInputHash=digest({content:original.content,dependencies:original.dependencies,context:input.context,contract:AUTHORING_REVIEW_CONTRACT_VERSION});
      const saved=input.trustedReviewUnitCheckpoints?.[String(item.id)];
      const savedMetadataMatches=saved&&saved.itemId===item.id&&saved.phaseIndex===pi&&saved.itemIndex===ii&&saved.activityId===(item.activityPlan?.activityId||null)
        &&saved.reviewContractVersion===AUTHORING_REVIEW_CONTRACT_VERSION&&saved.globalDesignHash===reviewUnitDesignHash(value)
        &&saved.normalizedItem?.id===item.id&&['PATCHED','REVIEWED_BLOCKED','VERDICT'].includes(saved.checkpointState);
      const alreadyAtSavedOutput=savedMetadataMatches&&saved.inputHash===originInputHash&&saved.contentHash===digest(original);
      if(savedMetadataMatches&&(saved.originInputHash===originInputHash||alreadyAtSavedOutput)&&!alreadyAtSavedOutput){
        value.phases[pi].items[ii]=structuredClone(saved.normalizedItem);
      }
      const projection=localReviewProjection(value,pi,ii);
      const key=digest({content:projection.content,dependencies:projection.dependencies,context:input.context,contract:AUTHORING_REVIEW_CONTRACT_VERSION});
      if(savedMetadataMatches&&saved.checkpointState==='VERDICT'&&saved.inputHash===key&&saved.contentHash===digest(projection)
        &&saved.globalDesignHash===reviewUnitDesignHash(value)&&Array.isArray(saved.issues))cache.set(key,{issues:saved.issues});
      let result=cache.get(key);
      if(!result){
        result=await ensurePedagogicalQuality({...input,run:input.runForUnit?.(`ITEM:${item.id}`)||run,mode:'WORKSHOP',value,scope:'ITEM',targetItem:{phaseIndex:pi,itemIndex:ii},
          reviewUnit:{kind:'ITEM',id:item.id},project:current=>localReviewProjection(current,pi,ii).content,
          validate:current=>workshopDemandIssues({phases:[{items:[current.phases[pi].items[ii]]}]}),
          onHumanEscalation:async(request)=>{
            const current=localReviewProjection(request.value,pi,ii);
            const inputHash=digest({content:current.content,dependencies:current.dependencies,context:input.context,contract:AUTHORING_REVIEW_CONTRACT_VERSION});
            await input.persistReviewUnitCheckpoint?.({checkpointState:'REVIEWED_BLOCKED',itemId:item.id,
              activityId:item.activityPlan?.activityId||null,phaseIndex:pi,itemIndex:ii,reviewContractVersion:AUTHORING_REVIEW_CONTRACT_VERSION,
              originInputHash,inputHash,contentHash:digest(current),dependencies:current.dependencies,globalDesignHash:reviewUnitDesignHash(request.value),
              normalizedItem:structuredClone(request.value.phases[pi].items[ii]),issues:request.issues,reviewState:'NEEDS_REVIEW'});
            await input.onHumanEscalation?.(request);
          },
          onReviewCheckpoint:async(event)=>{
            const current=localReviewProjection(event.value,pi,ii);
            const inputHash=digest({content:current.content,dependencies:current.dependencies,context:input.context,contract:AUTHORING_REVIEW_CONTRACT_VERSION});
            await input.persistReviewUnitCheckpoint?.({checkpointState:event.kind==='PATCH_ACCEPTED'?'PATCHED':event.blocked?'REVIEWED_BLOCKED':'VERDICT',
              itemId:item.id,activityId:item.activityPlan?.activityId||null,phaseIndex:pi,itemIndex:ii,reviewContractVersion:AUTHORING_REVIEW_CONTRACT_VERSION,
              originInputHash,inputHash,contentHash:digest(current),dependencies:current.dependencies,globalDesignHash:reviewUnitDesignHash(event.value),
              normalizedItem:structuredClone(event.value.phases[pi].items[ii]),issues:structuredClone(event.issues),reviewState:event.blocked?'NEEDS_REVIEW':event.issues.length?'NEEDS_REVIEW':'PASS',
              repairRound:event.round});
          },
          maxRepairs:selection&&!selection.targetIds.includes(item.id)?0:limit});
        value=normalizeWorkshopConfig(result.value);repaired ||= result.repaired;assertComplete();
        const final=localReviewProjection(value,pi,ii);
        const finalKey=digest({content:final.content,dependencies:final.dependencies,context:input.context,contract:AUTHORING_REVIEW_CONTRACT_VERSION});
        // Store observations only; never restore an old whole-workshop value on a cache hit.
        cache.set(finalKey,{issues:result.issues});
      }
      issues.push(...result.issues);
      const current=localReviewProjection(value,pi,ii);
      manifest.push({kind:'ITEM',id:item.id,phaseIndex:pi,itemIndex:ii,dependencies:current.dependencies,
        contentHash:digest(current),inputHash:digest({content:current.content,dependencies:current.dependencies,context:input.context,contract:AUTHORING_REVIEW_CONTRACT_VERSION}),issues:result.issues,state:result.issues.length?'NEEDS_REVIEW':'PASS'});
    }
    const before=pedagogicalContentHash(value);
    if(input.unitOnlyItemId){
      const unit=manifest.find(row=>row.id===input.unitOnlyItemId);
      if(!unit)throw Object.assign(new Error('La unidad activa no produjo un dictamen verificable.'),{code:'AUTHORING_REVIEW_TARGET_INVALID'});
      const target={scope:'ITEM',targetPhaseIndex:unit.phaseIndex,itemAction:'REPLACE',targetItemId:unit.id};
      return {value,repaired,issues,manifest:{version:2,contract:AUTHORING_REVIEW_CONTRACT_VERSION,coverage:'PARTIAL',contentHash:before,
        target,units:manifest.map(row=>({...row})),pendingIntegrity:authoringIntegrityFindings(value),relations:{state:'NOT_REVIEWED'}}};
    }
    if(selection){
      // Dependencies are reviewed read-only. Relations and unrelated questions
      // remain pending; a partial receipt must never pretend to cover them.
      if(manifest.every(unit=>unit.contentHash===digest(localReviewProjection(value,unit.phaseIndex,unit.itemIndex))))
        return {value,repaired,issues,manifest:{version:2,contract:AUTHORING_REVIEW_CONTRACT_VERSION,coverage:'PARTIAL',
          contentHash:before,target:selective!.target,units:manifest.map(row=>({...row})),
          pendingIntegrity:authoringIntegrityFindings(value),relations:{state:'NOT_REVIEWED'}}};
      continue;
    }
    const globalKey='relations:'+digest({content:relationReviewProjection(value),context:input.context,contract:AUTHORING_REVIEW_CONTRACT_VERSION});
    const global=cache.has(globalKey)?{value,repaired:false,issues:cache.get(globalKey).issues}:await ensurePedagogicalQuality({...input,run:input.runForUnit?.('RELATIONS')||run,mode:'WORKSHOP',value,reviewUnit:{kind:'RELATIONS',id:'workshop'},
      project:relationReviewProjection,validate:workshopDemandIssues,maxRepairs:limit-round});
    value=normalizeWorkshopConfig(global.value);repaired ||= global.repaired;assertComplete();
    cache.set('relations:'+digest({content:relationReviewProjection(value),context:input.context,contract:AUTHORING_REVIEW_CONTRACT_VERSION}),{issues:global.issues});
    if(before===pedagogicalContentHash(value))return {value,repaired,issues:[...issues,...global.issues],manifest:{version:2,contract:AUTHORING_REVIEW_CONTRACT_VERSION,
      contentHash:before,units:manifest.map(row=>({...row})),relations:{inputHash:digest(relationReviewProjection(value)),state:global.issues.length?'NEEDS_REVIEW':'PASS'}}};
  }
  throw Object.assign(new Error('La revisión cruzada modificó contenido que necesita nueva validación local; no se acepta un manifiesto obsoleto.'),{code:'AUTHORING_INCREMENTAL_REVIEW_STALE'});
}

export function incrementalManifestMatches(config:any,manifest:any):boolean {
  if(manifest?.coverage==='PARTIAL')return false;
  if(![1,2].includes(manifest?.version)||manifest.contract!==AUTHORING_REVIEW_CONTRACT_VERSION||manifest.contentHash!==pedagogicalContentHash(config))return false;
  const manifestDigest=manifest.version===1?legacyDigest:digest;
  const rows=(config.phases||[]).flatMap((phase:any,pi:number)=>(phase.items||[]).map((item:any,ii:number)=>({item,pi,ii})));
  if(!Array.isArray(manifest.units)||manifest.units.length!==rows.length)return false;
  return rows.every(({item,pi,ii}:any)=>{
    const matches=manifest.units.filter((unit:any)=>unit.id===item.id&&unit.phaseIndex===pi&&unit.itemIndex===ii);
    return matches.length===1&&['PASS','NEEDS_REVIEW'].includes(matches[0].state)&&matches[0].contentHash===manifestDigest(localReviewProjection(config,pi,ii));
  })&&['PASS','NEEDS_REVIEW'].includes(manifest.relations?.state)&&manifest.relations.inputHash===manifestDigest(relationReviewProjection(config));
}

function partialReviewSelection(config:any,target:SelectiveTarget){
  const pi=target.targetPhaseIndex,phase=Number.isInteger(pi)?config.phases?.[pi!]:undefined;
  const items=phase?.items||[];
  const selected=target.scope==='PHASES'?items:target.scope==='ITEM'
    ?target.itemAction==='ADD'?items.slice(-1):target.itemAction==='REPLACE'?items.filter((item:any)=>item.id===target.targetItemId):[]:[];
  if(!selected.length||target.scope==='ITEM'&&selected.length!==1)throw Object.assign(new Error('El destino de revisión parcial no existe.'),{code:'AUTHORING_REVIEW_TARGET_INVALID'});
  const targetIds=selected.map((item:any)=>item.id),reviewedIds=new Set<string>(targetIds);
  for(const item of selected)for(const id of localReviewProjection(config,pi!,items.indexOf(item)).dependencies)reviewedIds.add(id);
  const all=(config.phases||[]).flatMap((p:any)=>p.items||[]);
  if([...reviewedIds].some(id=>!id||all.filter((item:any)=>item.id===id).length!==1))throw Object.assign(new Error('Los identificadores de revisión parcial no son unívocos.'),{code:'AUTHORING_REVIEW_TARGET_INVALID'});
  return {targetIds,reviewedIds:[...reviewedIds]};
}
function selectedIntegrityFindings(config:any,selection:{reviewedIds:string[]}){
  const prefixes:string[]=[];
  for(const [pi,phase] of (config.phases||[]).entries())for(const [ii,item] of (phase.items||[]).entries())if(selection.reviewedIds.includes(item.id)){
    prefixes.push(`phases[${pi}].items[${ii}]`,`phases[${pi}].supportPlan`);
  }
  return authoringIntegrityFindings(config).filter(f=>prefixes.some(p=>f.path===p||f.path.startsWith(p+'.')));
}
/** Separate from global matching: only authentic, current units may be reused. */
export function partialManifestMatches(config:any,manifest:any):boolean{
  if(manifest?.version!==2||manifest.coverage!=='PARTIAL'||manifest.contract!==AUTHORING_REVIEW_CONTRACT_VERSION
    ||manifest.contentHash!==pedagogicalContentHash(config)||manifest.relations?.state!=='NOT_REVIEWED')return false;
  try{
    const selection=partialReviewSelection(config,manifest.target);
    if(selectedIntegrityFindings(config,selection).length||canonicalAuthoringJson(manifest.pendingIntegrity)!==canonicalAuthoringJson(authoringIntegrityFindings(config)))return false;
    if(!Array.isArray(manifest.units)||manifest.units.length!==selection.reviewedIds.length)return false;
    return selection.reviewedIds.every(id=>{
      const units=manifest.units.filter((unit:any)=>unit.id===id),unit=units[0];
      return units.length===1&&config.phases?.[unit.phaseIndex]?.items?.[unit.itemIndex]?.id===id
        &&['PASS','NEEDS_REVIEW'].includes(unit.state)&&Array.isArray(unit.issues)
        &&unit.contentHash===digest(localReviewProjection(config,unit.phaseIndex,unit.itemIndex));
    });
  }catch{return false}
}
