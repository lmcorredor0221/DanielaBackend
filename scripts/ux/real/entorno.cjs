// Independent local installation, never reuses an existing data directory or environment.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{randomBytes}=require('node:crypto');
const {execFileSync,spawn}=require('node:child_process'),{Client}=require('pg');
const {allocatePort}=require('../../exec/baseline-environment.cjs');
const {runMigrations}=require('../../migrate-db.cjs'),{provision}=require('../../provision-runtime.cjs');
const secret=()=>randomBytes(32).toString('hex'), tmp=path.join(os.tmpdir(),'daniela-ux3-class'),state=path.join(tmp,'session.json');
const local=require('dotenv').parse(fs.readFileSync('.env'));
const pg=path.join(process.env.LOCALAPPDATA,'Daniela','dependencies','postgresql-18.7','pgsql','bin');
function launch(name,args){execFileSync(path.join(pg,name+'.exe'),args,{windowsHide:true,encoding:'utf8',stdio:'ignore'})}
const save=o=>fs.writeFileSync(state,JSON.stringify(o));
async function create(){
  fs.mkdirSync(tmp);
  const pw=path.join(tmp,'init.txt'), password=secret(), port=await allocatePort(), dir=path.join(tmp,'data');
  fs.writeFileSync(pw,password+'\n',{flag:'wx'});
  try{launch('initdb',['-D',dir,'--auth=scram-sha-256','--pwfile='+pw,'-U','postgres','--encoding=UTF8','--locale=C'])}
  finally{fs.unlinkSync(pw)}
  launch('pg_ctl',['-D',dir,'-l',path.join(tmp,'postgres.log'),'-o','-h 127.0.0.1 -p '+port,'-w','start']);
  const conn=(user,key=secret())=>'postgres://'+user+':'+key+'@127.0.0.1:'+port+'/ux3';
  const admin=conn('postgres',password), c=new Client({connectionString:admin.replace('/ux3','/postgres')});
  await c.connect();try{await c.query('CREATE DATABASE ux3')}finally{await c.end()}
  const roles={MIGRATION_DATABASE_URL:admin,APP_DATABASE_URL:conn('ux_app'),PLATFORM_DATABASE_URL:conn('ux_platform'),PG_BOSS_DATABASE_URL:conn('ux_boss')};
  const api=await allocatePort(),url='http://127.0.0.1:'+api;
  const env={NODE_ENV:'production',PORT:String(api),HOST:'127.0.0.1',AUTH_MODE:'local',AI_MODE:'live',ENABLE_DEMO_ENDPOINTS:'false',
    DEFAULT_TENANT_ID:'inst_andina',APP_DATABASE_URL:roles.APP_DATABASE_URL,DATABASE_URL:roles.APP_DATABASE_URL,
    PG_BOSS_DATABASE_URL:roles.PG_BOSS_DATABASE_URL,SESSION_SECRET:secret(),JWT_SECRET:secret(),APP_KEK:secret(),
    AUTH_ACCESS_HMAC_KEYS_JSON:JSON.stringify({ux:secret()}),AUTH_ACCESS_HMAC_ACTIVE_KEY_ID:'ux',AUTH_ACCESS_DISCOVERY_ENABLED:'false',
    ALLOWED_ORIGINS:url,PUBLIC_AUTH_ORIGIN:url,KNOWLEDGE_HYBRID_ENABLED:'true',DANIELA_EMBEDDING_MODEL_DIR:local.DANIELA_EMBEDDING_MODEL_DIR,
    DANIELA_EMBEDDING_SECRET:secret(),DANIELA_EMBEDDING_PORT:String(await allocatePort()),
    MATH_TRACE_DIR:path.join(tmp,'traces'),BLOB_STORAGE_PATH:path.join(tmp,'blobs'),DOTENV_CONFIG_PATH:path.join(tmp,'no-env')};
  save({roles,env,url});
}
async function main(){
  if(!fs.existsSync(state))await create();
  const ctx=JSON.parse(fs.readFileSync(state)), {roles,env,url}=ctx;
  if(!Object.values(roles).every(v=>new URL(v).hostname==='127.0.0.1'&&new URL(v).pathname==='/ux3'))throw Error('Base fuera del entorno');
  Object.assign(process.env,env);
  if(!env.JWT_KEYRING){
    const {generateKeyEntry}=await import('../../../apps/api/dist/security/tokens.js');
    const {publicKey,privateKey,...stored}=await generateKeyEntry('institucional-ux3');
    env.JWT_KEYRING=JSON.stringify([stored]);save(ctx);
  }
  if(!ctx.migrated){
    process.env.MIGRATION_DATABASE_URL=roles.MIGRATION_DATABASE_URL;
    if(ctx.accounts)throw Error('No ejecutar con cuentas existentes');
    await runMigrations(roles.MIGRATION_DATABASE_URL+'?options='+encodeURIComponent('-c app.mt_ai_plaintext_drop_enabled=true'));
    await runMigrations(roles.MIGRATION_DATABASE_URL,{migrationsDir:path.resolve('db/optional')});
    console.log(await provision({...roles,RUNTIME_PROVISION_CONFIRM:'provision-runtime-roles'}));
    delete process.env.MIGRATION_DATABASE_URL;
    ctx.migrated=true;save(ctx);
  }
  if(!ctx.accounts){
    const c=new Client({connectionString:roles.MIGRATION_DATABASE_URL});await c.connect();
    try{ctx.accounts=await require('./aula.cjs')(c);save(ctx)}finally{await c.end()}
  }
  if(process.argv[2]==='prepare')return;
  const children=[];
  const light={...Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|userprofile|localappdata|windir|systemroot|temp|tmp|appdata|comspec|pathext|psmodulepath|programdata|programfiles|username)$/i.test(k))),...env};
  for(const [id,exe,entry] of [['embeddings',local.DANIELA_EMBEDDING_PYTHON,'scripts/embeddings/server.py'],['api',process.execPath,'apps/api/dist/server.js'],['worker',process.execPath,'apps/api/dist/jobs/worker-main.js']]){
    const log=fs.openSync(path.join(tmp,id+'.log'),'a');
    const child=spawn(exe,[entry],{env:light,windowsHide:true,stdio:['ignore',log,log]});children.push(child);
    console.log(id,child.pid);
  }
  const ready=path.join(tmp,'runtime.json'),stop=path.join(tmp,'stop');
  try{
    let up=false;
    for(let i=0;i<45;i++){
      await new Promise(r=>setTimeout(r,1000));
      if(children.some(c=>c.exitCode!=null))throw Error('Proceso detenido');
      if((await fetch(url+'/readyz').catch(()=>null))?.ok){up=true;break}
    }
    if(!up)throw Error('No disponible');
    fs.writeFileSync(ready,JSON.stringify({url,tenant:'inst_andina',accounts:ctx.accounts}),{flag:'wx'});
    console.log('READY',url);
    for(let i=0;i<14400&&!fs.existsSync(stop);i++){
      if(children.some(c=>c.exitCode!=null))throw Error('Proceso detenido');
      await new Promise(r=>setTimeout(r,500));
    }
  }finally{for(const c of children)c.kill();for(const f of [ready,stop])if(fs.existsSync(f))fs.unlinkSync(f)}
}
main().catch(e=>{console.error(e.code,e.message.replace(/postgres(?:ql)?:\/\/\S+/g,'[redacted]'),e.constraint,e.where);process.exitCode=1});
