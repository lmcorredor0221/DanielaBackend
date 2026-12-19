import type { Item, Links, Observation, Signal } from './learning-gaps.js';

type Axis = keyof Links;
type Student = {id:string; levels:{id:string; level:number|null}[]};
type CatalogRow = {id:string;name?:string;text?:string};
type Catalog = Record<Axis, CatalogRow[]>;
type Outcome = 'solo'|'assisted'|'unmet';
type Attempt = {at:number;outcome:Outcome};
type Bucket = {
  id:string;name:string;questions:number[];closed:number;expected:number;
  latest:Map<string,Map<string,Attempt>>;
};
const axes:Axis[]=['competencies','concepts','objectives','criteria'];
const severity={solo:0,assisted:1,unmet:2};
const pair=(assignmentId:string,itemId:string)=>JSON.stringify([assignmentId,itemId]);

// Only attributed outcomes participate in the distribution. A linked question may still
// be visible as planned coverage, even if it is pending or needs a teacher's review.
function outcomeOf(o:Observation,signals:Signal[],axis:Axis,id:string,links:Links):Outcome|null {
  if(o.verifiedAt&&links[axis].length===1)return 'solo';
  const matching=signals.filter(s=>s.links[axis].length===1&&s.links[axis][0].id===id);
  if(matching.some(s=>s.state==='understanding'))return 'unmet';
  if(matching.some(s=>s.state==='autonomy'))return 'assisted';
  if(links[axis].length!==1||signals.some(s=>s.state==='review'))return null;
  if(o.status==='INCORRECT_EXHAUSTED')return 'unmet';
  if(o.status==='CLOSED_ASSESSED'){
    if(links.criteria.length!==1||o.points==null)return null;
    if(Number(o.points)<=0||o.gaps.some(g=>g.diagnosis==='NOT_ACHIEVED'))return 'unmet';
  }
  return o.helps>0?'assisted':'solo';
}

function record(bucket:Bucket,student:string,criterion:string,attempt:Attempt){
  const recent=bucket.latest.get(student)??new Map<string,Attempt>();
  const prev=recent.get(criterion);
  if(!prev||attempt.at>prev.at||(attempt.at===prev.at&&severity[attempt.outcome]>severity[prev.outcome])){
    recent.set(criterion,attempt);
  }
  bucket.latest.set(student,recent);
  bucket.closed++;
}

export function buildLearningMap(items:Item[],observations:Observation[],students:Student[],catalog:Catalog,
  classify:(o:Observation,links:Links)=>Signal[],eligible:(o:Observation)=>boolean){
  const questions=items.map(({assignmentId,itemId,title,number,cutId,language,version})=>
    ({assignmentId,itemId,title,number,cutId,language,version}));
  const byQuestion=new Map(items.map(i=>[pair(i.assignmentId,i.itemId),i]));
  const buckets=new Map<Axis,Map<string,Bucket>>();
  for(const axis of axes){
    const rows=new Map<string,Bucket>();
    buckets.set(axis,rows);
    function row(id:string,name:string){
      if(!rows.has(id))rows.set(id,{id,name,questions:[],expected:0,closed:0,latest:new Map()});
      return rows.get(id)!;
    }
    // Prefer published names, including historical curriculum links. Fill in
    // untaught entries from this offering only.
    items.forEach((item,n)=>{
      for(const link of item.links[axis]){
        const b=row(link.id,link.name);
        b.questions.push(n);
        b.expected+=item.recipients??students.length;
      }
    });
    for(const entry of catalog[axis])row(entry.id,entry.name||entry.text||entry.id);
  }

  const roster=new Set(students.map(s=>s.id));
  for(const o of observations){
    const ref=pair(o.assignmentId,o.itemId),item=byQuestion.get(ref);
    if(!item||!roster.has(o.studentId)||!eligible(o))continue;
    const signals=classify(o,item.links);
    for(const axis of axes){
      for(const link of item.links[axis]){
        const outcome=outcomeOf(o,signals,axis,link.id,item.links);
        if(!outcome)continue;
        const criteria=item.links.criteria.length===1?item.links.criteria:
          signals.filter(s=>s.links[axis].some(l=>l.id===link.id)).flatMap(s=>s.links.criteria);
        const criterion=axis==='criteria'?link.id:criteria.length===1?criteria[0].id:ref;
        record(buckets.get(axis)!.get(link.id)!,o.studentId,criterion,{at:Number(o.verifiedAt??o.assessedAt??0),outcome});
      }
    }
  }
  const levels=new Map(students.map(s=>[s.id,new Map(s.levels.map(l=>[l.id,l.level]))]));
  const rows=axes.flatMap(axis=>Array.from(buckets.get(axis)!.values(),({latest,...row})=>{
    // First bucket is always the strongest outcome. Last is missing evidence.
    const distribution=axis==='competencies'?[0,0,0,0,0]:[0,0,0,0];
    for(const s of students){
      if(axis==='competencies'){
        const level=levels.get(s.id)?.get(row.id);
        distribution[level!=null&&Number.isInteger(level)&&level>=0&&level<=3?3-level:4]++;
      }else{
        const recent=latest.get(s.id);
        let index=recent?0:3;
        for(const attempt of recent?.values()??[])index=Math.max(index,severity[attempt.outcome]);
        distribution[index]++;
      }
    }
    return {...row,axis,distribution};
  }));
  return {rows,questions};
}
