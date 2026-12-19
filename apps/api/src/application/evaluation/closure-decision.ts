import type {Settings} from './mastery.js';

export type Verification={
  key:string; item:string; criterion:string; origin:'class'|'digital'; source:string; at:number;
  outcome:'verified'|'assisted'|'unmet'|'review'; ratio:number|null; // 0..10000 of rubric maximum
  actor:string; task?:string; support?:string; reason?:string;
};
export type Requirement={item:string;criterion:string;valid:boolean;maximum:string;earned:string};
export type Step=Requirement&{evidence:Verification[];closed:boolean;eligible:boolean;verified:number;ratio:number|null};
export type AcademicState='legacy'|'off'|'approved'|'pending'|'check'|'insufficient'|'observe'|'proposed'|'ready'|'applied'|'reversed';

export function threshold(basis:number,precision:number){
  return Math.ceil(5*basis*10**precision/10000)/10**precision;
}

// Point amounts are decimals with up to 16 fractional digits. Round once on the original scale.
const units=(text:string)=>{
  if(!/^\d+(\.\d{1,16})?$/.test(text))throw Error('Puntaje de origen inválido');
  const [a,b='']=text.split('.');
  return BigInt(a+b.padEnd(16,'0'));
};
export function contrast(items:{id:string;maximum:string;earned:string}[],steps:Step[],precision:number){
  let maximum=0n,points=0n;
  for(const item of items){
    const top=units(item.maximum),original=units(item.earned);
    const step=steps.find(x=>x.item===item.id);
    if(top<=0n||original>top)return null;
    maximum+=top;
    if(step){
      if(!step.eligible||step.ratio==null)return null;
      points+=top*BigInt(step.ratio);
    }else points+=original*10000n;
  }
  if(!maximum||steps.some(s=>!items.some(i=>i.id===s.item)))return null;
  const scale=10**precision,total=maximum*10000n;
  return Number((points*5n*BigInt(scale)+total/2n)/total)/scale;
}
export function assessStep(req:Requirement,proofs:Verification[],minimum:number):Step{
  const evidence=proofs.filter(p=>p.item===req.item&&p.criterion===req.criterion);
  // Practice is never in this list. A contradictory check requires fresh evidence.
  const valid:Verification[]=[];
  for(const proof of evidence){
    if(proof.outcome==='unmet'||proof.outcome==='review')valid.length=0;
    if(proof.outcome==='verified'&&!valid.some(p=>p.key===proof.key))valid.push(proof);
  }
  const closed=req.valid&&valid.length>=minimum;
  const graded=valid.filter(p=>p.ratio!=null).slice(-minimum);
  const eligible=closed&&graded.length===minimum;
  return {...req,evidence,closed,verified:valid.length,eligible,
    ratio:eligible?Math.min(...graded.map(p=>p.ratio!)):null};
}
export function academicDecision(input:{
 settings:Settings; precision:number; grade:number; steps:Step[]; trial:number|null;
 obstruction?:string;approve?:boolean;
}):{state:AcademicState;message:string;target:number;delta:number}{
 const {settings:v,precision,grade,steps,trial}=input;
 const target=threshold(v.passBps,precision);
 const result=(state:AcademicState,message:string)=>({state,message,target,delta:state==='ready'?Number((target-grade).toFixed(precision)):0});
 if(v.recoveryMode==='legacy')return result('legacy','Se conserva la política de créditos del taller original.');
 if(v.recoveryMode==='off')return result('off','Recuperación académica desactivada.');
 if(grade>=target)return result('approved','El taller ya alcanza el mínimo. El acompañamiento sigue disponible.');
 if(input.obstruction)return result('check',input.obstruction);
 if(!steps.length||steps.some(s=>!s.valid))return result('check','Revisar la atribución de los aprendizajes pendientes.');
 if(!steps.every(s=>s.closed))return result('pending','Falta verificar el aprendizaje en los criterios pendientes.');
 if(!steps.every(s=>s.eligible)||trial===null)return result('check','Logro verificado. Falta publicar su equivalencia con la rúbrica original.');
 if(trial<target)return result('insufficient','El contraste no alcanza el mínimo. Solicita una evaluación complementaria.');
 if(v.recoveryMode==='observe')return result('observe','En observación. La recuperación propuesta no cambia la nota.');
 if(v.recoveryMode==='teacher'&&!input.approve)return result('proposed','Cumple los criterios. Falta aprobar la recuperación.');
 return result('ready','Cumple los criterios de recuperación.');
}
