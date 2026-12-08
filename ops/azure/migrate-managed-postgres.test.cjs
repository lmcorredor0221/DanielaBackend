const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {adapt,verifyRestricted}=require('./migrate-managed-postgres.cjs');
test('only the three known capability restrictions are adapted; original files remain immutable',()=>{
 for(const name of ['0101_mt_pilot_attempts.sql','0103_mt_pilot_discovery.sql','0106_mt_pilot_delivery.sql']){
  const file=path.resolve(__dirname,'../../db/migrations',name),original=fs.readFileSync(file,'utf8'),r=adapt(name,original);
  assert.ok(r.roles.length);assert.notEqual(r.sql,original);assert.equal(fs.readFileSync(file,'utf8'),original);
  assert.equal(adapt('another.sql',original).sql,original);
  for(const statement of r.sql.match(/ALTER ROLE[^;]+;/g)||[])assert.doesNotMatch(statement,/NOSUPERUSER|NOBYPASSRLS|NOREPLICATION|NOCREATEDB/);
 }
});
test('existing privileged capability and missing role fail closed',async()=>{
 for(const row of [undefined,{rolsuper:true},{rolbypassrls:true},{rolreplication:true},{rolcreatedb:true}]){
  await assert.rejects(verifyRestricted({query:async()=>({rows:row?[row]:[]})},['capability']));
 }
 await verifyRestricted({query:async()=>({rows:[{rolsuper:false,rolbypassrls:false,rolreplication:false}]})},['capability']);
});
