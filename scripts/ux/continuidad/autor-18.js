(()=>{
const {$,all,clone,events,checks,ajax,notices,wait,S,C,F,cfg,item,text,modal,form,fields,actions,curr,question,fixture,source,draft,mock,act,field,fill,fire,click,submit,check,test}=X
const at={pi:0,ii:0}, data=()=>UI.formData(form()), send=async()=>await submit({})
const failure=(extra={})=>({operation:X.operation({stage:'QUESTION_ITEM',status:'FAILED',candidate:null,progress:{recoverable:true,resumeAvailable:true,issues:['Informe sin justificación'],...extra}})})
async function pause(extra={}){
 C().pendingGenerationOperationId=F().crPollLost='op1'
 mock(/operations\/op1$/,failure(extra))
 await act('crCheckGeneration');await wait()
 check(C().generationDiagnostic?.operationId==='op1'&&C().generationDiagnostic.status==='FAILED','Se recupera el diagnóstico pendiente de la operación op1')
}
const report=(extra={})=>({reviewValidity:'INVALID_REPORT',actionAvailability:{recordManualReview:true,edit:true,regenerateManualQuestion:true,incorporateRecoveredQuestion:true},manualReviewArtifact:{kind:'QUESTION',artifactHash:'huella1',artifact:{phaseIndex:0,itemIndex:1,...question('q2','x − 3 = 1')}},...extra})
const replays=()=>ajax.filter(r=>r.url.endsWith('/resume')).map(r=>r.data)

test(186,'Cancelar una generación fallida sin quitar preguntas ni borrar el borrador',async()=>{
 const initial=clone(cfg())
 await pause();mock(/op1\/cancel$/,{status:'CANCELLED'})
 act('crStopFailedGeneration',{operationId:'op1'})
 check(!!form()&&!ajax.some(r=>r.url.endsWith('/cancel')),'Se solicita confirmación antes de cancelar')
 await send();const d=C().generationDiagnostic
 check(d.status==='CANCELLED'&&!d.resumeAvailable&&d.errorCode==='AUTHORING_CANCELLED'&&JSON.stringify(initial)===JSON.stringify(cfg()),'La cancelación desactiva la continuación y conserva el contenido',d.status)
})
test(187,'Reanudar la operación fallida sobre su revisión de origen',async()=>{
 await pause();mock(/op1\/resume$/,{operation:X.operation()})
 click('crResumeGeneration');await wait()
 check(replays().length===1&&replays()[0].expectedRevision===3&&C().pendingOperation?.id==='op1'&&!C().generationDiagnostic&&$('[data-testid="ai-candidate-modal"]'),'Una reanudación para revisión 3 muestra el candidato recuperado sin aplicarlo',replays())
})
test(188,'Editar el diseño recuperado y reanudar desde su versión guardada',async()=>{
 const designEditing={issues:[],canContinue:true,artifactHash:'dis1',value:{rubricCriteria:[{id:'a',name:'Despeje',desc:'Pasos',weight:100}],design:{phasePlan:[{activities:[{activityId:'act1',purpose:'Despejar',product:'Solución',support:'Balanza'}]}]}}}
 await pause({designEditing})
 mock(/op1\/resume$/,d=>d.recovery.action==='SAVE_DESIGN'?failure({designEditing:{...designEditing,saved:true,artifactHash:'dis2'}}):{operation:X.operation()})
 click('crEditSavedDesign');await submit({designPurpose0:'Resolver por equivalencia'})
 check(!replays().length&&modal().includes('diseño'),'Exige motivo antes de guardar')
 await submit({designReason:'Concretar el propósito'})
 const r=replays()[0]?.recovery
 check(r?.action==='SAVE_DESIGN'&&r.artifactHash==='dis1'&&r.fields.activities[0].activityId==='act1'&&r.fields.activities[0].purpose==='Resolver por equivalencia'&&r.fields.rubricCriteria[0].id==='a','El cambio de propósito mantiene los identificadores de actividad y criterio',r)
 click('crContinueSavedDesign');await wait()
 check(replays()[1]?.recovery.artifactHash==='dis2'&&replays()[1].recovery.action==='CONTINUE_DESIGN'&&C().pendingOperation?.id==='op1','La continuación usa la nueva huella y ofrece la propuesta')
})
test(189,'Incorporar una sola pregunta recuperada con motivo y control de revisión',async()=>{
 const progress=report();await pause(progress)
 const next=clone(cfg());next.phases[0].items[1]=progress.manualReviewArtifact.artifact
 const adopted=draft({revision:4,config:next})
 mock(/generation\/latest$/,{operation:null});mock(/generation\/history/,{items:[]})
 mock(/op1\/incorporate-recovered-question$/,()=>{mock(/\/drafts\/borrador$/,{draft:adopted});return {draft:adopted}})
 click('crIncorporateManualArtifact');await send()
 check(!ajax.some(r=>r.method==='post')&&!!form(),'Se bloquea una incorporación sin motivo')
 await submit({manualArtifactAdoptionReason:'Se conserva para revisar la explicación'},80)
 const d=ajax.find(x=>x.url.endsWith('/incorporate-recovered-question'))?.data
 check(d?.expectedRevision===3&&d.artifactHash==='huella1'&&d.requestId&&C().revision===4&&item(1).question.includes('x − 3')&&item().question.includes('2x + 3')&&C().draftStatus==='DRAFT','Se identifica la versión, se recarga la pregunta elegida y se conserva el resto en borrador',d)
})
test(190,'Registrar una decisión docente sobre un informe inválido y continuar por separado',async()=>{
 await pause(report())
 mock(/op1\/resume$/,d=>d.recovery?failure(report({actionAvailability:{},manualReview:d.recovery})):{operation:X.operation()})
 const f=$('form[data-submit="crRecordManualReview"]')
 check(f&&f.reason.required&&$('[data-testid="authoring-manual-review"]').textContent.includes('x − 3'),'Se puede revisar la pregunta y el motivo es obligatorio')
 fill({reason:'Revisaré el procedimiento al final',decision:'CONTINUE_DRAFT'},f)
 click('[data-testid="record-manual-review"]');await wait()
 const r=replays()[0]?.recovery
 check(r?.action==='RECORD_MANUAL_REVIEW'&&r.artifactHash==='huella1'&&r.decision==='CONTINUE_DRAFT'&&r.reason.includes('procedimiento')&&C().generationDiagnostic?.manualReview?.decision===r.decision&&!C().pendingOperation,'Se registra la decisión con motivo y la generación sigue pausada',r)
 click('crResumeGeneration');await wait()
 check(replays().length===2&&C().pendingOperation?.id==='op1','El segundo gesto reanuda y ofrece el candidato')
})
test(191,'Regenerar solo la pregunta recuperada con indicación de mejora',async()=>{
 await pause(report());mock(/op1\/resume$/,{operation:X.operation()})
 click('crRegenerateManualArtifact');await send()
 check(!replays().length&&!!form(),'El diálogo exige el cambio solicitado')
 await submit({manualArtifactRegenerationReason:'Pedir la prueba por sustitución'})
 const r=replays()[0]?.recovery
 check(r?.action==='REGENERATE_MANUAL_QUESTION'&&r.artifactHash==='huella1'&&r.reason.includes('sustitución')&&C().pendingOperation?.id==='op1'&&C().revision===3,'Solicitud limitada a la pregunta con motivo, sin aplicar el candidato',r)
})
test(192,'Editar y retirar contenido de recuperación sin borrar el original del borrador',async()=>{
 const p=report();await pause(p)
 mock(/op1\/resume$/,d=>{
 const changed=clone(p),a=changed.manualReviewArtifact
 a.artifactHash='huella2';changed.manualArtifactEdited=true
 if(d.recovery.action==='SAVE_MANUAL_ARTIFACT')Object.assign(a.artifact,d.recovery.fields)
 else a.artifact.removedFromActiveDraft=changed.manualArtifactRemoved=true
 return failure(changed)
 })
 click('crEditManualArtifact')
 await submit({manualArtifactQuestion:'¿Qué valor verifica x − 3 = 1?',manualArtifactReason:'Pedir verificación',manualArtifactHints:'Suma tres\nSustituye'})
 const r=replays()[0]?.recovery
 check(r?.action==='SAVE_MANUAL_ARTIFACT'&&r.fields.question.startsWith('¿Qué valor')&&r.fields.hints.length===2&&C().generationDiagnostic?.manualArtifactEdited,'Se guardan la consigna y dos pistas para revisión',r)
 click('crRemoveManualArtifact')
 await submit({manualArtifactRemoveReason:'Rehacer antes de adoptar'})
 const z=replays()[1]?.recovery
 check(z?.action==='REMOVE_MANUAL_ARTIFACT'&&z.artifactHash==='huella2'&&C().generationDiagnostic?.manualArtifactRemoved&&item(1).question.includes('x + 1 = 5')&&C().revision===3,'Se retira la versión editada, el borrador original conserva la pregunta y revisión',z)
})
test(193,'Posponer el diagnóstico, restaurarlo y localizar la segunda pregunta',async()=>{
 await pause(report());click('crDismissGenerationDiagnostic')
 check(C().generationDiagnostic.postponed&&$('[data-act="crRestoreDiagnostic"]')&&!$('#cr-next-action'),'La tarjeta pendiente reemplaza el aviso')
 click('crRestoreDiagnostic')
 check(!C().generationDiagnostic.postponed&&$('#cr-next-action')&&C().generationDiagnostic.operationId==='op1','Se restaura el aviso de op1')
 act('crLocate',{pi:0,ii:1})
 check($('[data-testid="question-card-0-1"]')?.getClientRects().length&&$('.d7-index [aria-current="true"]')?.dataset.ii==='1','La segunda pregunta queda visible y activa en el índice')
})
})()
