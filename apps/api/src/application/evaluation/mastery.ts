import {z} from 'zod';
import type {Item,Observation,Links} from './learning-gaps.js';

const integer=(min:number,max:number)=>z.number().int().min(min).max(max);
const action=z.enum(['review','tutor','workshop','both']);
const percent=integer(0,100);
const fields={
  recoveryMode:z.enum(['legacy','off','observe','teacher','auto']).default('legacy'),
  passBps:integer(1,10000).default(7500),recoveryDays:integer(0,365).default(0),
  h1:percent,h2:percent,h3:percent,target:integer(1,100),urgent:integer(1,99),
  minimum:integer(2,8),freq:integer(2,5),window:integer(3,10),autonomy:percent,
  early:z.enum(['review','tutor']),basic:action,priority:action,verify:z.enum(['review','workshop']),
  closure:integer(1,3),group:integer(2,50),prevalence:integer(5,100)
};
export const policyFields=Object.keys(fields);
export const settingsSchema=z.object(fields).strict().refine(v=>v.h1>=v.h2&&v.h2>=v.h3&&v.h3>0&&
  v.target>v.urgent&&v.minimum<=v.window&&v.freq<=v.window,
  'Revisa el orden de pesos, los umbrales y el tamaño de la ventana.');
export type Settings=z.infer<typeof settingsSchema>;
export const defaults:Settings={recoveryMode:'legacy',passBps:7500,recoveryDays:0,h1:85,h2:70,h3:50,target:75,urgent:40,minimum:3,freq:2,window:5,autonomy:50,
  early:'tutor',basic:'tutor',priority:'both',verify:'workshop',closure:1,group:2,prevalence:20};
type Fact={assignmentId:string;itemId:string;at:number;category:number;criterion:string;closedAt:number;
  open:boolean;failed:boolean};
export function decide(v:Settings,history:Fact[]){
  // Only closed episodes of this criterion are retired. Keep the original counts for audit.
  const closed=new Map<string,number>();
  for(const f of history)if(f.closedAt)closed.set(f.criterion,Math.max(f.closedAt,closed.get(f.criterion)||0));
  const active=history.filter(f=>!closed.has(f.criterion)||f.at>closed.get(f.criterion)!);
  const evidence=active.slice(-v.window);
  const counts=[0,0,0,0,0];
  for(const f of evidence)counts[f.category]++;
  const [a,b,c,d,e]=counts,n=evidence.length,ok=n-e;
  const points=100*a+v.h1*b+v.h2*c+v.h3*d;
  const last=evidence.at(-1);
  const occasions=(items:Fact[])=>new Set(items.map(x=>x.assignmentId)).size;
  const attempts=occasions(evidence);
  const same=evidence.filter(f=>!!last?.criterion&&f.criterion===last.criterion);
  const errors=occasions(same.filter(f=>f.category===4));
  const assisted=occasions(same.filter(f=>f.category>0&&f.category<4));
  const enough=n>=v.minimum&&attempts>=2;
  const recurrent=last?.category===4&&errors>=v.freq;
  const res=(state:string,reason:string,action:'review'|'tutor'|'workshop'|'both'='review')=>
    ({counts,n,ok,points,attempts,errors,assisted,enough,state,reason,action,evidence,retired:history.length-active.length});
  if(!n)return closed.size?res('Superada','Comprobación autónoma publicada'):res('Sin evidencia','Esperar resultados publicados');
  if(active.some(f=>f.open))return res('En seguimiento','Consultar el apoyo vigente');
  if(!last?.criterion&&e)return res('Por verificar','Falta atribuir un criterio único');
  if(!enough){
    if(recurrent)return res('Apoyo preventivo','Errores en talleres distintos. Falta cobertura',v.early);
    return res('Provisional',last?.category===4?'Contrastar en clase con otra pregunta':'Recoger más evidencia');
  }
  if(recurrent&&points<n*v.target){
    if(points<n*v.urgent||same.some(f=>f.failed))return res('Brecha prioritaria','Error recurrente y puntaje crítico o verificación fallida',v.priority);
    return res('Brecha focal','Último resultado incorrecto y errores recurrentes',v.basic);
  }
  if(e)return res('Por verificar',last?.category===4?'Contrastar en clase':'Revisar la evolución reciente');
  if(assisted>=2&&ok&&100*a<v.autonomy*ok)return res('Verificar autonomía','Apoyo reiterado en el mismo criterio',v.verify);
  if(points<n*v.target)return res('Por verificar','Revisar la dificultad y las ayudas');
  return res('Sin señal nueva','Continuar observando');
}

const axes=(['competencies','concepts','objectives','criteria'] as const);
type Pair={axis:keyof Links;id:string;name:string;studentId:string;total:number;facts:Fact[]};
export function masteryRows(items:Item[],observations:Observation[],settings:Settings){
  const pairs=new Map<string,Pair>();
  const key=(...ids:string[])=>JSON.stringify(ids);
  const byItem=new Map(items.map(i=>[key(i.assignmentId,i.itemId),i]));
  const seen=new Set<string>();
  for(const o of observations){
    const k=key(o.assignmentId,o.itemId),item=byItem.get(k);
    const unique=key(o.studentId,k);
    if(!item||item.graded===false||seen.has(unique))continue;
    seen.add(unique);
    const valid=o.published&&!o.pending&&o.planStatus!=='SUPERSEDED'&&o.sessionStatus==='COMPLETED'&&
      !o.gaps.some(g=>g.gapType==='PARTIAL')&&['CORRECT','INCORRECT_EXHAUSTED'].includes(o.status);
    const result=o.reconciliation?.results.find(r=>r.sourceItemId===o.itemId);
    const criterion=item.links.criteria.length===1?item.links.criteria[0].id:'';
    const fact:Fact={assignmentId:o.assignmentId,itemId:o.itemId,criterion,at:Number(o.assessedAt)||0,
      category:o.status==='CORRECT'?Math.min(o.helps,3):4,
      closedAt:o.verifiedAt|| (result?.outcome==='INDEPENDENT'?
        Number(o.reconciliation?.at||o.assessedAt):0),
      open:!!o.gaps.length&&(!!o.hasTutor||!!o.hasPractice)&&result?.outcome!=='UNMET',failed:result?.outcome==='UNMET'};
    for(const axis of axes){
      if(item.links[axis].length!==1)continue;
      const {id,name}=item.links[axis][0],pk=key(o.studentId,axis,id);
      const pair=pairs.get(pk)??{axis,id,name,studentId:o.studentId,total:0,facts:[] as Fact[]};
      pair.total++;
      if(valid)pair.facts.push(fact);
      pairs.set(pk,pair);
    }
  }
  return Array.from(pairs.values(),({facts,...data})=>{
    facts.sort((a,b)=>a.at-b.at||(a.assignmentId<b.assignmentId?-1:a.assignmentId>b.assignmentId?1:a.itemId<b.itemId?-1:a.itemId>b.itemId?1:0));
    return {...data,valid:facts.length,...decide(settings,facts)};
  });
}
