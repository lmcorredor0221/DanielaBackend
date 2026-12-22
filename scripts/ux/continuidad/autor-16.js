(()=>{
const {$,all,clone,events,checks,ajax,notices,wait,S,C,F,cfg,item,text,modal,form,fields,actions,curr,question,fixture,source,draft,mock,act,field,fill,fire,click,submit,check,test}=X
const at={pi:0,ii:0}, data=()=>UI.formData(form()), send=async()=>await submit({})
const stem='Despeja la incógnita en la ecuación x + 8 = 10.'
const extraction={success:true,sourceId:'fon',markdownText:stem,extractionMethod:'HEURISTIC',operationId:'aop_doc_1',config:{
 title:'Práctica de despeje',objective:'Representar igualdades',phases:[{name:'Guía',items:[
 {...question('from'),question:stem,provenance:'EXTRACTED',sourceQuote:stem,expectedSolution:'x = 2',supportPlanMode:'CUSTOM',supportPlan:{type:'FUNCTION_GRAPH',graph:{version:1,panels:[{id:'A',family:'QUADRATIC',parameters:{a:1,h:0,k:0},x:{min:-3,max:3,step:1},y:{min:-2,max:10,step:2},altText:'Parábola con vértice en el origen.'}]}}},
 {...question('optional'),provenance:'INFERRED'}]}]},provenance:{extractedFields:['phases'],inferredFields:['objective']}}
function give(name,size) {
 const dt=new DataTransfer()
 dt.items.add(new File([size?new Uint8Array(size):stem],name,{type:'text/plain'}))
 const actual=dt.files[0].size,el=$('#cr-pdf-file');el.files=dt.files;fire(el)
 events.push({nombre:name,tamano:actual,estado:$('[data-file-state]')?.innerText})
}
function setup(){
 mock(/files\/upload/,{file:{id:'file-1'}})
 mock(/parse-document/,(d)=>{if(!d.fileName||d.fileId!=='file-1')throw Error('Fichero no reconocido');return extraction})
}
async function read(filename='guia.txt'){
 act('crPickPdf');give(filename);await submit({},80)
}
test(153,'Validar formato y topes por extensión antes de leer',async()=>{
 act('crPickPdf')
 for(const [ext,limit] of [['pdf',10],['docx',10],['md',2],['txt',2]]){
 give('guia.'+ext,limit*1048576+1)
 check(!App.ui.modal.pendingFile&&$('[data-file-state]').innerText.includes(limit+' MiB'),'Rechaza '+ext+' por encima de '+limit+' MiB')
 give('guia.'+ext,limit*1048576)
 check(App.ui.modal.pendingFile?.size===limit*1048576,'Admite '+ext+' en su límite')
 }
 give('guia.csv');check(!App.ui.modal.pendingFile,'Descarta extensiones no admitidas')
})
test(154,'Cancelar lectura iniciada y verificar recibo antes de aceptar una respuesta tardía',async()=>{
 setup();let release
 mock(/parse-document/,()=>new Promise(resolve=>{release=resolve}))
 mock(/generation\/latest/,{operation:{id:'aop_doc_1',draftId:'borrador',baseRevision:3,status:'PENDING',progress:{kind:'DOCUMENT_IMPORT',fileId:'file-1'}}})
 mock(/aop_doc_1\/cancel/,{cancelled:true})
 const initial=JSON.stringify(cfg());await read('interrumpida.txt')
 check(App.ui.typing==='pdf'&&!!release,'La lectura quedó pendiente')
 await act('crCancelReading');release(extraction);await wait()
 check(ajax.some(r=>r.url.endsWith('/aop_doc_1/cancel'))&&notices.some(m=>m.includes('Lectura cancelada'))&&!modal()&&JSON.stringify(cfg())===initial,'Tras cancelar, la respuesta tardía no reemplazó el borrador',notices)
})
test(155,'Reconocer el mismo archivo tras un error temporal',async()=>{
 setup();let n=0
 mock(/parse-document/,()=>{if(!n++)throw Error('Lectura temporalmente detenida');return extraction})
 await read('reintentar.md');check(!modal()&&notices.some(m=>m.includes('mismo archivo')),'Se ofrece reintentar sin perder el archivo')
 await read('reintentar.md')
 check(ajax.filter(r=>r.url.endsWith('/upload')).length===1&&n===2&&modal().includes('documento'),'Una única subida y dos intentos de lectura para el mismo documento')
})
test(156,'Revisar una extracción literal y otra sugerida, limitar incorporación',async()=>{
 setup();await read()
 check($('[data-testid="document-question-summary"]').textContent.includes('1 del documento · 1 sugeridas'),'Distingue un enunciado literal de otro inferido')
 await submit({take_phase_0_item_0:true,take_phase_0_item_1:false,selectSource:false})
 const ph=cfg().phases[2]
 check(ph.items.length===1&&ph.items[0].question===stem&&!ph.items[0].expectedSolution&&!ph.items[0].supportPlan,'Sólo se anexó el enunciado elegido, sin respuesta privada ni gráfica',ph)
 // Forma de respuesta observada en B/019–022. No se sustituye el parser de Word.
 await X.reset({},false);cfg().phases=[];cfg().rubricCriteria=[]
 const first='1. Resuelve x + 7 = 12 y comprueba tu respuesta por sustitución.'
 const second='2. Lucía dice que x = 9 si x + 2 = 7. Explica su error y corrígelo.'
 const markdownText=['Guía de álgebra. La operación inversa','Objetivo. Resolver una ecuación de primer grado y justificar la igualdad.','Piensa en una balanza equilibrada. La igualdad se mantiene si restas el mismo número de ambos lados. Al despejar x en x + a = b puedes restar a en ambos miembros.',first,second,'Criterios de evaluación. Despeje correcto 50 %. Explicación de la igualdad y comprobación 50 %.'].join('\n\n')
 setup();mock(/parse-document/,{success:true,sourceId:'fon',markdownText,extractionMethod:'HEURISTIC',operationId:'aop_doc_2',config:{title:'Guía de álgebra',phases:[],rubricCriteria:[40,35,25].map((weight,i)=>({id:'c'+i,name:'Sugerencia '+i,weight}))},provenance:{inferredFields:['rubricCriteria']}})
 await read('ejemplo.docx')
 const flagged=all('[data-testid="document-unplaced-line"]').map(n=>n.textContent),preselected=form()?.elements.take_2?.checked
 check(preselected===false&&flagged.includes(first)&&flagged.includes(second)&&flagged.length===2,'Con cero preguntas extraídas se señalan las dos líneas numeradas y la rúbrica 40/35/25 no viene marcada',{flagged,preselected})
 await X.snap('lineas','[data-testid="document-unplaced"]')
 await X.snap('rubrica','[name="take_2"]')
 await submit({selectSource:true})
 check(!cfg().rubricCriteria?.length&&!cfg().phases?.length,'No se incorporan pesos sugeridos ni consignas no verificadas por defecto')
 // Compatibilidad con D7/D8 del flujo oficial cuando sí hay preguntas y no hay pesos escritos.
 await X.reset({},false);cfg().phases=[];cfg().rubricCriteria=[]
 const prompt='Pregunta 1: ¿Cómo varía la velocidad media en una tubería al cambiar el área?'
 const populated={...extraction,markdownText:prompt,config:{title:'Caudal',phases:[{name:'Primera',items:[{question:prompt,sourceQuote:prompt,provenance:'EXTRACTED'}]}],rubricCriteria:fixture().cfg.rubricCriteria},operationId:'aop_doc_3',provenance:{inferredFields:['rubricCriteria']}}
 setup();mock(/parse-document/,populated)
 await read('guia.md')
 check(form().elements.take_2.checked&&form().elements.take_phase_0_item_0.checked&&!$('[data-testid="document-unplaced"]'),'Con una pregunta verificada, sin porcentajes ni rúbrica anterior se preserva la selección inicial de D7 y D8')
 await send()
 check(cfg().rubricCriteria?.[0]?.id==='a'&&item().question===prompt,'Siguen disponibles el criterio y la pregunta al aplicar la guía sin ponderaciones propias')
 await X.reset({},false);cfg().phases=[];cfg().rubricCriteria=[]
 setup();mock(/parse-document/,{...populated,operationId:'aop_doc_4',markdownText:prompt+'\nRúbrica\nPlanteamiento (60 %)\nVerificación (40 %)'})
 await read('pesos.md')
 check(!form().elements.take_2.checked&&!form().elements.literalRubric.checked&&form().elements.take_phase_0_item_0.checked,'Con porcentajes escritos y una consigna reconocida, ambas rúbricas requieren selección individual')
 await submit({literalRubric:true})
 check(cfg().rubricCriteria.map(r=>r.weight).join()==='60,40'&&item().question===prompt,'La ponderación literal 60/40 se conserva al elegirla')
})
test(157,'Comparar título anterior y propuesto y aplicar sólo el objetivo',async()=>{
 setup();await read();const before=C().title, comparison=form().elements.take_0.closest('.card').textContent
 check(comparison.includes(before)&&comparison.includes(extraction.config.title),'La comparación incluye ambos títulos',comparison)
 await submit({take_0:false,take_1:true,selectSource:false})
 check(cfg().objective===extraction.config.objective&&C().title===before&&cfg().phases.length===2,'La selección actualiza el objetivo y conserva título y preguntas')
})
test(158,'Vincular referencia, gráfica y competencia confirmadas a la pregunta elegida',async()=>{
 setup();await read()
 check(!form().elements.reference_0_0.checked&&!form().elements.graph_0_0.checked,'Referencia y gráfica requieren consentimiento explícito')
 await submit({take_phase_0_item_0:true,reference_0_0:true,graph_0_0:true,confirm_0_0_0:true})
 const q=item(0,2)
 check(q.expectedSolution==='x = 2'&&q.supportPlan.graph.panels[0].family==='QUADRATIC'&&q.curriculum.competencyIds[0]==='comp'&&q.proposedCurriculum.conceptIds[0]==='sum','Mantiene la referencia y la gráfica junto a la competencia, el concepto queda por confirmar',q)
})
test(159,'Utilizar el documento como fuente sin sustituir el taller',async()=>{
 cfg().knowledgeMode='HYBRID';setup();await read()
 await submit({selectSource:true,take_0:false,take_1:false})
 await act('crSaveDraft')
 const r=ajax.find(x=>x.method==='put')
 check(r?.data.config.knowledgeSourceIds?.includes('fon')&&C().revision===4&&cfg().phases.length===2,'El guardado envió la fuente y conservó las dos fases existentes',r?.data.config.knowledgeSourceIds)
})
})()
