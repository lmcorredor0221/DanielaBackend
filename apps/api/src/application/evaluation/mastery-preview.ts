import type pg from 'pg';
import type {z} from 'zod';
import type {SecurityPrincipal} from '@plataforma/domain';
import {withTenant} from '../../db/tenant-context.js';
import {LearningGapsQuery} from './learning-gaps.js';
import {decide} from './mastery.js';
import type {masterySimulation} from './mastery-policy.js';

export async function previewMastery(pool:pg.Pool,p:SecurityPrincipal,x:z.infer<typeof masterySimulation>){
  if(p.isSuperAdmin||!['admin','docente'].includes(p.role))
    throw Object.assign(new Error('Sin acceso a la simulación.'),{status:403,code:'FORBIDDEN'});
  const example=decide(x.settings,x.evidence.map((r,i)=>({...r,itemId:String(i),at:i+1,
    criterion:'example',closedAt:0,failed:false,open:false})));
  if(!x.impact)return {example};
  const {period,subject,section}=x.scope;
  const sections=await withTenant(pool,p.tenantId,async c=>(await c.query(`SELECT cs.id,cs.teacher_id
    FROM class_sections cs JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
    WHERE cs.tenant_id=$1 AND cs.retired_at IS NULL AND cs.scope_resolution<>'UNRESOLVED'
      AND (cs.period_id=$2 OR ($2='' AND ap.current)) AND ($3='' OR cs.subject_id=$3)
      AND ($4='' OR cs.id=$4) AND ($5::boolean OR cs.teacher_id=$6)
      AND EXISTS(SELECT 1 FROM section_teacher_assignments a WHERE a.tenant_id=cs.tenant_id
        AND a.section_id=cs.id AND a.teacher_id=cs.teacher_id AND a.grant_kind='CURRENT_ASSIGNMENT'
        AND a.valid_from<=$7 AND a.revoked_at IS NULL AND a.valid_to IS NULL)
    ORDER BY cs.id LIMIT 41`,[p.tenantId,period,subject,section,p.role==='admin',p.userId,Date.now()])).rows);
  if(sections.length>40)throw Object.assign(new Error('Selecciona una materia para acotar la simulación.'),{status:400,code:'BAD_REQUEST'});
  const impact:Record<string,{total:number;valid:number;enough:number;before:number;after:number}>={};
  let included=0;
  // Administration sees totals only, restricted to evidence visible to each current teacher.
  for(const s of sections){
    const data=await new LearningGapsQuery(pool).read({tenantId:p.tenantId,role:'docente',userId:s.teacher_id},s.id,{},x.settings);
    if(!('mastery' in data)||!data.mastery.comparison||!data.mastery.baseline)continue;
    included++;
    const before=data.mastery.baseline;
    data.mastery.comparison.forEach((r,i)=>{
      const bin=impact[r.axis]??={total:0,valid:0,enough:0,before:0,after:0};
      bin.total++;
      if(r.n)bin.valid++;
      if(r.enough)bin.enough++;
      if(r.points<r.n*x.settings.target)bin.after++;
      if(before[i].points<before[i].n*data.mastery!.settings.target)bin.before++;
    });
  }
  return {example,impact,included};
}
