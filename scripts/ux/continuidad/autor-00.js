(()=>{
const cases={},$=q=>document.querySelector(q),all=q=>[...document.querySelectorAll(q)], clone=x=>structuredClone(x)
const events=[],checks=[],ajax=[],api=[],notices=[],wait=(ms=20)=>new Promise(r=>setTimeout(r,ms))
const S=()=>App.S(), C=()=>S().creator, F=()=>App.ui.f, cfg=()=>C().cfg, item=(i=0,p=0)=>cfg().phases[p].items[i]
const original=clone(S()), freshFlags=clone(F()), toast=UI.toast.bind(UI)
UI.toast=(m,...args)=>{notices.push(String(m));return toast(m,...args)}
const json=x=>JSON.stringify(x), text=()=>document.body.innerText, modal=()=>App.ui.modal?.title||'', form=()=>$('#overlay form')
const fields=()=>form()?[...form().elements].map(x=>x.name&&[x.name,x.type==='select-one'?[...x.options].map(o=>o.value):x.value]).filter(Boolean):[]
const actions=()=>[...new Set(all('[data-act]').map(n=>n.dataset.act))]
const curr={competencyIds:['comp'],conceptIds:['sum'],learningObjectiveIds:['goal'],criterionIds:['a','b'],curriculumCriterionIds:['cur']}
const concept=(id,name)=>({id,name,subjectId:'mat',text:name,description:name,status:'ACTIVE'})
const question=(id='q1',eq='2x + 3 = 11')=>({id,question:'Resuelve '+eq+' y comprueba la igualdad.',expectedSolution:'x = 4',hints:['Resta la misma cantidad en ambos miembros.'],curriculum:clone(curr),maxPoints:10,explanation:'Al sustituir, el lado izquierdo vale once.'})
const fixture=()=>({workspaceId:'algebra',draftId:'borrador',draftStatus:'DRAFT',revision:3,step:'proposal',sectionId:'sec',qi:0,title:'Ecuaciones y equivalencia',log:[],publication:{},cfg:{
 creationMode:'MANUAL',schemaVersion:2,lang:'es',language:'es',evalMode:'Híbrida',minConfidence:75,compIds:['comp'],competencyIds:['comp'],knowledgeMode:'AI_ONLY',hintGenerationMode:'TEACHER',maxHints:3,
 rubricCriteria:[{id:'a',name:'Despeje',weight:50,descriptor:'Despeja la variable paso a paso.'},{id:'b',name:'Comprobación',weight:50,descriptor:'Verifica los dos miembros.'}],
 phases:[{name:'Práctica',items:[question(),question('q2','x + 1 = 5')]},{name:'Cierre',items:[question('q3','3x = 12')]}]}})
const source={id:'fon',subjectId:'mat',title:'Guía de ecuaciones',name:'Guía de ecuaciones',reference:'Sección 2',status:'READY',chunkCount:4}
const draft=(extra={})=>({id:'borrador',title:C().title,subjectId:'mat',sectionId:'sec',config:clone(cfg()),revision:C().revision||3,status:'DRAFT',publication:clone(C().publication||{}),...extra})
const mock=(pattern,handler)=>api.unshift({pattern,handler})
const request=async(method,url,data)=>{
 const log={method,url,data:data instanceof FormData?{file:data.get('file')?.name,size:data.get('file')?.size}:clone(data)};ajax.push(log)
 const rule=api.find(x=>x.pattern.test(url))
 try{
 const result=rule?await (typeof rule.handler==='function'?rule.handler(data,url,method):rule.handler)
 :url.endsWith('/sources')?{sources:[source]}:url.includes('/drafts?')?{items:[draft()],drafts:[draft()]}:url.endsWith('/questions')?{questions:[]}:null
 if(!result)throw Error('Falta respuesta simulada para '+url)
 log.result=clone(result);return clone(result)
 }catch(e){log.error=e.message;throw e}
}
for(const m of ['post','put','get','patch','delete','upload'])App.api[m]=(url,data)=>request(m,url,data)
App.loadInstitutionBranding=App.loadTeacherTutorContext=async()=>true
App.authoringCurriculumCatalog=()=>({competencies:S().competencies,concepts:S().concepts,objectives:S().learningObjectives,criteria:S().curriculumCriteria})
App.loadTeacherCurriculumContext=async()=>App.authoringCurriculumCatalog()
window.confirm=confirmacion=>{events.push({confirmacion,aceptar:X.accept});return X.accept}
const reset=async(extra={},clear=true)=>{
 X.accept=true
 if(App.ui.modal) UI.close(true)
 App.creatorContext.invalidate();sessionStorage.clear()
 Object.assign(S(),clone(original),{session:{auth:true,tenantId:'ux',role:'docente',userId:'doc'},me:{docente:'doc'},ctx:{sectionId:'sec'},users:[{id:'doc',role:'docente',name:'Docente de prueba'}],subjects:[concept('mat','Álgebra')],periods:[{id:'p',name:'2026',lifecycleStatus:'ACTIVE'}],sections:['sec','secB'].map((id,i)=>({id,teacherId:'doc',subjectId:'mat',periodId:'p',groupName:i?'B':'A',group:i?'B':'A',days:'Lunes',start:'07:00'})),competencies:[concept('comp','Razonamiento')],concepts:[concept('sum','Adición')],learningObjectives:[concept('goal','Despejar')],curriculumCriteria:[concept('cur','Verificar')],creator:{...fixture(),...extra}})
 App.QS.splice(0,App.QS.length,{key:'objective',k:'objective',purpose:'Aprendizaje esperado',expectedFormat:'Acción observable',basicHelp:'Usa un verbo.',id:'objective',q:'¿Qué objetivo quieres alcanzar?',label:'Objetivo',example:'Resolver ecuaciones',explanation:'El aprendizaje esperado.'},{key:'topic',k:'topic',id:'topic',q:'¿Qué tema?',label:'Tema'})
 history.replaceState({},'','#/docente/create')
 Object.assign(App.ui,{authLanding:false,lastKey:'docente/create/',tab:{},f:{...clone(freshFlags),crStarted:true,authoringDraftsLoaded:true,authoringQuestionsLoaded:true},modal:null,typing:null})
 api.length=0
 if(clear)events.length=checks.length=ajax.length=notices.length=0
 $('#toasts')?.replaceChildren()
 mock(/\/authoring\/drafts(?:\/borrador)?$/, (d,u,m)=>({draft:draft(m==='get'?{}:{...d,revision:(d.expectedRevision||0)+1})}))
 mock(/visual-preview$/,d=>d.graph?{scene:{version:1,panels:d.graph.panels.map(({id,x,y})=>({id,x,y,points:[[-1,1],[0,0],[1,1]]}))},issues:[]}:{suggestion:null})
 App.refresh()
 await wait()
 if(text().includes('Error de render')) throw Error(text().slice(-900))
}
function act(name,data={},value='',checked=false){
 const el=document.createElement('input');Object.assign(el.dataset,data);el.value=value;el.checked=checked
 events.push({controlador:name,data,value,checked})
 if(!App.acts[name])throw Error('Sin controlador '+name)
 return App.acts[name](el,{preventDefault(){},stopPropagation(){}})
}
function field(name,v,root=form()){
 const n=root?.elements?.namedItem(name)||root?.querySelector('[name="'+name+'"]')
 if(!n) throw Error('No se encontró '+name+' en '+modal())
 if(typeof v==='boolean') n.checked=v;else n.value=String(v)
 if(n.tagName==='SELECT'&&n.value!==String(v))throw Error('Opción inválida '+name+' '+v)
 return n
}
function fill(obj,root=form()){events.push({campos:obj});for(const [k,v] of Object.entries(obj))field(k,v,root)}
function fire(el,kind='change'){if(!el)throw Error('Control ausente');events.push({evento:kind,control:el.name||el.dataset.in||el.dataset.chg,valor:el.value});el.dispatchEvent(new Event(kind,{bubbles:true}));return el}
function click(q) {
 const e=typeof q==='string'?($(q.startsWith('cr')?'[data-act="'+q+'"]':q)):q
 if(!e||e.disabled)throw Error('Control ausente o deshabilitado '+q)
 for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true
 events.push({clic:e.dataset.act||q,etiqueta:e.innerText?.slice(0,75)});e.scrollIntoView({block:'center'});e.click()
}
async function submit(data={},ms=30){
 if(!form())throw Error('Sin formulario de diálogo')
 fill(data);events.push({envio:modal()})
 form().requestSubmit();await wait(ms)
}
function check(fact,desc,value=null){
 checks.push({resultado:Boolean(fact),criterio:desc,valor:clone(value)})
 if(!fact)throw Error(desc+' · '+json(value)?.slice(0,160))
}
function test(id,goal,fn,tipo='Componente'){if(cases[id])throw Error(id);cases[id]={goal,fn,tipo}}
async function run(id){
 const {goal,fn,tipo}=cases[id];let observed,estado='OK',error
 try{
 await reset()
 await fn()
 if(!checks.length||!events.length)throw Error('Falta control específico')
 const known={152:['Revisión desactualizada'],155:['Lectura temporalmente detenida'],257:['Conexión interrumpida','Respuesta todavía incierta']}
 const unexpected=ajax.find(r=>r.error&&!known[id]?.includes(r.error))
 if(unexpected)throw Error('Error inesperado en '+unexpected.url+' '+unexpected.error)
 observed=checks.map(c=>c.criterio).join('. ')
 }catch(e){estado='Bloqueo';error=e.stack;observed=[e.message,...notices].join(' · ')}
 return {id:'D'+id,tipo,estado,objetivo:goal,observado:observed,error,aserciones:checks,eventos:events,peticiones:ajax,avisos:notices,dialogo:modal(),ruta:location.hash,texto:text().slice(-3500)}
}
window.X={cases,run,reset,$,all,clone,events,checks,ajax,notices,wait,S,C,F,cfg,item,text,modal,form,fields,actions,curr,question,fixture,source,draft,mock,act,field,fill,fire,click,submit,check,test}
X.snap=async(label,selector)=>{
 const target=$(selector)
 if(!target)throw Error('Falta el control a capturar '+selector)
 for(let p=target.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true
 target.scrollIntoView({block:'center'})
 await wait(80)
 if(!X.running)return
 events.push({captura:label,selector})
 await new Promise(next=>{X.running.next=next;X.running.frame=label})
}
})()
