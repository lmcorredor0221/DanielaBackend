import type pg from 'pg';
import {z} from 'zod';
import type {SecurityPrincipal} from '@plataforma/domain';
import {defaults,policyFields,settingsSchema,type Settings} from './mastery.js';

const id=z.string().max(64);
const scopeSchema=z.object({period:id,subject:id,section:id}).strict();
export const masteryQuery=z.object({scope:scopeSchema}).strict();
const grant=z.object({kind:z.enum(['coordinator','teacher']),user:id.min(1),period:id,subject:id,fields:z.array(z.string().refine(k=>policyFields.includes(k))).min(1),
  min:z.record(z.string(),z.number().int()),max:z.record(z.string(),z.number().int())}).strict();
export const masteryChange=masteryQuery.extend({
  version:z.string().max(200),settings:settingsSchema,delegates:z.array(grant).max(100).optional(),
  publish:z.boolean(),reason:z.string().trim().max(500)
}).strict();
export const masterySimulation=masteryQuery.extend({settings:settingsSchema,
  evidence:z.array(z.object({assignmentId:z.string().max(20),category:z.number().int().min(0).max(4)}).strict()).max(10),
  impact:z.boolean()}).strict();
type Scope=z.infer<typeof scopeSchema>;
type Grant=z.infer<typeof grant>;
type Change=z.infer<typeof masteryChange>;
type Row={period:string;subject:string;section:string;revision:number;settings:Settings;delegates:Grant[];published:boolean};
const fault=(message:string,status=403)=>Object.assign(new Error(message),{status,code:status===403?'FORBIDDEN':'MASTERY_CONFLICT'});
const projection=`revision::float8 AS revision,period_id AS period,subject_id AS subject,section_id AS section,
  settings,delegates,published,reason,actor_id AS actor,created_at::float8 AS at,base_revision::float8 AS base`;
const level=(r:Scope)=>r.section?3:r.subject?2:r.period?1:0;
const empty={period:'',subject:'',section:'',revision:0,settings:defaults,delegates:[] as Grant[],published:true};
async function chain(c:pg.PoolClient,t:string,s:Scope){
  return (await c.query<Row>(`SELECT DISTINCT ON(period_id,subject_id,section_id) ${projection}
    FROM mastery_policies WHERE tenant_id=$1 AND published AND period_id IN ('',$2)
      AND subject_id IN ('',$3) AND section_id IN ('',$4)
    ORDER BY period_id,subject_id,section_id,revision DESC`,[t,s.period,s.subject,s.section])).rows
    .map(row=>({...row,settings:{...defaults,...row.settings}})).sort((a,b)=>level(b)-level(a));
}
export async function effectiveMastery(c:pg.PoolClient,t:string,period:string,subject:string,section:string){
  // A template is adopted explicitly. Changes to a template never rewrite an earlier period.
  const row=(await chain(c,t,{period,subject,section})).find(x=>x.period)||empty;
  return {revision:row.revision,settings:row.settings,algorithm:1,level:level(row)};
}
export async function manageMastery(c:pg.PoolClient,p:SecurityPrincipal,s:Scope,change?:Change){
  const admin=p.role==='admin'&&!p.isSuperAdmin;
  if(!admin&&(p.role!=='docente'||p.isSuperAdmin))throw fault('Se requiere acceso académico.');
  const t=p.tenantId;
  if(change)await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',['mastery:'+t]);
  const rows=await chain(c,t,s);
  const template=rows.find(x=>!x.period)||empty;
  const grants=template.delegates.filter(g=>g.user===p.userId);
  const catalog=(await c.query(`SELECT p.id AS period,p.name AS year,p.lifecycle_status AS status,
    cs.id AS section,cs.group_name AS label,cs.teacher_id AS teacher,sub.id AS subject,sub.name AS title,
    EXISTS(SELECT 1 FROM section_teacher_assignments a WHERE a.tenant_id=p.tenant_id AND a.section_id=cs.id
      AND a.teacher_id=$2 AND a.grant_kind='CURRENT_ASSIGNMENT' AND a.valid_to IS NULL AND a.revoked_at IS NULL
      AND a.valid_from<=$3) AS assigned
    FROM academic_periods p LEFT JOIN class_sections cs ON cs.tenant_id=p.tenant_id AND cs.period_id=p.id
      AND cs.retired_at IS NULL AND cs.scope_resolution<>'UNRESOLVED'
    LEFT JOIN subjects sub ON sub.id=cs.subject_id AND sub.tenant_id=cs.tenant_id
    WHERE p.tenant_id=$1 ORDER BY p.current DESC,p.name,sub.name,cs.group_name`,[t,p.userId,Date.now()])).rows
    .filter(r=>admin||r.assigned||grants.some(g=>(!g.period||g.period===r.period)&&(!g.subject||g.subject===r.subject)));
  const context=catalog.find(r=>r.period===s.period&&(!s.subject||r.subject===s.subject)&&(!s.section||r.section===s.section));
  if((s.section&&!s.subject)||(s.subject&&!s.period)||(s.period&&!context))throw fault('Ámbito académico no disponible.');
  const closed=!!context&&!['ACTIVE','PREPARING'].includes(context.status);
  if(change&&context){
    const locked=(await c.query('SELECT lifecycle_status FROM academic_periods WHERE tenant_id=$1 AND id=$2 FOR SHARE',[t,s.period])).rows[0];
    if(!locked||!['ACTIVE','PREPARING'].includes(locked.lifecycle_status))throw fault('El periodo ya no admite cambios.');
  }
  const permission=grants.find(g=>g.kind==='coordinator'&&g.period===s.period&&g.subject===s.subject&&!s.section)||
    (s.section&&context?.assigned?grants.find(g=>g.kind==='teacher'&&g.subject===s.subject&&g.period===s.period):undefined);
  const allowed=closed?[]:admin?policyFields:permission?.fields||[];
  const history=(await c.query(`SELECT ${projection},(SELECT name FROM users u WHERE u.tenant_id=m.tenant_id AND u.id=m.actor_id) AS author
    FROM mastery_policies m WHERE tenant_id=$1 AND period_id=$2 AND subject_id=$3 AND section_id=$4
    ORDER BY revision DESC LIMIT 30`,[t,s.period,s.subject,s.section])).rows;
  const current=rows.find(x=>level(x)===level(s));
  const parent=rows.find(x=>level(x)<level(s)&&(level(s)===1||x.period))||empty;
  const live=current||(level(s)===1?empty:parent);
  const version=[history[0]?.revision||0,...rows.map(x=>x.revision)].join('.');
  const trustees=admin&&!s.period?(await c.query(`SELECT id,name FROM users WHERE tenant_id=$1 AND role='docente' AND status='ACTIVE' ORDER BY name`,[t])).rows:[];
  if(change){
    if(!allowed.length)throw fault('Solo consulta en este ámbito.');
    if(change.version!==version)throw fault('La configuración cambió. Recarga antes de guardar.',409);
    if(change.publish&&change.reason.length<5)throw fault('Describe el motivo de publicación.',400);
    if(change.delegates&&(!admin||s.period))throw fault('Solo administración institucional puede delegar.');
    const unique=new Set<string>();
    for(const g of change.delegates||[]){
      const key=JSON.stringify([g.kind,g.user,g.period,g.subject]);
      if(unique.has(key))throw fault('Agrupa los permisos de cada persona para este ámbito.',400);
      unique.add(key);
      if((g.kind==='teacher'&&!g.subject)||!trustees.some(u=>u.id===g.user)||(!g.period&&g.subject)||
        (g.period&&!catalog.some(r=>r.period===g.period&&(!g.subject||r.subject===g.subject))))
        throw fault('Revisa la persona y el ámbito de la delegación.',400);
      for(const k of g.fields)if(g.min[k]>g.max[k])throw fault('Revisa el intervalo delegado.',400);
    }
    for(const k of policyFields as (keyof Settings)[]){
      const value=change.settings[k];
      if(value===live.settings[k])continue;
      if(!allowed.includes(k)||(!admin&&typeof value==='number'&&permission&&
        (value<permission.min[k]||value>permission.max[k])))throw fault('Este ajuste excede los permisos delegados.');
    }
    const rev=(await c.query(`INSERT INTO mastery_policies
      (tenant_id,period_id,subject_id,section_id,actor_id,settings,delegates,reason,published,base_revision,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING revision`,
      [t,s.period,s.subject,s.section,p.userId,JSON.stringify(change.settings),JSON.stringify(s.period?[]:change.delegates||template.delegates),
        change.reason,change.publish,live.revision,Date.now()])).rows[0];
    return {revision:Number(rev.revision)};
  }
  const safe=(r:Row)=>({settings:r.settings,revision:r.revision,level:level(r)});
  return {scope:s,admin,catalog:catalog.map(({teacher,assigned,...row})=>row),allowed,closed,version,trustees,
    ranges:permission&&{min:permission.min,max:permission.max},current:safe(live),parent:safe(parent),defaults,
    delegates:admin&&!s.period?template.delegates:undefined,
    history:history.map(({delegates,...r})=>({...r,settings:{...defaults,...r.settings},delegates:admin&&!s.period?delegates:undefined}))};
}
