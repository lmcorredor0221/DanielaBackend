(()=>{
const {$,all,clone,events,checks,ajax,notices,wait,S,C,F,cfg,item,text,modal,form,fields,actions,curr,question,fixture,source,draft,mock,act,field,fill,fire,click,submit,check,test}=X
const at={pi:0,ii:0}, data=()=>UI.formData(form()), send=async()=>await submit({})
function operation(extra={}){
 const next=clone(cfg().phases[0])
 next.items[0].hints=['Aísla el término constante.','Recuerda usar el inverso.']
 next.items[1].question='Justifica tu método de despeje.'
 return {id:'op1',draftId:'borrador',baseRevision:C().revision,scope:'FULL',stage:'COMPLETED',status:'COMPLETED',model:'simulado',promptTokens:12,completionTokens:42,requestHash:'firma1',candidate:{title:'Despeje ilustrado',objective:'Resolver igualdades',phases:[next]},...extra}
}
X.operation=operation
function proposal(scope='FULL'){
 const op=C().pendingOperation=operation({scope});act('crReopenCandidate')
 mock(/op1\/apply$/,d=>{
 const patch=clone(cfg())
 if(d.selectedFields?.includes('objective'))patch.objective=op.candidate.objective
 if(d.selectedFields?.includes('phases'))patch.phases=[{...op.candidate.phases[0],items:op.candidate.phases[0].items.filter(it=>!d.selectedQuestionIds||d.selectedQuestionIds.includes(it.id))}]
 if(d.selectedHints)for(const h of d.selectedHints)patch.phases[0].items.find(it=>it.id===h.questionId).hints[h.index]=op.candidate.phases[0].items.find(it=>it.id===h.questionId).hints[h.index]
 return {draft:draft({revision:4,config:patch,title:d.selectedFields?.includes('title')?(d.teacherEdits?.title||op.candidate.title):C().title}),applicationReceipt:{operationId:'op1',appliedRevision:4}}
 })
}
const prep=()=>F().aiPreparation
const generate=async(action,params=at)=>{
 mock(/\/generate$/,d=>({operation:operation({baseRevision:d.expectedRevision,scope:d.scope,targetPhaseIndex:d.targetPhaseIndex,itemAction:d.itemAction,targetItemId:d.targetItemId})}))
 act(action,params)
 click('#ai-prep-tab-generate');click('crAiPrepGenerate')
 await wait(100)
 return ajax.find(r=>r.url.endsWith('/generate'))?.data
}
test(172,'Distinguir alcance completo y revisión dirigida a una sola pregunta',async()=>{
 act('crPlanSize');check(prep().values.scope==='FULL'&&!prep().values.target,'El plan comienza con alcance completo')
 act('crRegenerateItem',{pi:1,ii:0})
 const v=prep().values
 check(v.scope==='ITEM'&&v.target.targetItemId==='q3'&&v.target.targetPhaseIndex===1&&v.instruction.includes('Cierre'),'Selección dirigida a la identidad de la pregunta de Cierre',v)
})
test(173,'Filtrar opciones del programa, alternar apartados y recargar fuentes',async()=>{
 act('crOpenAiModal',{scope:'FULL'})
 const box=$('[data-filter-group]'),id=box.dataset.filterGroup,list=$('[data-filter-list="'+id+'"]')
 box.value='ausente';fire(box,'input')
 check(list.querySelector('[data-search-item]')?.hidden,'El filtro oculta las opciones sin coincidencia')
 box.value='';fire(box,'input');check(!list.querySelector('[data-search-item]').hidden,'Quitar la búsqueda recupera las opciones')
 click('#ai-prep-tab-design');check(prep().tab==='design','Se abre Diseño')
 click('#ai-prep-tab-sources');click('crAiPrepReloadSources');await wait()
 check(prep().tab==='sources'&&ajax.filter(r=>r.url.endsWith('/sources')).length>=2&&!!$('[name="source_fon"]'),'Se recargan las fuentes del curso y el borrador',ajax.map(x=>x.url))
})
test(174,'Componer orientación sin sustituir la idea hasta aceptarla',async()=>{
 const response='Ordena tres ejercicios de dificultad creciente.'
 mock(/compose-instruction$/,d=>({content:response,contentState:'COMPLETE',provider:'Simulado',composeTarget:{scope:d.scope,draftId:d.draftId,baseRevision:d.expectedRevision}}))
 act('crPlanSize')
 const t=$('#cr-ai-inst');t.value='Ecuaciones sencillas';fire(t,'input')
 click('crComposeInstruction');await wait(50)
 check($('#cr-ai-inst').value==='Ecuaciones sencillas'&&$('[data-testid="textarea-llm-original"]')?.value===response,'Se muestran por separado idea y respuesta propuesta')
 click(all('#cr-compose-response button').find(e=>e.innerText.startsWith('Usar')))
 check($('#cr-ai-inst').value===response&&prep().values.instruction===response,'El docente acepta explícitamente la orientación',prep().values.instruction)
})
test(175,'Solicitar solo la rúbrica al intentar regenerar una fase sin criterios',async()=>{
 cfg().rubricCriteria=[]
 const d=await generate('crRegeneratePhase')
 check(!d&&$('[data-testid="authoring-rubric-required"]'),'El editor detiene la generación incompleta')
 click('crPrerequisiteAI');check(prep().values.scope==='RUBRIC'&&!modal(),'Se abre el alcance de rúbrica')
})
test(176,'Generar una propuesta y comprobar su avance antes de aplicarla',async()=>{
 act('crPlanSize')
 mock(/\/generate$/,d=>({operation:{id:'op1',status:'PENDING',scope:d.scope,draftId:'borrador',stage:'DESIGN',progress:{},baseRevision:d.expectedRevision}}))
 mock(/operations\/op1$/,()=>({operation:operation()}))
 click('crAiPrepGenerate');await wait(100)
 check(C().pendingGenerationOperationId==='op1'&&prep().generating,'La consulta identifica la operación en curso',prep().progress)
 await wait(1900)
 check(ajax.some(r=>r.url.endsWith('/generate')&&r.data.expectedRevision===4&&r.data.idempotencyKey)&&C().pendingOperation?.id==='op1'&&!!$('[data-testid="ai-candidate-modal"]')&&C().title!=='Despeje ilustrado','Resultado disponible para revisión, sin aplicar automáticamente')
})
test(177,'Regenerar una pregunta sin cambiar otras ni su identificador',async()=>{
 const d=await generate('crRegenerateItem',{pi:0,ii:1})
 check(d?.itemAction==='REPLACE'&&d?.targetItemId==='q2'&&d.targetPhaseIndex===0&&d.scope==='ITEM'&&item(1).id==='q2'&&item(1).question!=='Justifica tu método de despeje.','Solo se solicita reemplazar q2 y se preserva el texto hasta aceptar',d)
})
test(178,'Dirigir la regeneración exclusivamente a la segunda fase',async()=>{
 const d=await generate('crRegeneratePhase',{pi:1})
 check(d?.scope==='PHASES'&&d.targetPhaseIndex===1&&!d.targetItemId&&d.instruction.includes('Cierre'),'La solicitud identifica la segunda fase por nombre e índice',d)
})
test(179,'Incorporar sólo una de dos preguntas sugeridas',async()=>{
 proposal()
 const options=all('[data-candidate-question]')
 check(options.length===2&&options.every(x=>!x.checked),'Las dos sugerencias requieren elección')
 click('[data-candidate-question="q2"]');await act('crApplyCandidate')
 const d=ajax.find(x=>x.url.endsWith('/apply'))?.data
 check(d?.selectedQuestionIds?.join()==='q2'&&d.selectedFields.includes('phases')&&item().id==='q2','El envío y el borrador devuelto incluyen solo q2 de la propuesta',d)
})
test(180,'Escoger sólo la segunda pista sugerida',async()=>{
 proposal('HINTS')
 const hints=all('[data-hint-item="q1"]')
 check(hints.length===2&&hints.every(x=>x.checked),'Aparecen dos cambios de pistas')
 click(hints[0]);await act('crApplyCandidate')
 const choices=ajax.find(x=>x.url.endsWith('/apply'))?.data.selectedHints
 check(choices?.length===1&&choices[0].questionId==='q1'&&choices[0].index===1&&item().hints[1]==='Recuerda usar el inverso.'&&item().hints[0].startsWith('Resta'),'Solo se adopta la segunda, se conserva la primera',choices)
})
test(181,'Aplicar candidato y comprobar el recibo de la revisión guardada',async()=>{
 proposal();click('[data-candidate-field="title"]')
 await act('crApplyCandidate')
 check(C().revision===4&&C().title==='Despeje ilustrado'&&!C().pendingOperation&&F().crApplyReceipt?.appliedRevision===4,'El título cambió tras el recibo y quedó limpia la propuesta pendiente',F().crApplyReceipt)
 await act('crSaveDraft')
 const message=$('[data-testid="candidate-application-receipt"]')?.textContent
 check(C().revision===5&&message?.includes('revisión 4')&&message.includes('revisión 5'),'El recibo separa la revisión 4 de aplicación y la revisión vigente 5 tras guardar de nuevo',message)
})
test(182,'Aplazar y recuperar la misma propuesta',async()=>{
 proposal()
 const edited='Álgebra | Despejar y comprobar',updated='Comprueba la solución de x + 1 = 5.'
 const edit=(query,v)=>{const node=$(query);node.value=v;fire(node,'input')}
 click('[data-candidate-field="title"]')
 edit('[data-edit-field="title"]',edited)
 edit('[data-edit-field="objective"]','Este campo no se aplicará.')
 click('[data-candidate-question="q2"]');edit('[data-edit-question="q2"]',updated)
 click('crDeferCandidate')
 check(!modal()&&C().pendingOperation.id==='op1','Cerrar para después conserva el candidato')
 const original=C().pendingOperation
 C().pendingOperation=operation({id:'op2'});act('crReopenCandidate')
 check($('[data-edit-field="title"]').value==='Despeje ilustrado'&&!$('[data-candidate-field="title"]').checked,'Otra operación no hereda texto ni selecciones')
 UI.close(true);C().pendingOperation=original
 act('crReopenCandidate');check($('[data-testid="ai-candidate-modal"]')&&C().pendingOperation.id==='op1'&&C().revision===3,'Se reabre sin guardar cambios')
 await X.snap('reabierta','[data-edit-field="title"]')
 const title=$('[data-edit-field="title"]')
 check(title.value===edited&&title.defaultValue==='Despeje ilustrado'&&$('[data-candidate-field="title"]').checked&&$('[data-edit-question="q2"]').value===updated&&$('[data-candidate-question="q2"]').checked,'Conserva los cambios en título y pregunta, sus selecciones y el texto del modelo',title.value)
 click($('[data-edit-field="objective"]').closest('div').querySelector('[data-act="crRestoreSuggestion"]'))
 check($('[data-edit-field="objective"]').value==='Resolver igualdades','Restaurar recupera la sugerencia original')
 await act('crApplyCandidate')
 const payload=ajax.find(r=>r.url.endsWith('/apply'))?.data
 check(payload?.teacherEdits?.title===edited&&payload.teacherEdits.questions?.[0]?.text===updated&&!payload.teacherEdits.objective&&C().title===edited&&C().revision===4,'Se envían solo las ediciones seleccionadas y vuelve el título aceptado',payload)
})
test(183,'Descartar una propuesta de forma explícita con comprobante',async()=>{
 proposal()
 mock(/\/disposition$/,d=>({disposition:{...d,operationId:'op1',decidedAt:Date.now()}}))
 click('crRejectCandidate');check(modal().includes('Descartar')&&C().pendingOperation?.id==='op1','El descarte requiere confirmación')
 await send();const r=ajax.find(x=>x.url.endsWith('/disposition'))
 check(r?.data.decision==='DISCARDED'&&r.data.requestHash==='firma1'&&!C().pendingOperation&&F().crDispositionReceipt?.operationId==='op1'&&C().revision===3,'Comprobante guardado sin cambiar la revisión del borrador',F().crDispositionReceipt)
})
test(184,'Consultar una generación pendiente tras interrupción',async()=>{
 C().pendingGenerationOperationId=F().crPollLost='op1'
 mock(/operations\/op1$/,{operation:operation()})
 await act('crCheckGeneration')
 check(C().pendingOperation?.id==='op1'&&!C().pendingGenerationOperationId&&!F().crPollLost&&!ajax.some(r=>r.method==='post'),'Se recuperó el candidato mediante consulta sin regeneración')
})
test(185,'Consultar dos páginas e inspeccionar una propuesta descartada',async()=>{
 const row={stage:'DESIGN',status:'COMPLETED',sourceRevision:3,updatedAt:Date.now()}
 mock(/generation\/history/,(d,u)=>u.includes('cursor=sig')?{items:[{...row,id:'op1'}]}:{items:[{...row,id:'op2'}],hasMore:true,nextCursor:'sig'})
 mock(/operations\/op1$/,{operation:operation({progress:{candidateDisposition:{decision:'DISCARDED',decidedAt:Date.now()}}})})
 await act('crLoadGenerationHistory');click('crMoreGenerationHistory');await wait()
 check(all('[data-testid="authoring-history-status"]').length===2,'Se acumularon dos páginas del historial')
 click('[data-operation-id="op1"]');await wait()
 check(!!$('[data-testid="discarded-candidate-history"]')&&!C().pendingOperation,'La propuesta descartada es de solo lectura')
 UI.close(true)
 const original=C().pendingOperation=operation({id:'opA',requestHash:'firmaA'})
 const historical=operation({id:'opB',requestHash:'firmaB'})
 historical.candidate.title='Propuesta histórica B'
 mock(/operations\/opA$/,{operation:original});mock(/operations\/opB$/,{operation:historical})
 mock(/generation\/history/,{items:[{...row,id:'opA'},{...row,id:'opB'}]})
 const open=async id=>{
 if(modal())UI.close(true)
 await act('crLoadGenerationHistory');click('[data-operation-id="'+id+'"]');await wait()
 }
 const title=()=>$('[data-edit-field="title"]'),change=()=>$('[data-candidate-field="title"]')
 await open('opB');click(change());title().value='Edición reservada a B';fire(title(),'input')
 await X.snap('historica','[data-edit-field="title"]')
 click('crDeferCandidate');act('crReopenCandidate')
 check(C().pendingOperation?.id==='opB'&&title().value==='Edición reservada a B'&&title().defaultValue==='Propuesta histórica B','Al aplazar desde historial, la reapertura pertenece a B y mantiene el texto de B',{operation:C().pendingOperation?.id,value:title().value,original:title().defaultValue})
 await open('opA')
 check(!change().checked&&title().value===original.candidate.title,'A no recibe el texto ni la selección de B')
 await open('opB')
 check(change().checked&&title().value==='Edición reservada a B','Otra consulta de B en la misma revisión conserva la edición')
 const unchanged=C().revision
 C().revision=unchanged+1;click('crDeferCandidate')
 check(!!$('[data-testid="ai-candidate-modal"]')&&!ajax.some(r=>r.method==='post'),'Una revisión obsoleta no sustituye las notas aplazadas')
 C().revision=unchanged
 const section=C().sectionId;C().sectionId='secB'
 await act('crApplyCandidate');act('crRejectCandidate')
 check(!!$('[data-testid="ai-candidate-modal"]')&&!App.ui.modal?.confirmation&&!ajax.some(r=>r.method==='post'),'Cambiar de grupo bloquea la aplicación y el descarte')
 C().sectionId=section
 C().pendingOperation=clone(original)
 await act('crApplyCandidate')
 check(!ajax.some(r=>r.url.endsWith('/apply')),'Si cambia la operación mientras se revisa, no se envía la edición a la otra propuesta')
 await open('opB')
 mock(/opB\/apply$/,d=>({draft:draft({revision:4,title:d.teacherEdits.title}),applicationReceipt:{operationId:'opB',appliedRevision:4}}))
 await act('crApplyCandidate')
 const applications=ajax.filter(r=>r.url.endsWith('/apply'))
 check(applications.length===1&&applications[0].url.endsWith('/opB/apply')&&applications[0].data.teacherEdits.title==='Edición reservada a B'&&C().title==='Edición reservada a B'&&C().revision===4,'Se aplica una sola vez la propuesta de historial B al borrador correcto',applications.map(r=>r.url))
})
})()
