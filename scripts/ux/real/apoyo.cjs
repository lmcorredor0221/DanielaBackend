// Administrative operations restricted to this newly provisioned local installation.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),pg=require('pg'),{randomBytes}=require('node:crypto');
const dir=path.join(os.tmpdir(),'daniela-ux3-class'),ctx=JSON.parse(fs.readFileSync(path.join(dir,'session.json')));
const {env,roles}=ctx,mode=process.argv[2],tenantId='inst_andina';
const root=new URL(roles.MIGRATION_DATABASE_URL);
if(root.hostname!=='127.0.0.1'||root.pathname!=='/ux3'||!Object.values(roles).every(v=>new URL(v).host===root.host&&new URL(v).pathname===root.pathname))throw Error('Solo aula aislada');
Object.assign(process.env,env);
const control='platform_control',runtime=new pg.Pool({connectionString:roles.APP_DATABASE_URL}),globalDb=new pg.Pool({connectionString:roles.PLATFORM_DATABASE_URL});
async function prepare(){
  const {bootstrapPlatformAdmin}=await import('../../../apps/api/dist/security/platform-bootstrap.service.js');
  const {PgPlatformTenantSettingsRepository}=await import('../../../apps/api/dist/infrastructure/pg/platform-tenant-settings.repo.js');
  const repo=new PgPlatformTenantSettingsRepository(globalDb,control);
  const keyFile=path.join(dir,'control.json');
  if(!fs.existsSync(keyFile)){
    const setup=new pg.Pool({connectionString:roles.MIGRATION_DATABASE_URL});
    const account=await bootstrapPlatformAdmin(setup,control,{action:'create',username:'coordinacion',password:randomBytes(25).toString('hex')+'!1aZ'});
    await setup.end();
    if(!account.principalId)throw Error('Sin administrador');
    fs.writeFileSync(keyFile,JSON.stringify({actorId:account.principalId}),{flag:'wx'});
  }
  const {actorId}=JSON.parse(fs.readFileSync(keyFile));
  if(mode==='piloto'){
    const policy=(await repo.getAuthSettings(actorId,tenantId)).policy;
    if(!policy)throw Error('Política ausente');
    if(!policy.pocAccess.enabled){
      const stamp=Date.now();
      const r=await repo.updatePocAccessPolicy({actorId,tenantId,now:stamp,expectedVersion:policy.version,pocAccess:{
        enabled:true,startsAt:new Date(stamp-1000).toISOString(),endsAt:new Date(stamp+10800000).toISOString(),allowInstitutionalHandoff:true,channels:[]}});
      console.log('Piloto',r.status);
    }
    const migration=new pg.Client({connectionString:roles.MIGRATION_DATABASE_URL});
    await migration.connect();
    try{
      for(const id of ['D','E1','E2','E3'])await migration.query("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$4,$5,'local','ACTIVE',$6) ON CONFLICT(id) DO NOTHING",['usr_inv_'+id,tenantId,'alta'+id.toLowerCase()+'@aula.test','Activación '+id,id==='D'?'docente':'estudiante',Date.now()]);
    }finally{await migration.end()}
    return;
  }
  if(mode==='invitaciones'||mode==='pase'){
    const {UserAccessInvitationService}=await import('../../../apps/api/dist/application/user-access-invitation.service.js');
    const {PilotAccessGrantService}=await import('../../../apps/api/dist/application/pilot-access-grant.service.js');
    const id=process.argv[3];
    if(!['D','E1','E2','E3'].includes(id))throw Error('Perfil desconocido');
    const local=mode==='pase'?null:await new UserAccessInvitationService(runtime).issue({tenantId,actorId:'usr_admin',userId:'usr_inv_'+id,purpose:'LOCAL_SETUP'});
    const pilot=await new PilotAccessGrantService(runtime).issue({tenantId,actorId:'usr_admin',userId:'usr_'+id});
    if(process.stdout.isTTY)throw Error('Solo por canal de proceso');
    process.stdout.write(JSON.stringify({local,pilot}));return;
  }
  if(mode==='presupuesto'||mode==='ritmo'){
    const {PlatformTenantAiConfigService}=await import('../../../apps/api/dist/application/platform/tenant-ai-config.service.js');
    const service=new PlatformTenantAiConfigService(repo,{appKek:env.APP_KEK});
    const before=await service.get(actorId,tenantId);
    if(mode==='ritmo'){
      if(!before.providers.deepseek.credentialConfigured || Number(before.quotas.monthlyBudgetUsd)!==1)throw Error('Sin presupuesto establecido');
      const next=await service.update(actorId,tenantId,{expectedVersion:before.version,quotas:{tokensPerMinute:240000}});
      console.log(next?.quotas.tokensPerMinute,next?.quotas.monthlyBudgetUsd,next?.quotas.monthlyTokenLimit);
      return;
    }
    if(before.providers.deepseek.credentialConfigured)throw Error('Ya se ha configurado la cuenta');
    const key=require('dotenv').parse(fs.readFileSync('.env')).DEEPSEEK_API_KEY;
    if(!key)throw Error('No hay credencial');
    const next=await service.update(actorId,tenantId,{expectedVersion:before.version,activeProvider:'deepseek',models:{deepseek:'deepseek-flash'},
      credentials:{deepseek:{action:'replace',secret:key}},maxOutputTokens:4000,quotas:{monthlyTokenLimit:600000,monthlyBudgetUsd:1,dailyTokensPerUser:400000,tokensPerMinute:60000}});
    console.log(next?.status||next?.activeProvider,next?.providers?.deepseek.model,next?.quotas.monthlyBudgetUsd,next?.quotas.monthlyTokenLimit);
    return;
  }
  throw Error('Operación inválida');
}
prepare().catch(e=>{console.error(e.code||e.name,e.message?.slice(0,100));process.exitCode=1}).finally(()=>Promise.all([runtime.end(),globalDb.end()]));
