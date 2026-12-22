(()=>{
const {$,all,clone,events,checks,ajax,notices,wait,S,C,F,cfg,item,text,modal,form,fields,actions,curr,question,fixture,source,draft,mock,act,field,fill,fire,click,submit,check,test}=X
const at={pi:0,ii:0}, data=()=>UI.formData(form()), send=async()=>await submit({})
const content={question:'Calcula x en 4x = 12.',scenario:'Cuatro cuadernos cuestan doce.',expected:'3',explanation:'Divide entre cuatro.',hints:'Revisa la igualdad.\nDespeja la variable.'}
test(194,'Ocultar el índice, volver a mostrarlo, elegir una pregunta y abrir creación',async()=>{
 click('crIndexToggle');check(F().crHiddenIndex,'Se oculta el índice',F().crHiddenIndex)
 click('crIndexToggle');click('[data-act="crLocate"][data-pi="0"][data-ii="1"]')
 check($('[data-act="crLocate"][data-ii="1"][aria-current="true"]'),'Segunda pregunta marcada como actual')
 click('crIndexAdd');check(form().elements.question,'El índice abre la creación de otra pregunta')
},'UI simulada')
test(195,'Insertar plantilla y añadir ejemplo',async()=>{
 cfg().phases=[];act('crInsertPhaseTemplate')
 check(cfg().phases.length===3&&item().q?.length>0,'La plantilla generó tres fases',cfg().phases.map(q=>q.name))
 act('crAddExample',at); check(cfg().phases[0].items.length===2&&item(1).id!==item().id,'El ejemplo tiene identidad propia',item(1))
})
test(196,'Crear, renombrar, ordenar y eliminar fases con confirmación',async()=>{
 act('crAddPhase');await submit({name:'Prueba'})
 act('crEditPhase',{pi:2});await submit({name:'Desafío'})
 act('crMovePhase',{pi:2,dir:-1})
 check(cfg().phases[1].name==='Desafío','La fase renombrada cambió de posición',cfg().phases.map(x=>x.name))
 X.accept=true;act('crDeletePhase',{pi:1})
 check(cfg().phases.length===2&&cfg().phases[1].name==='Cierre','Eliminación limitada a la fase confirmada')
})
test(197,'Introducir el primer enunciado y confirmar la decisión inicial',async()=>{
 cfg().phases=[];App.refresh()
 const f=$('#d7-first-text');f.value=content.question;fire(f)
 click('crCommitFirst')
 check(item().question===content.question&&cfg().phases[0].items.length===1&&!!$('[data-testid="question-card-0-0"]'),'El enunciado se convirtió en una tarjeta única',item())
},'UI simulada')
test(198,'Añadir enunciado, caso, referencia, explicación y pistas',async()=>{
 act('crAddItem',at);await submit(content);const q=item(2)
 check(q.question===content.question&&q.scenario===content.scenario&&q.expectedAnswerRegexes[0]==='3'&&q.hints.length===2&&q.explanation===content.explanation,'Nueva pregunta con dos pistas separadas y referencia',q)
})
test(199,'Modificar una tarjeta en línea y proteger el enunciado contra vaciado',async()=>{
 act('crLocate',at)
 const el=$('textarea[data-stem-id="q1"]')
 el.value=content.question;fire(el)
 check(item().question===content.question,'Cambió el texto en línea',item().question)
 el.value='';fire(el);check(el.value===content.question&&item().question===content.question,'Un valor vacío recupera el texto anterior')
})
test(200,'Editar pregunta completa sin alterar otra actividad',async()=>{
 const keep=clone(item(1));act('crEditItem',at);await submit(content)
 const q=item()
 check(q.expectedSolution==='3'&&q.question===content.question&&q.hints.length===2&&q.scenario===content.scenario&&q.explanation===content.explanation&&JSON.stringify(keep)===JSON.stringify(item(1)),'La pregunta editada conserva su posición y la segunda está intacta',q)
})
test(201,'Duplicar pregunta con identidad nueva y sin compartir pistas',async()=>{
 act('crDuplicateItem',at)
 check(item(1).id!==item().id&&item(1).question===item().question&&item(1).hints!==item().hints&&item(2).id==='q2','Copia independiente inmediatamente después del original',item(1))
})
test(202,'Reordenar preguntas y mover entre fases',async()=>{
 act('crMoveItem',{...at,dir:1});check(item(1).id==='q1','La primera avanzó un lugar')
 act('crTransferItem',{pi:0,ii:1});await submit({target:'1'})
 check(item(1,1)?.id==='q1'&&cfg().phases[0].items.length===1,'El destino recibió la pregunta y el origen conservó la otra',cfg().phases)
})
test(203,'Confirmar retirada sin dejar una fase vacía',async()=>{
 X.accept=false;act('crDeleteItem',at);check(cfg().phases[0].items.length===2&&events.at(-1).confirmacion?.includes('Eliminar'),'No se retira antes de confirmar')
 X.accept=true;act('crDeleteItem',at);act('crDeleteItem',at)
 check(item().id==='q2'&&cfg().phases[0].items.length===1&&notices.some(t=>t.includes('al menos una')),'Retirada confirmada y protegida la última pregunta',notices)
})
test(204,'Incorporar selección del catálogo al programa',async()=>{
 await act('crProgram',{act:'crProgram'})
 for(const el of all('#overlay [data-choice] input'))if(!el.checked)click(el)
 await send()
 check(App.authoringCoverage.keysOf(cfg().curriculumFocus).length===4,'Foco con competencia, objetivo, concepto y criterio',cfg().curriculumFocus)
})
test(205,'Vincular currículo del taller a una pregunta',async()=>{
 cfg().curriculumFocus=clone(curr);item().curriculum={criterionIds:['a']}
 await act('crAlign',{act:'crAlign',...at});click('#overlay [data-picker="copy"]');await send()
 const links=App.authoringCoverage.keysOf(item().curriculum)
 check(links.length===4&&item().curriculum.criterionIds[0]==='a','Cuatro asociaciones curriculares y criterio de rúbrica preservado',item().curriculum)
})
test(206,'Cambiar filtros de cobertura por familia, sin cubrir y reiterados',async()=>{
 cfg().curriculumFocus=clone(curr);act('crCoverage')
 for(const key of ['competencyIds','gap','repeat']){
 click('[data-act="crFilterCoverage"][data-filter="'+key+'"]')
 check($('.d7-filters [aria-pressed="true"]')?.dataset.filter===key,'Filtro activo '+key,$('.d7-matrix')?.innerText?.slice(0,250))
 }
})
test(207,'Crear criterio de rúbrica y descriptor',async()=>{
 act('crAddCriterion');await submit({name:'Representación',weight:10,desc:'Explica la equivalencia.'})
 const r=cfg().rubricCriteria.at(-1)
 check(r.name==='Representación'&&r.weight===10&&r.desc.startsWith('Explica'),'Se añadió el criterio con peso 10 y descriptor',r)
})
test(208,'Normalizar pesos desiguales al cien por ciento',async()=>{
 cfg().rubricCriteria[0].weight=25;act('crNormalizeRubric')
 check(cfg().rubricCriteria.map(q=>q.weight).join()==='33,67','Proporción uno a dos normalizada en enteros',cfg().rubricCriteria)
})
test(226,'Activar puntuación por pregunta y heredar el límite institucional',async()=>{
 S().subjects[0].gradeLevel='10';mock(/response-policy-defaults/,{defaultMaxAttemptsPerItem:6})
 await act('grEnable')
 check(cfg().scoringPolicy==='QUESTION_HELP_V1'&&cfg().academicContext.gradeLevel==='10'&&cfg().responsePolicy.maxAttemptsPerItem===6,'Política aplicada con grado y seis respuestas',cfg().responsePolicy)
})
test(227,'Aplicar un valor común y comprobar los dos extremos de puntos',async()=>{
 for(const points of [0.0001,1000000]){act('grBulkPoints');await submit({points})
 check(cfg().phases.every(p=>p.items.every(q=>q.maxPoints===points)),'Todas las preguntas con '+points+' puntos')}
})
test(228,'Rechazar descuentos decrecientes y aplicar una secuencia válida',async()=>{
 mock(/assessment-policy/,{snapshot:{revision:1,policy:{helpFactorsBps:[10000,9000,8000,7000],delegation:{helpFactors:true,helpPenaltyBasis:true,minFactorBps:0,maxFactorBps:10000}}}})
 await act('grHelp');await submit({mode:'custom',penalty1:25,penalty2:15,penalty3:50})
 check(!cfg().assessmentPolicyOverride&&form().elements.penalty2.getAttribute('aria-invalid')==='true','Rechazado el segundo descuento inferior al primero')
 await submit({penalty2:40,basis:'HIGHEST_LEVEL'})
 check(cfg().assessmentPolicyOverride.helpFactorsBps.join()==='10000,7500,6000,5000','Descuentos 25, 40 y 50 % convertidos a factores',cfg().assessmentPolicyOverride)
})
})()
