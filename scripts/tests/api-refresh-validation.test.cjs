const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const code = fs.readFileSync(path.resolve(__dirname, '../../mockup/js/core/api.js'), 'utf8');
function clientFor(statuses) {
 const state={session:{auth:true},creator:{draftId:'saved-draft',text:'respuesta pendiente'}};
 const calls=[],redirects=[];
 const ctx={console,setTimeout,clearTimeout,Error,AbortController,App:{mutate:fn=>fn(state),go:path=>redirects.push(path)},
  fetch:async url=>{calls.push(url);const status=statuses.shift();return {ok:status<400,status,text:async()=>JSON.stringify({code:status===422?'ACADEMIC_CONTEXT_MISSING':'UNAUTHORIZED',detail:status===422?'Falta nivel académico':'Sesión expirada'})};}};
 ctx.window=ctx;vm.createContext(ctx);vm.runInContext(code,ctx);
 return {api:ctx.App.api,state,calls,redirects};
}
test('refresco exitoso seguido de 422 conserva la sesión, el borrador y el error de validación',async()=>{
 const c=clientFor([401,200,422]);
 await assert.rejects(c.api.get('/api/v1/tutor/subjects/s/tutors'),error=>error.status===422&&error.code==='ACADEMIC_CONTEXT_MISSING');
 assert.equal(c.state.session.auth,true);assert.equal(c.state.creator.text,'respuesta pendiente');assert.deepEqual(c.redirects,[]);
 assert.equal(c.calls.length,3);
});
test('refresco rechazado lleva a login y conserva el contenido local del editor',async()=>{
 const c=clientFor([401,401]);await assert.rejects(c.api.get('/api/v1/tutor/subjects/s/tutors'),error=>error.status===401);
 assert.equal(c.state.session.auth,false);assert.equal(c.state.creator.text,'respuesta pendiente');assert.deepEqual(c.redirects,['login']);
});
test('un reintento todavía no autorizado requiere volver a ingresar',async()=>{
 const c=clientFor([401,200,401]);await assert.rejects(c.api.get('/api/v1/tutor/subjects/s/tutors'),error=>error.status===401);
 assert.equal(c.state.session.auth,false);assert.deepEqual(c.redirects,['login']);assert.equal(c.calls.length,3);
});
