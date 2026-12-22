(()=>{
const {$,all,clone,events,checks,ajax,notices,wait,S,C,F,cfg,item,text,modal,form,fields,actions,curr,question,fixture,source,draft,mock,act,field,fill,fire,click,submit,check,test}=X
const at={pi:0,ii:0}, data=()=>UI.formData(form()), send=async()=>await submit({})
const blank=()=>{Object.assign(C(),{title:'',draftId:null,revision:0,cfg:{evalMode:'Híbrida',lang:'es',minConfidence:75,knowledgeMode:'AI_ONLY',creationMode:'MANUAL'}});F().crStarted=false;App.refresh()}
const input=(selector,value,kind='input')=>{const el=$(selector);if(!el)throw Error('Falta '+selector);el.value=value;fire(el,kind)}
const set=(name,value,kind='input')=>input('#view [name="'+name+'"]',value,kind)
test(145,'Separar espacios de dos clases al cambiar de sección',async()=>{
 blank();F().crStartTitle='Álgebra A';X.accept=false;await act('crChooseClass',{},'secB')
 check(C().sectionId==='sec','Cancelar conserva la clase A');X.accept=true;await act('crChooseClass',{},'secB')
 check(C().sectionId==='secB'&&!F().crStartTitle,'B se abre sin el título de A')
 F().crStartTitle='Grupo B';await act('crChooseClass',{},'sec')
 check(C().sectionId==='sec'&&F().crStartTitle==='Álgebra A','Vuelve la entrada temporal de A',F().crStartTitle)
})
test(146,'Abrir cada modalidad desde la selección inicial',async()=>{
 for(const m of ['MANUAL','AI','DOCUMENT']){
 await X.reset({},false);blank();click('[data-act="crSetMode"][data-m="'+m+'"]')
 check(cfg().creationMode===m&&(m==='AI'?F().aiPreparation?.open:m==='DOCUMENT'?F().crImport:!!$('#d7-first-text')),'Se abre '+m,modal())
 }
},'UI simulada')
test(147,'Tomar una plantilla de la asignatura',async()=>{
 blank();const p={id:'ej',subjectId:'mat',title:'1. Resolver igualdades',cfg:fixture().cfg}
 App.promptPresets=[p];App.refresh();click('crPreset');if(modal())await send()
 check(C().title==='Resolver igualdades'&&cfg().phases!==p.cfg.phases&&item().id==='q1','Plantilla copiada al espacio editable de la misma asignatura',C().title)
},'UI simulada')
test(148,'Conservar título opcional al empezar',async()=>{
 blank();input('[data-in="crStartTitle"]','  Álgebra inicial  ');click('[data-m="MANUAL"]')
 check(C().title==='Álgebra inicial'&&F().crDirty,'El título sin espacios queda pendiente de guardar',C().title)
},'UI simulada')
test(149,'Guardar borrador todavía incompleto',async()=>{
 blank();act('crSetMode',{m:'MANUAL'});await act('crSaveDraft')
 check(ajax.some(r=>r.method==='post'&&r.url.endsWith('/drafts')&&r.data.title==='')&&C().draftId==='borrador'&&C().revision===1&&!F().crDirty,'Se confirma revisión 1 sin título ni preguntas',C().revision)
})
const saved=()=>{mock(/\/drafts\/otro$/,()=>({draft:draft({id:'otro',revision:8,title:'Versión ocho'})}));mock(/\/generation\/latest/,{operation:null});mock(/\/generation\/history/,{items:[]})}
test(150,'Abrir por identificador un borrador guardado y restaurar su revisión',async()=>{
 saved();await act('crOpenDraft',{draft:'otro'});await wait(40)
 check(C().draftId==='otro'&&C().revision===8&&C().title==='Versión ocho'&&C().step==='proposal','Se recuperó el borrador solicitado en su revisión 8',C().title)
})
test(151,'Cancelar y confirmar el descarte de notas temporales del plan',async()=>{
 act('crPlanSize');set('targetCount',5);X.accept=false;act('crReset')
 check(F().aiPreparation?.plan.count==='5'&&events.some(e=>e.confirmacion),'Cancelar protege la extensión propuesta',F().aiPreparation?.plan)
 X.accept=true;act('crReset');check(!F().aiPreparation&&!C().title&&!C().draftId,'Confirmar deja un diseño nuevo')
})
test(152,'Recuperar la revisión de servidor tras conflicto de escritura',async()=>{
 mock(/\/drafts\/borrador$/,(d,u,m)=>{if(m==='put')throw Object.assign(Error('Revisión desactualizada'),{status:409});return {draft:draft({revision:7,title:'Actualización de servidor'})}})
 mock(/\/generation\/latest/,{operation:null});mock(/\/generation\/history/,{items:[]})
 await act('crSaveDraft');await wait()
 check(F().crConflictDraftId==='borrador'&&C().revision===3,'Un conflicto 409 preserva la edición local',F().crSaveError)
 if(modal())UI.close(true)
 act('crReloadConflict');await send()
 check(C().revision===7&&C().title==='Actualización de servidor','La confirmación recuperó la revisión 7',C().revision)
})
function chat(){act('crStep',{k:'chat'});mock(/\/turn$/,{source:'llm',reply:'Propón una igualdad.',suggestedValue:'Aplicar operaciones inversas a ecuaciones.',intent:'EXAMPLE',questionId:'objective'})}
test(160,'Responder y omitir una pregunta de la guía',async()=>{
 chat();input('#cr-in','Despejar una variable usando operaciones inversas.');await act('crSend')
 check(C().qi===1&&cfg().objective.startsWith('Despejar'),'Se incorporó el objetivo y se avanzó al tema',cfg().objective)
 act('crSkip');check(C().qi===2&&C().log.some(x=>x.t==='(saltar)'),'Queda registrada la omisión')
})
test(161,'Solicitar explicación y llevar el ejemplo al campo editable',async()=>{
 chat();act('crExplain');check(C().log.at(-1).t.includes('Aprendizaje esperado'),'Orientación de la pregunta actual')
 act('crExample');await wait();act('crUseSuggestion',{i:C().log.length-1})
 check(F().crUseSuggestionArmed&&$('#cr-in').value.startsWith('Aplicar')&&!cfg().objective,'La sugerencia se copia sin aprobarla todavía',$('#cr-in').value)
})
test(162,'Consultar una duda y guardar una respuesta propia',async()=>{
 chat();input('#cr-in','¿Cómo lo enuncio?');await act('crAsk')
 check(C().log.at(-1).t==='Propón una igualdad.'&&C().qi===0,'La consulta no consume la pregunta')
 input('#cr-in','Justificar la equivalencia de los dos miembros.');await act('crKeepAnswer');act('crChatReturn')
 check(cfg().objective?.startsWith('Justificar')&&C().step==='proposal','Se conserva la respuesta propia al salir de la conversación',cfg().objective)
})
test(163,'Pedir una pista contextual para la segunda pregunta',async()=>{
 chat();act('crReadQuestion',{at:1});act('crChatHint')
 check($('#cr-in')?.value.includes('P2')&&$('#cr-in').value.includes('sin revelar'),'Solicitud editable dirigida a P2',$('#cr-in')?.value)
 await act('crAsk')
 const payload=ajax.find(r=>r.url.endsWith('/turn'))?.data
 check(payload?.recentMessages.some(x=>x.content.includes(item(1).question))&&!JSON.stringify(payload).includes(item(1).expectedSolution),'Se envió el enunciado sin la solución privada',payload)
})
test(164,'Indicar objetivo, extensión y tiempo dentro del rango',async()=>{
 act('crPlanSize');set('targetCount',41)
 check($('[data-plan-feedback]').textContent.includes('40'),'Se advierte el máximo al introducir 41')
 set('targetCount',40);set('planMinutes',50);set('planObjective','Resolver ecuaciones de primer grado.')
 const p=F().aiPreparation.plan
 check(p.count==='40'&&p.minutes==='50'&&cfg().objective.startsWith('Resolver')&&!$('[data-plan-feedback]').textContent,'Plan de cuarenta preguntas para cincuenta minutos',p)
})
test(165,'Revisar orientación incompatible antes de continuar',async()=>{
 act('crPlanSize');set('targetCount',4);set('instruction','Propón un total de 8 preguntas para cubrir los aprendizajes seleccionados.')
 check(!$('[data-plan-review]').hidden,'Cambiar la cantidad deja una revisión pendiente')
 click('crConfirmOrientation');check($('[data-plan-review]').hidden&&!!F().aiPreparation.plan.confirmedNotes,'Se registró la confirmación del plan revisado')
})
test(166,'Pasar del plan a conversación y después al editor manual',async()=>{
 act('crPlanSize');click('crPlanChat');check(C().step==='chat','Abre la conversación')
 click('crChatReturn');check(F().aiPreparation?.open,'Vuelve al plan')
 click('crPlanManual');check(C().step==='proposal'&&!F().aiPreparation.open,'La escritura manual cierra el plan')
})
test(167,'Seleccionar una fuente y aplicarla al taller',async()=>{
 S().knowledgeSources=[source];act('crSources');set('knowledgeMode','STRICT_DOCS','change')
 click('[name="source_fon"]');click('crSourcesApply')
 check(cfg().knowledgeSourceIds?.join()==='fon'&&cfg().knowledgeMode==='STRICT_DOCS','La fuente elegida queda en modo documental estricto',cfg().knowledgeSourceIds)
})
test(168,'Alternar conocimiento híbrido y solo IA',async()=>{
 cfg().knowledgeSourceIds=['fon'];act('crPolicyMode',{},'HYBRID');check(cfg().knowledgeMode==='HYBRID'&&cfg().knowledgeSourceIds.length===1,'Modo híbrido mantiene la fuente')
 act('crPolicyMode',{},'AI_ONLY');check(cfg().knowledgeMode==='AI_ONLY'&&!cfg().knowledgeSourceIds.length,'Solo IA retira las referencias documentales')
})
test(170,'Cambiar idioma conservando la lengua previa de los contenidos',async()=>{
 act('crSettings')
 for(const l of ['en','fr','pt','es']){set('lang',l,'change');check(cfg().language===l&&cfg().lang===l&&C().previousContentLanguage==='es','Idioma '+l+' y original en español')}
})
test(171,'Configurar modo, rigor y límite de confianza',async()=>{
 act('crSettings')
 for(const [mode,rigor,confidence] of [['Manual','FORMATIVE',50],['Automática','RIGOROUS',99],['Híbrida','STANDARD',75]]){
 set('evalMode',mode,'change');set('rigorLevel',rigor,'change');set('minConfidence',confidence,'change')
 check(cfg().evalMode===mode&&cfg().rigorLevel===rigor&&+cfg().minConfidence===confidence,mode+' con '+rigor+' al '+confidence+' %',[cfg().evalMode,cfg().rigorLevel,cfg().minConfidence])
 }
})
function welcome(){mock(/\/pedagogical-welcome/,d=>({draft:draft({revision:d.expectedRevision+1,config:{...cfg(),pedagogicalWelcome:{text:(d.opening||'Bienvenida sugerida')+' · Puedes pedir apoyo.',opening:d.opening,editedByTeacher:false}}})}))}
test(242,'Escribir bienvenida y comprobar reglas públicas',async()=>{
 welcome();act('crManualWelcome');await submit({opening:'Resuelve cada igualdad con calma.'})
 check(C().revision===5&&cfg().pedagogicalWelcome.text.includes('con calma. · Puedes pedir apoyo.'),'La apertura manual se integra con las reglas públicas simuladas',cfg().pedagogicalWelcome)
})
test(243,'Generar una bienvenida y editar el texto',async()=>{
 welcome();await act('crGenerateWelcome')
 check(cfg().pedagogicalWelcome.text.includes('sugerida'),'Se recibe la propuesta para la versión guardada',cfg().pedagogicalWelcome)
 act('crWelcomeEdit',{},'Una igualdad a la vez.')
 check(cfg().pedagogicalWelcome.editedByTeacher&&cfg().pedagogicalWelcome.text==='Una igualdad a la vez.','Se distingue la edición posterior del docente')
})
test(244,'Separar instrucciones del tutor y del evaluador',async()=>{
 act('crReviewTab',{tab:'tutor'});input('[data-in="crPrompt"]','Haz preguntas breves.')
 act('crOtherAgent',{tab:'eval'});input('[data-in="crEvalPrompt"]','Revisa cada criterio.')
 check(cfg().promptOverride==='Haz preguntas breves.'&&cfg().evalPromptOverride==='Revisa cada criterio.','Cada agente mantiene su instrucción independiente')
})
test(245,'Consultar lectura estática de una sola actividad',async()=>{
 act('crStaticRead',{only:'q1'})
 const v=$('[data-testid="student-reading"]')
 check(v.innerText.includes(item().question)&&!v.innerText.includes(item(1).question)&&!v.innerText.includes(item().expectedSolution)&&v.querySelectorAll('textarea').length===1,'Una actividad y su espacio de ensayo sin solución privada',v.innerText)
})
})()
