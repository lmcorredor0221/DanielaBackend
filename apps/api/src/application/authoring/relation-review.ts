import { AUTHORING_STAGE_INPUT_LIMIT } from './execution-budget.js';

export type ReviewPrompt={systemPrompt:string;userPrompt:string};
type Source={sourceId:string;text:string;visibility:string;field:string;repairable:boolean;canonicalPath:string;aliases:string[]};
type Part={prompt:ReviewPrompt;ids:Set<string>;positions:number[]};
const chars=(p:ReviewPrompt)=>p.systemPrompt.length+p.userPrompt.length;
const owner=(path:string)=>path.match(/^phases\[(\d+)\]\.items\[(\d+)\]/)?.[0];

/** Disjoint ordered groups. Each union covers both within-group pairs and cross-group pairs.
 * Each item occurs with every other item, also when no dependency was declared. */
export function relationBlocks(count:number,width:number):number[][]{
  if(!Number.isInteger(count)||count<1||count>40||!Number.isInteger(width)||width<1)throw new RangeError('Cobertura de relaciones fuera de alcance');
  const groups:number[][]=[];
  for(let n=0;n<count;n+=width)groups.push(Array.from({length:Math.min(width,count-n)},(_,i)=>n+i));
  if(groups.length===1)return groups;
  return groups.flatMap((group,i)=>groups.slice(i+1).map(next=>[...group,...next]));
}

/** Source identity and validation stay in the canonical server-side catalog.
 * Only the representation sent over the wire changes. */
export function reviewParts(prompt:ReviewPrompt,sources:Source[],limit=AUTHORING_STAGE_INPUT_LIMIT):Part[]{
  const body=JSON.parse(prompt.userPrompt);
  const positions:string[]=[],index=new Map<string,number>();
  const outline=body.content.phases.map((phase:any,p:number)=>({
    phase:p+1,items:phase.items.map((item:any,q:number)=>{
      const path=`phases[${p}].items[${q}]`;
      index.set(path,positions.length);positions.push(path);
      return {id:item.id,activityId:item.activityPlan?.activityId,criteria:item.criterionIds,
        prerequisites:item.activityPlan?.prerequisiteActivityIds,context:item.contextDependencyIds};
    })
  }));
  const rules={...body.citationRules,encoding:'citation-rows-v1',
    columns:['sourceId','text','visibility','field','repairable'],
    instruction:body.citationRules.instruction+' Cada fila de validSources sigue el orden de columns. Usa el primer valor literal como sourceId. Los grupos indican las posiciones originales de cada fila en el taller.'};
  // Run-length encoding keeps repeated field values attributable to the correct question.
  function part(indices:number[],partial:boolean):Part{
    const selected=new Set(indices);
    const belongs=(path:string)=>{const root=owner(path);return !root||selected.has(index.get(root)??-1)};
    const included=partial?sources.filter(s=>belongs(s.canonicalPath)||s.aliases.some(belongs)):sources;
    const groups:Array<{start:number;item:number|null}>=[];
    const validSources=included.map((s,j)=>{
      const root=owner(s.canonicalPath),item=root?(index.get(root)??-1)+1:null;
      if(groups.at(-1)?.item!==item)groups.push({start:j+1,item});
      return [s.sourceId,s.text,s.visibility,s.field,s.repairable];
    });
    const split=partial?{
      coverage:{outline,positions:indices.map(x=>x+1),instruction:'Comprueba solo relaciones entre elementos presentes, en orden original. Otras parejas se verifican en bloques separados. La ausencia de un ítem fuera del bloque no constituye una omisión.'},
      content:{...body.content,phases:body.content.phases.map((phase:any,p:number)=>({...phase,
        items:phase.items.filter((_:any,q:number)=>selected.has(index.get(`phases[${p}].items[${q}]`)!))}))}
    }:{};
    return {positions:indices,ids:new Set(included.map(s=>s.sourceId)),
      prompt:{systemPrompt:prompt.systemPrompt,userPrompt:JSON.stringify({...body,...split,citationRules:{...rules,groups,validSources}})}};
  }
  const full=part(positions.map((_,i)=>i),false);
  if(chars(full.prompt)<=limit*2||positions.length<=2)return [full];
  // Plan all blocks before dispatch. Never issue a partial PASS or fan out
  // into an unbounded number of calls. The normal admission guard reports
  // the unsplittable original if even the smallest safe plan would exceed it.
  const tested=new Set<number>();
  for(let groups=3;groups<=Math.min(8,positions.length);groups++){
    const width=Math.ceil(positions.length/groups);
    if(tested.has(width))continue;
    tested.add(width);
    const sets=relationBlocks(positions.length,width);
    if(sets.length>28)break;
    const parts:Part[]=[];
    for(const set of sets){
      const block=part(set,true);
      if(chars(block.prompt)>limit*2)break;
      parts.push(block);
    }
    if(parts.length===sets.length)return parts;
  }
  return [full];
}

export async function runRelationReview(prompt:ReviewPrompt,sources:Source[],unit:string,
  run:(unit:string,prompt:ReviewPrompt)=>Promise<any>,limit=AUTHORING_STAGE_INPUT_LIMIT){
  const parts=reviewParts(prompt,sources,limit);
  if(parts.length===1)return run(unit,parts[0]!.prompt);
  const issues:any[]=[],seen=new Set<string>();
  for(const [i,part] of parts.entries()){
    const key=unit.replace(/_(\d+)$/,`_b${i+1}of${parts.length}_$1`);
    const result=await run(key,part.prompt);
    const fail=()=>Object.assign(new Error('Una comprobación de la secuencia no tiene evidencia válida. Se conserva el trabajo anterior.'),
      {code:'AUTHORING_REVIEW_INCONSISTENT',unit:key});
    if(!Array.isArray(result?.issues)||result.issues.length>16||
      result.status!==(result.issues.length?'NEEDS_REVIEW':'PASS'))throw fail();
    for(const issue of result.issues){
      if(!part.ids.has(issue?.sourceId)||issue?.evidenceRefs?.some?.((ref:any)=>ref?.source==='WORKSHOP'&&!part.ids.has(ref.sourceId)))throw fail();
      const fingerprint=JSON.stringify(issue);
      if(!seen.has(fingerprint)){issues.push(issue);seen.add(fingerprint)}
      if(issues.length>16)throw fail();
    }
  }
  return {status:issues.length?'NEEDS_REVIEW':'PASS',issues};
}
