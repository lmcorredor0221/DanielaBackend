'use strict';
// Azure cannot execute ALTER ROLE NOSUPERUSER/NOBYPASSRLS/NOREPLICATION.
// Keep historical SQL/checksums immutable. Omit only already-false attributes,
// prove that pre/post condition inside the same migration transaction, and
// preserve both original and executed hashes in the installation receipt.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const sum=s=>crypto.createHash('sha256').update(s.trim(),'utf8').digest('hex');
const exceptions=new Set(['0101_mt_pilot_attempts.sql','0103_mt_pilot_discovery.sql','0106_mt_pilot_delivery.sql']);
function adapt(file,sql){
 if(!exceptions.has(file))return {sql,roles:[]};
 const roles=[];
 const output=sql.replace(/ALTER ROLE (auth_access_capability|auth_mail_executor|auth_mail_executor_login)\s+([^;]+);/g,(whole,role,attrs)=>{
  const omitted=attrs.match(/\b(?:NOSUPERUSER|NOBYPASSRLS|NOREPLICATION|NOCREATEDB)\b/g)||[];
  if(omitted.length){roles.push(role);return `ALTER ROLE ${role} ${attrs.replace(/\b(?:NOSUPERUSER|NOBYPASSRLS|NOREPLICATION|NOCREATEDB)\b/g,'')};`;}
  return whole;
 });
 if(!roles.length)throw Error('Expected managed-role compatibility statement missing: '+file);
 return {sql:output,roles:[...new Set(roles)]};
}
async function verifyRestricted(client,roles){
 for(const role of roles){
  const r=(await client.query('SELECT rolsuper,rolbypassrls,rolreplication,rolcreatedb FROM pg_roles WHERE rolname=$1',[role])).rows[0];
  if(!r||r.rolsuper||r.rolbypassrls||r.rolreplication||r.rolcreatedb)throw Error('Capability must already have no superuser, RLS bypass or replication: '+role);
 }
}
async function migrate(client,migrationsDir){
 const receipt=[];
 await client.query('SELECT pg_advisory_lock($1)',[849203847]);
 try{
  const ledger=new Map((await client.query('SELECT version,checksum FROM schema_migrations')).rows.map(r=>[r.version,r.checksum]));
  for(const file of fs.readdirSync(migrationsDir).filter(f=>f.endsWith('.sql')).sort()){
   const version=file.slice(0,-4),original=fs.readFileSync(path.join(migrationsDir,file),'utf8'),checksum=sum(original);
   if(ledger.has(version)){if(ledger.get(version)!==checksum)throw Error('Immutable migration checksum mismatch: '+file);continue;}
   const adapted=adapt(file,original);
   await client.query('BEGIN');
   try{
    await verifyRestricted(client,adapted.roles);
    await client.query(adapted.sql);
    await verifyRestricted(client,adapted.roles);
    await client.query('INSERT INTO schema_migrations(version,checksum) VALUES($1,$2)',[version,checksum]);
    await client.query('COMMIT');
    receipt.push({version,sourceSha256:checksum,executedSha256:sum(adapted.sql),restrictedRolesVerified:adapted.roles});
    console.log('[managed migrations] Applied '+version);
   }catch(e){await client.query('ROLLBACK');throw e;}
  }
  return receipt;
 }finally{await client.query('SELECT pg_advisory_unlock($1)',[849203847]);}
}
module.exports={adapt,migrate,verifyRestricted};
