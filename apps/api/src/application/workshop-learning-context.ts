import { ItemContextDependencyIdsSchema } from '@plataforma/contracts';

export interface PriorItemResponseRow { itemId:string; response:string }
export interface PriorItemLearningContext {
  itemId:string;
  phase:number;
  question:string;
  response:string;
  source:'CONFIGURED_DEPENDENCY'|'LEGACY_PREVIOUS_ITEM';
}

/** Resolve only earlier work from the same learner; prior answers remain unverified context. */
export function resolvePriorItemDependencyIds(config:any,currentItemId:string):string[] {
  const ordered=(config?.phases||[]).flatMap((phase:any,phaseIndex:number)=>(phase.items||[]).map((item:any,itemIndex:number)=>({
    item,phaseIndex,itemIndex,id:String(item?.id||`legacy_p${phaseIndex}_i${itemIndex}`)
  })));
  const currentIndex=ordered.findIndex((row:any)=>row.id===currentItemId);
  if(currentIndex<0)return [];
  const current=ordered[currentIndex];
  const raw=current.item.contextDependencyIds;
  const ids=raw===undefined
    ?(currentIndex>0&&ordered[currentIndex-1].phaseIndex===current.phaseIndex?[ordered[currentIndex-1].id]:[])
    :ItemContextDependencyIdsSchema.parse(raw);
  return ids.filter(id=>{
    const position=ordered.findIndex((row:any)=>row.id===id);
    return position>=0&&position<currentIndex;
  }).slice(0,6);
}

/** Bounded previous response excerpts clarify pronouns and references; they are never scored as current-turn evidence. */
export function resolvePriorItemLearningContext(config:any,currentItemId:string,responses:PriorItemResponseRow[]):PriorItemLearningContext[] {
  const dependencies=resolvePriorItemDependencyIds(config,currentItemId);
  if(!dependencies.length)return [];
  const ordered=(config?.phases||[]).flatMap((phase:any,phaseIndex:number)=>(phase.items||[]).map((item:any,itemIndex:number)=>({
    item,phaseIndex,itemIndex,id:String(item?.id||`legacy_p${phaseIndex}_i${itemIndex}`)
  })));
  const current=ordered.find((row:any)=>row.id===currentItemId);
  const dependencySource=current?.item.contextDependencyIds===undefined?'LEGACY_PREVIOUS_ITEM':'CONFIGURED_DEPENDENCY';
  const result:PriorItemLearningContext[]=[];
  let remaining=4200;
  for(const id of dependencies){
    const source=ordered.find((row:any)=>row.id===id);
    if(!source)continue;
    const response=responses.filter(row=>row.itemId===id).at(-1)?.response;
    if(!response?.trim()||remaining<=0)continue;
    const excerpt=String(response).slice(0,Math.min(900,remaining));
    result.push({itemId:id,phase:source.phaseIndex+1,question:String(source.item.question||source.item.q||source.item.prompt||'').slice(0,500),
      response:excerpt,source:dependencySource});
    remaining-=excerpt.length;
  }
  return result;
}
