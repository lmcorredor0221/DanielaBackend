(()=>{
const {$,all,clone,events,checks,ajax,notices,wait,S,C,F,cfg,item,text,modal,form,fields,actions,curr,question,fixture,source,draft,mock,act,field,fill,fire,click,submit,check,test}=X
const at={pi:0,ii:0}, data=()=>UI.formData(form()), send=async()=>await submit({})
const preview=(revision=3)=>({previewId:'pv',draftRevision:revision,currentItem:{phaseIndex:0,itemIndex:0,itemId:'q1',revision:1,question:item().question,cycleIndex:0},totals:{hints:1,attempts:1},status:'ACTIVE',lastResponse:'Resto tres a ambos lados'})
async function enter(old=false){
 act('crStep',{k:'test'})
 mock(/\/preview$/,d=>({preview:preview(old?2:d?.expectedRevision||C().revision)}))
 await act(old?'crSbResume':'crSbStart')
}
test(246,'Iniciar prueba sobre la revisión guardada del borrador',async()=>{
 await enter()
 check(C().previewSession?.draftRevision===4&&C().sandbox?.origin==='SERVER_PREVIEW_SANDBOX'&&C().sandbox.log.at(-1).t===item().question,'Se guardó la revisión 4 y se abrió una pregunta en la prueba simulada',C().previewSession)
})
test(247,'Retomar una vista previa antigua y su respuesta',async()=>{
 await enter(true)
 check(C().previewSession?.draftOutdated&&C().previewSession.draftRevision===2&&C().previewSession.currentDraftRevision===3&&C().sandboxDraft==='Resto tres a ambos lados','La prueba conserva el texto y distingue revisión 2 de revisión 3',C().previewSession)
})
test(248,'Actualizar reglas de la prueba sin perder el texto anterior',async()=>{
 await enter(true)
 mock(/adopt-assessment-revision$/,{preview:preview()})
 await act('crSbAdopt')
 check(!C().previewSession.draftOutdated&&C().previewSession.draftRevision===3&&C().sandboxDraft==='Resto tres a ambos lados'&&C().sandbox.tH===1,'La prueba adoptó la revisión 3 y conservó el texto y contador de ayudas',C().previewSession)
})
test(249,'Ampliar texto, enviar una respuesta, pedir aclaración, ayuda y revisión',async()=>{
 await enter()
 mock(/\/turn$/,d=>({...preview(4),reply:'Revisa la igualdad.',currentItem:{...preview(4).currentItem,revision:d.expectedRevision+1}}))
 const input=$('#cr-sbin')
 input.value='Resto tres';fire(input,'input')
 input.value+=' y divido por dos.';fire(input,'input')
 await act('crSbSend');await wait()
 for(const action of ['crSbClarify','crSbHint','crSbReviewContinue'])await act(action)
 const turns=ajax.filter(r=>r.url.endsWith('/turn')).map(r=>r.data)
 check(turns.map(x=>x.intent).join()==='SUBMIT_ANSWER,CLARIFY_STATEMENT,REQUEST_HELP,REQUEST_REVIEW_AND_CONTINUE'&&turns[0].studentMessage.includes('divido')&&turns[3].expectedRevision===4,'Se distinguen los cuatro tipos de turno y se actualizan sus revisiones',turns)
})
test(250,'Consultar diagnóstico de turnos anteriores',async()=>{
 await enter()
 mock(/preview-diagnostics$/,{diagnostics:[{item_id:'q1',draft_revision:4,payload:{verification:{status:'REVIEW_REQUIRED',diagnosis:{feedback:'Contrasta los dos miembros.'}}}}]})
 await act('crSbDiagnostics')
 check(C().previewDiagnostics.length===1&&text().includes('Contrasta los dos miembros.')&&text().includes('REVIEW_REQUIRED'),'Diagnóstico visible con la incidencia y su estado',C().previewDiagnostics)
})
const receipt={workshopId:'taller',assignments:[{id:'asig',sectionId:'sec'}],publishedVersionNumber:2}
function pub(){
 C().pub={sectionId:'sec',type:'Formativo',weight:0,evalMode:'Híbrida',due:'2027-01-10',dueTime:'13:00',notify:false}
 act('crStep',{k:'publish'})
 const snapshot={status:'DRAFT',revision:3,contentHash:'huella03',pedagogicalReviewState:'MISSING'}
 const read=changes=>({draft:draft(Object.assign(snapshot,changes||{}))})
 mock(/drafts\/borrador$/,(d,u,m)=>m==='get'?read():read({...d,revision:d.expectedRevision+1}))
 mock(/\/review$/,()=>read({revision:4,status:'IN_REVIEW',contentHash:'huella04',pedagogicalReviewState:'CURRENT'}))
 mock(/\/prepare-publication$/,()=>read({revision:5,contentHash:'huella05'}))
 mock(/\/approve$/,()=>read({revision:6,status:'APPROVED',approval:{draftRevision:6,contentHash:'huella05'}}))
 mock(/\/publish$/,receipt)
 mock(/\/publication-readiness$/,{readiness:{state:'PUBLISHED',publishedResult:receipt}})
}
function change(name,value){
 const e=$('.d7-delivery [name="'+name+'"]')
 if(!e)throw Error('Falta campo de entrega '+name)
 e.value=value;fire(e)
}
const publish=m=>act('crPub',{m})
async function approve(){pub();await publish('reviewManual');await publish('prepare');await publish('approve')}
test(251,'Seleccionar destino y modos de evaluación',async()=>{
 pub()
 change('sec','secB')
 for(const mode of ['Manual','Híbrida','Automática']){change('evalMode',mode);check(C().pub.sectionId==='secB'&&C().pub.evalMode===mode,'Entrega en B con evaluación '+mode,C().pub)}
 await publish('draft');check(C().publication.targetSectionIds.join()==='secB'&&C().publication.evalMode==='Automática','La asignación elegida viaja en el guardado',C().publication)
})
test(252,'Configurar porcentaje y plazo de Bogotá y regresar a formativo',async()=>{
 pub();change('type','Calificable');change('weight',25);change('due','2027-01-11');change('dueTime','19:30')
 await publish('draft');const r=C().publication
 check(r.isGraded&&r.weight===25&&r.dueDate===Date.parse('2027-01-12T00:30:00Z'),'19:30 de Bogotá equivale a las 00:30 UTC del día siguiente y pondera 25 %',r)
 change('type','Formativo');await publish('draft')
 check(C().publication.weight===0&&!C().publication.isGraded,'Formativo elimina el peso',C().publication)
})
test(253,'Cancelar y después confirmar la revisión manual sin proveedor',async()=>{
 pub();X.accept=false;await publish('reviewManual')
 check(!ajax.some(r=>r.url.endsWith('/review')),'Cancelar no solicita revisión')
 X.accept=true;await publish('reviewManual')
 const req=ajax.find(r=>r.url.endsWith('/review'))
 check(req?.data.method==='TEACHER'&&req.data.teacherConfirmed&&C().pedagogicalReviewState==='CURRENT'&&!C().approval,'Revisión manual confirmada sin aprobar la versión',req?.data)
})
test(254,'Preparar únicamente la revisión vigente',async()=>{
 pub();await publish('prepare')
 check(!ajax.some(r=>r.url.endsWith('/prepare-publication'))&&!C().publicationPreparedFor,'No se prepara el borrador sin revisar')
 await publish('review');await publish('prepare')
 check(C().publicationPreparedFor?.contentHash==='huella05'&&C().publicationPreparedFor.revision===5,'La preparación enlaza revisión y huella',C().publicationPreparedFor)
})
test(255,'Aprobar la versión preparada sin publicarla',async()=>{
 await approve()
 const req=ajax.find(r=>r.url.endsWith('/approve'))
 check(req?.data.expectedRevision===5&&req.data.contentHash==='huella05'&&C().draftStatus==='APPROVED'&&!C().done&&!ajax.some(r=>r.url.endsWith('/publish')),'La aprobación cita la versión y la huella sin solicitar publicación',req?.data)
})
test(256,'Publicar por separado y confirmar taller y asignación',async()=>{
 await approve();await publish('publish')
 check(C().done?.aid==='asig'&&C().done.wid==='taller'&&C().done.version===2&&S().assignments.some(a=>a.sectionId==='sec'&&a.id==='asig'&&a.weight===0)&&ajax.filter(x=>x.url.endsWith('/publish')).length===1,'Una solicitud de publicación y una asignación formativa en la sección correcta',C().done)
})
test(257,'Recuperar publicación ante dos respuestas inciertas sin publicarla de nuevo',async()=>{
 await approve();let n=0
 mock(/\/publish$/,()=>{throw Error('Conexión interrumpida')})
 mock(/publication-readiness$/,()=>{if(!n++)throw Error('Respuesta todavía incierta');return {readiness:{state:'PUBLISHED',publishedResult:receipt}}})
 await publish('publish')
 check(!!C().receiptPending&&!C().done,'Quedó pendiente el recibo tras la interrupción')
 await act('crCheckPublication')
 check(C().done?.aid==='asig'&&!C().receiptPending&&n===2&&ajax.filter(r=>r.url.endsWith('/publish')).length===1,'Dos consultas de estado y una sola solicitud de publicación',C().done)
})
test(258,'Ir a la ponderación de la sección desde el cierre',async()=>{
 mock(/workshop-weights$/,{assignments:[{assignmentId:'asig',title:'Ecuaciones y equivalencia',weight:0,isGraded:false}]})
 await approve();await publish('publish');act('goWeights');await wait(80)
 check(location.hash==='#/docente/weights'&&S().ctx.sectionId==='sec'&&$('[data-assignment-id="asig"] [data-weight]')?.value==='0','Se abrió Pesos en la sección A',location.hash)
})
})()
