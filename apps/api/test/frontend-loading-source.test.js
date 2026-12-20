import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

function harness(role='admin') {
 const state={session:{tenantId:'tenant',role},me:{docente:'teacher',admin:'admin'},ctx:{},subjects:[],sections:[],periods:[],enrollments:[],faculties:[],competencies:[],users:[],workshops:[],assignments:[]};
 const routes={},acts={},resources={},apiResources=new Map(),calls=[];let fail=false,refreshes=0,active;
 const response={subjects:[{id:'subject',name:'Materia'}],sections:[{id:'section',subjectId:'subject',teacherId:'teacher',group:'A',schedule:{}}],competencies:[],periods:[],enrollments:[],snapshot:null,evaluations:[],interventions:[],assignments:[]};
 const App={parse:()=>({role,key:role==='admin'?'academic':'review'}),q:{},ui:{f:{},tab:{}},S:()=>state,me:r=>({id:r==='admin'?'admin':'teacher'}),reg:(r,k,def)=>routes[r+'/'+k]=def,act:(k,fn)=>acts[k]=fn,
  mutate:(fn,silent)=>{fn(state);if(!silent)App.refresh()},refresh:()=>{if(++refreshes>30)throw new Error('Mount/refresh loop');active?.mount?.()},
  api:{get:async(path)=>{calls.push(path);if(fail)throw new Error('Controlled API failure');return structuredClone(response)},getResource:async(path,{force=false}={})=>{if(!force&&apiResources.has(path))return structuredClone(apiResources.get(path));calls.push(path);if(fail)throw new Error('Controlled API failure');const value=path.includes('/academic/dashboard-summary')?{summary:{faculties:0,periods:0,subjects:1,sections:1,enrollments:0}}:structuredClone(response);apiResources.set(path,value);return structuredClone(value)},invalidateResourceCache:()=>apiResources.clear()},
  store:{scopedKey:(namespace,scope)=>`${namespace}:${JSON.stringify(scope)}`,server:{get:key=>resources[key]||{status:'idle'},loading:key=>resources[key]={...resources[key],status:'loading'},set:(key,data)=>resources[key]={status:'success',data,updatedAt:Date.now()},error:(key,error)=>resources[key]={status:'error',error},invalidate:key=>delete resources[key]}}};
 const UI=new Proxy({toast:()=>{},tabOf:(id,fallback)=>App.ui.tab[id]||fallback,sel:()=>'<select id="ctx-sec"></select>'},{get:(target,key)=>target[key]||(()=> '')});
 const context=vm.createContext({App,UI,U:{esc:String,sum:values=>values.reduce((a,b)=>a+b,0)},document:{addEventListener(){}},console,structuredClone,Date,Set,Map,URLSearchParams});
 const load=path=>vm.runInContext(readFileSync(new URL('../../../mockup/js/'+path,import.meta.url),'utf8'),context,{filename:path});
 context.window=context;
 load('core/i18n.js');
 load('core/domain.js');
 return {App,state,routes,acts,calls,resources,load,fail:value=>fail=value,mount:path=>{active=routes[path];active.mount()},settle:()=>new Promise(resolve=>setImmediate(resolve))};
}

test('admin refresh/mount loads only the active academic tab once and retains authoritative empty lists',async()=>{
 const h=harness();h.state.enrollments=[{id:'stale'}];h.load('views/admin/academic.js');h.mount('admin/academic');await h.settle();
 for(let i=0;i<8;i++)h.App.refresh();await h.settle();
 for(const resource of ['subjects','sections','periods','enrollments','users'])assert.equal(h.calls.filter(path=>path==='/api/v1/academic/'+resource).length,1);
 assert.equal(h.calls.filter(path=>path==='/api/v1/academic/faculties').length,0);
 assert.equal(h.calls.filter(path=>path==='/api/v1/settings/assessment-policy').length,0,'las políticas no se precargan desde otra pestaña');
 assert.equal(h.state.enrollments.length,0);
});
test('admin academic data and policy are deferred until the corresponding tab is opened',async()=>{
 const h=harness();h.load('views/admin/academic.js');h.mount('admin/academic');await h.settle();
 assert.equal(h.calls.filter(path=>path==='/api/v1/academic/faculties').length,0);
 h.App.ui.tab.ac='fac';h.routes['admin/academic'].render();await h.settle();
 assert.equal(h.calls.filter(path=>path==='/api/v1/academic/faculties').length,1);
 assert.equal(h.calls.filter(path=>path==='/api/v1/academic/subjects').length,1,'el catálogo ya recuperado por otra pestaña se reutiliza');
 assert.equal(h.calls.filter(path=>path==='/api/v1/settings/assessment-policy').length,0);
 h.App.ui.tab.ac='policy';h.routes['admin/academic'].render();await h.settle();
 assert.equal(h.calls.filter(path=>path==='/api/v1/settings/assessment-policy').length,1);
});
test('admin failure stays observable without an automatic request loop; explicit retry reloads once',async()=>{
 const h=harness();h.fail(true);h.load('views/admin/academic.js');h.mount('admin/academic');await h.settle();
 const before=h.calls.length;for(let i=0;i<5;i++)h.App.refresh();await h.settle();assert.equal(h.calls.length,before);
 assert.equal(h.resources.academic_tenant_admin_sec.status,'error');h.fail(false);await h.acts.academicReload();await h.settle();
 assert.equal(h.resources.academic_tenant_admin_sec.status,'success');for(const resource of ['subjects','sections','periods','enrollments','users'])assert.equal(h.calls.slice(before).filter(path=>path==='/api/v1/academic/'+resource).length,1);
});
test('fresh teacher review bootstraps sections before fetching the section inbox and has the shared selector',async()=>{
 const h=harness('docente');h.load('views/docente/pedagogy.js');h.load('views/docente/review.js');h.mount('docente/review');await h.settle();
 assert.equal(h.state.ctx.sectionId,'section');assert.equal(typeof h.App.secSelector,'function');assert.match(h.App.secSelector(),/ctx-sec/);
 assert.equal(h.calls.filter(path=>path.startsWith('/api/v1/evaluator/reviews/section/section?limit=20')).length,1);
 assert.equal(h.calls.filter(path=>path==='/api/v1/tutor/interventions').length,1);
 const loaded=h.calls.length;for(let i=0;i<5;i++)h.App.refresh();await h.settle();assert.equal(h.calls.length,loaded);
});
test('teacher context failure is stable and refresh explicitly recovers a fresh review',async()=>{
 const h=harness('docente');h.fail(true);h.load('views/docente/pedagogy.js');h.load('views/docente/review.js');h.mount('docente/review');await h.settle();
 const before=h.calls.length;for(let i=0;i<5;i++)h.App.refresh();await h.settle();assert.equal(h.calls.length,before);
 h.fail(false);await h.acts.rvRefresh();await h.settle();assert.equal(h.state.ctx.sectionId,'section');assert.equal(h.calls.filter(path=>path.startsWith('/api/v1/evaluator/reviews/section/section?limit=20')).length,1);assert.equal(new Set(h.calls.slice(before)).size,h.calls.length-before);
});

function libraryHarness(){
 const h=harness('docente');
 h.state.sections=[{id:'sec-a',subjectId:'a',teacherId:'teacher'},{id:'sec-b',subjectId:'b',teacherId:'teacher'},{id:'sec-b2',subjectId:'b',teacherId:'teacher'}];
 h.state.ctx.sectionId='sec-a';h.load('views/docente/workshops.js');return h;
}
const libraryPayload=subjectId=>({workshops:[{id:'w-'+subjectId,subjectId}],drafts:[{id:'d-'+subjectId,subjectId}],deletedDrafts:[{id:'x-'+subjectId,subjectId}]});

test('library filters the active subject and reuses loaded data only within the same section',async()=>{
 const h=libraryHarness(),calls=[];
 h.App.api.get=async path=>{calls.push(path);const a=libraryPayload('a'),b=libraryPayload('b');return Object.fromEntries(Object.keys(a).map(key=>[key,[...a[key],...b[key]]]))};
 await h.App.loadWorkshopsData();
 assert.equal(new URL('http://test'+calls[0]).searchParams.get('subjectId'),'a');
 for(const key of ['workshops','drafts','deletedDrafts'])assert.deepEqual(Array.from(h.App.ui.f.workshopLibrary[key],row=>row.subjectId),['a']);
 await h.App.loadWorkshopsData();assert.equal(calls.length,1);
 h.state.ctx.sectionId='sec-b';await h.App.loadWorkshopsData();
 assert.equal(new URL('http://test'+calls[1]).searchParams.get('subjectId'),'b');
 for(const key of ['workshops','drafts','deletedDrafts'])assert.deepEqual(Array.from(h.App.ui.f.workshopLibrary[key],row=>row.subjectId),['b']);
 const previousOwner=h.App.ui.f.workshopLibraryOwner;
 assert.equal(h.App.ui.f.workshopLibrary.sectionId,'sec-b');
 h.state.ctx.sectionId='sec-b2';await h.App.loadWorkshopsData();
 assert.equal(calls.length,3,'otra sección de la misma materia carga su propia biblioteca');
 assert.equal(new URL('http://test'+calls[2]).searchParams.get('subjectId'),'b');
 assert.notEqual(h.App.ui.f.workshopLibraryOwner,previousOwner);
 assert.equal(h.App.ui.f.workshopLibrary.sectionId,'sec-b2');
 await h.App.loadWorkshopsData();
 assert.equal(calls.length,3,'la misma sección reutiliza su carga');
});

test('late responses from another section of the same subject cannot replace the active library',async()=>{
 const h=libraryHarness(),pending=[];
 h.App.api.get=()=>new Promise(resolve=>pending.push(resolve));
 h.state.ctx.sectionId='sec-b';
 const first=h.App.loadWorkshopsData();
 h.state.ctx.sectionId='sec-b2';
 const second=h.App.loadWorkshopsData();
 assert.equal(pending.length,2);
 const newer=libraryPayload('b');
 newer.drafts[0].id='current';
 pending[1](newer);
 await second;
 pending[0](libraryPayload('b'));
 await first;
 assert.equal(h.App.ui.f.workshopLibrary.sectionId,'sec-b2');
 assert.equal(h.App.ui.f.workshopLibrary.drafts[0].id,'current');
 assert.equal(h.App.ui.f.workshopLibraryLoading,false);
});

test('late library responses and errors cannot replace a newer subject or its loading state',async()=>{
 const h=libraryHarness(),pending=[];
 h.App.api.get=path=>new Promise((resolve,reject)=>pending.push({path,resolve,reject}));
 const first=h.App.loadWorkshopsData();h.state.ctx.sectionId='sec-b';const second=h.App.loadWorkshopsData();
 assert.equal(pending.length,2,'cambiar materia inicia su petición aunque la anterior siga en vuelo');
 pending[1].resolve(libraryPayload('b'));await second;
 pending[0].resolve(libraryPayload('a'));await first;
 assert.equal(h.App.ui.f.workshopLibrary.subjectId,'b');assert.equal(h.state.workshops.some(row=>row.subjectId==='a'),false);
 h.state.ctx.sectionId='sec-a';const third=h.App.loadWorkshopsData();h.state.ctx.sectionId='sec-b';const fourth=h.App.loadWorkshopsData();
 pending[2].reject(new Error('old subject failure'));await third;
 assert.equal(h.App.ui.f.workshopLibraryLoading,true);assert.equal(h.App.ui.f.workshopLibraryError,'');
 pending[3].resolve(libraryPayload('b'));await fourth;assert.equal(h.App.ui.f.workshopLibrary.subjectId,'b');
});

test('library with no teacher subject makes no global request; failure requires explicit retry and empty success stays empty',async()=>{
 const h=libraryHarness();let calls=0,fail=true;
 h.App.api.get=async()=>{calls++;if(fail)throw new Error('fixture failure');return {workshops:[],drafts:[],deletedDrafts:[]}};
 h.state.sections=[];await h.App.loadWorkshopsData();assert.equal(calls,0);
 h.state.sections=[{id:'sec-a',subjectId:'a',teacherId:'teacher'}];await h.App.loadWorkshopsData();assert.equal(calls,1);
 await h.App.loadWorkshopsData();assert.equal(calls,1);
 fail=false;await h.App.loadWorkshopsData(true);assert.equal(calls,2);
 assert.equal(h.App.ui.f.workshopLibraryLoaded,true);assert.equal(h.App.ui.f.workshopLibrary.workshops.length,0);
});

test('queued route-scoped GET is discarded after navigation before it reaches fetch',async()=>{
 const state={session:{tenantId:'tenant',userId:'user',role:'estudiante'}};
 const pendingFetches=[],App={S:()=>state},window={App,fetch:(url)=>new Promise(resolve=>pendingFetches.push(()=>resolve({ok:true,status:200,text:async()=>JSON.stringify({url})})))};
 const context=vm.createContext({App,window,location:{origin:'http://localhost'},navigator:{},crypto:{randomUUID:()=>`req-${Math.random()}`},AbortController,URL,Promise,Date,Math,setTimeout,clearTimeout,structuredClone,console});
 vm.runInContext(readFileSync(new URL('../../../mockup/js/core/api.js',import.meta.url),'utf8'),context,{filename:'core/api.js'});
 const active=Array.from({length:6},(_,index)=>App.api.get('/slow-'+index));
 await new Promise(resolve=>setImmediate(resolve));assert.equal(pendingFetches.length,6);
 const queued=App.api.get('/queued',{routeScoped:true});await new Promise(resolve=>setImmediate(resolve));
 assert.equal(pendingFetches.length,6,'la séptima lectura permanece en cola mientras el límite global está lleno');
 App.api.cancelRouteRequests();pendingFetches.splice(0).forEach(resolve=>resolve());
 await Promise.all(active);
 await assert.rejects(queued,error=>error.code==='ROUTE_CONTEXT_CHANGED');
 assert.equal(pendingFetches.length,0,'la solicitud de la vista anterior no llega al servidor');
});
