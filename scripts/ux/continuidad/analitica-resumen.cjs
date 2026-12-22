'use strict';
// Construye un extracto a partir de una sesión explícita del runner oficial y la matriz local.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const { createHash }=require('node:crypto');
const root=path.resolve(__dirname,'../../..');
const target=path.join(root,'output/ux2/analitica');
const read=file=>fs.readFileSync(file,'utf8');
const json=file=>JSON.parse(read(file));
const local=name=>json(path.join(target,name+'.json'));
const session=process.argv[2];
assert.match(session||'',/^[a-zA-Z0-9-]+$/,'Indica un identificador de test-results/recovery/ux2-analitica.');
const from=path.join(root,'test-results/recovery/ux2-analitica',session);
const run=json(path.join(from,'run.json'));
assert.equal(run.runId,session);
const integrated=[];
for(const spec of run.specs){
  const folder=fs.readdirSync(from).find(f=>f.endsWith('-'+path.basename(spec,'.spec.js')));
  const report=path.join(from,folder,'cases.jsonl');
  const records=read(report).trim().split(/\r?\n/).map(x=>JSON.parse(x));
  const cases=records.filter(x=>x.type==='case_finished').map(x=>({id:x.caseId,title:x.titlePath.at(-1),status:x.status,retry:x.retry,durationMs:x.durationMs}));
  integrated.push({spec,report:path.relative(root,report).split(path.sep).join('/'),expected:records.find(x=>x.type==='run_started').expectedTests,cases});
}
const [header,...csv]=read(path.join(target,'casos.csv')).trim().split(/\r?\n/);
assert.equal(header,'id;agente;tipo;estado;objetivo;observado;evidencia');
assert.equal(csv.length,58);
let assertions=0;
const execution=local('ejecucion');
for(const [i,line] of csv.entries()){
  const id='D'+String(87+i).padStart(3,'0');
  const rec=local(id);
  assert.deepEqual(line.split(';').slice(0,4),[id,'D','UI simulada','OK']);
  assert.equal(line.split(';')[6],'analitica/'+id+'.json');
  assert.equal(rec.id,id);assert.equal(rec.estado,'OK');
  assert(rec.assertions.length>0&&rec.assertions.every(x=>x.ok&&x.id===id));
  assertions+=rec.assertions.length;
  assert(rec.actions.some(x=>x.action==='captura'&&x.control===id+'.jpg'));
  assert(fs.statSync(path.join(target,id+'.jpg')).size>0);
}
assert.equal(execution.assertions.length,assertions);
assert.deepEqual(execution.errors,[]);
assert.equal(execution.requests.filter(x=>x.unhandled).length,0);
for(const name of ['review','gauss']){
  const file='js/views/docente/'+name+'.js';
  assert.equal(createHash('sha256').update(fs.readFileSync(path.join(root,'mockup',file))).digest('hex'),execution.sources[file]);
}
const ids=['D126','D129','D130','D137','D141'];
const before=ids.map(id=>({id,before:local('antes/'+id).estado,after:local(id).estado}));
assert(before.every(x=>x.before==='Bloqueo'&&x.after==='OK'));
const summary={simulada:{browser:execution.browser,cases:csv.length,assertions,actions:execution.actions.length,requests:execution.requests.length,
  screenshots:execution.actions.filter(a=>a.action==='captura').length,before,limits:'Frontend del checkout sobre HTTP local con respuestas API controladas. No acredita persistencia ni intervenciones humanas.'},
  conectada:{session,fingerprint:run.inputFingerprint.value,integrated,limits:'Especificaciones oficiales sobre PostgreSQL efímero. La prueba de atribución por roles sustituye la consulta de trazas de matemáticas. No valida el acceso real a las trazas.'}};
const bytes=JSON.stringify(summary,null,2)+'\n';
fs.writeFileSync(path.join(target,'preservacion.json'),bytes,'utf8');
console.log(bytes);
assert(integrated.every(s=>s.cases.length===s.expected&&s.cases.every(c=>c.status==='passed')));
