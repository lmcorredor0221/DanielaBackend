(()=>{
const {$,all,clone,events,checks,ajax,notices,wait,S,C,F,cfg,item,text,modal,form,fields,actions,curr,question,fixture,source,draft,mock,act,field,fill,fire,click,submit,check,test}=X
const at={pi:0,ii:0}, data=()=>UI.formData(form()), send=async()=>await submit({})
const ref=async params=>{act('crItemReference',at);if(params.kind)fire(field('kind',params.kind));await submit(params);return item().mathVerification}
test(229,'Escribir referencia privada y explicación pedagógica',async()=>{
 await ref({expectedSolution:'2x = 8, por tanto x = 4.',explanation:'Conserva ambos lados al operar.'})
 check(item().expectedSolution.includes('2x = 8')&&item().explanation.startsWith('Conserva'),'Referencia y explicación en la pregunta actual',item())
})
test(230,'Alternar verificación automática, desactivada y determinística con lectura asistida',async()=>{
 await ref({mathVerificationMode:'NONE'});check(item().mathVerificationPolicy.verificationMode==='NONE','Desactivación explícita')
 await ref({mathVerificationMode:'AUTO'});check(!item().mathVerificationPolicy,'El modo automático recupera la política implícita')
 await ref({mathVerificationMode:'DETERMINISTIC',mathNormalizationMode:'LLM_ASSISTED',kind:'NUMERIC',expectedExpression:'4'})
 const p=item().mathVerificationPolicy;check(p.normalizationMode==='LLM_ASSISTED'&&p.verificationMode==='DETERMINISTIC','Transcripción asistida y decisión formal separadas',p)
})
test(231,'Elegir la comparación de cada familia matemática',async()=>{
 for(const [kind,expectedExpression,sourceExpression=''] of [['NUMERIC','4'],['EXPRESSION','2*x'],['DERIVATIVE','2*x','x^2'],['INTEGRAL','x^2+C','2*x'],['EQUATION','2*x=8'],['QUANTITY','4']]){
 const m=await ref({kind,expectedExpression,sourceExpression,mathVerificationMode:'DETERMINISTIC',unit:'m'})
 check(m.kind===kind&&m.expectedExpression===expectedExpression&&(!sourceExpression||m.sourceExpression===sourceExpression),'Referencia '+kind,m)
 }
})
test(232,'Excluir valores del dominio y comprobar la variable',async()=>{
 await ref({kind:'EQUATION',expectedExpression:'2*t=8',equationVariable:'e'})
 check(!!form()&&notices.some(x=>x.includes('variable')),'La letra reservada e no se acepta')
 await submit({equationVariable:'t',excludedValues:'0, 1/2'})
 check(item().mathVerification.variable==='t'&&item().mathVerification.excludedValues.join()==='0,1/2','Se conservan la variable y ambas exclusiones',item().mathVerification)
})
test(233,'Asignar unidades a magnitudes',async()=>{
 for(const unit of ['km','kg','min','km/h','m/s^2'])check((await ref({kind:'QUANTITY',expectedExpression:'4',unit})).unit===unit,'Cantidad en '+unit)
})
test(234,'Fijar tolerancias y precisión numérica',async()=>{
 for(const [mode,key] of [['DECIMAL_PLACES','decimalPlaces'],['SIGNIFICANT_DIGITS','significantDigits']]){
 const m=await ref({kind:'NUMERIC',expectedExpression:'4',absoluteTolerance:0.01,relativeTolerance:0.1,numericPrecisionMode:mode,numericPrecision:2,roundingMode:'HALF_EVEN'}),a=m.numericAcceptance
 check(a[key]===2&&a.absoluteTolerance===0.01&&a.relativeTolerance===0.1&&a.roundingMode==='HALF_EVEN','Dos '+key+' con tolerancia absoluta y relativa y redondeo al par',a)
 }
})
const support=()=>{act('crItemSupport',at);fire(field('supportMode','CUSTOM'))}
const aid={supportTitle:'Compara las columnas',supportRows:'Inicial\nFinal',supportColumns:'Precio, Cantidad',supportValues:'2 | 4\n5 | 9',supportContent:'Relaciona cada valor con su fila.',supportAltText:'Dos filas y dos columnas de referencia'}
test(235,'Limitar apoyo de fase a una pregunta, heredar y desactivar',async()=>{
 act('crPhaseSupport',at)
 all('#overlay [name="questionIds"]').forEach(e=>{e.checked=e.value==='q1';fire(e)})
 await submit({...aid,supportType:'TABLE'})
 check(cfg().phases[0].supportPlan.questionIds.join()==='q1','Apoyo de fase solo en q1',cfg().phases[0].supportPlan)
 for(const supportMode of ['INHERIT','NONE']){act('crItemSupport',at);await submit({supportMode});check(item().supportPlanMode===supportMode&&!item().supportPlan,'Modo '+supportMode)}
})
test(236,'Elegir recursos de apoyo alternativos',async()=>{
 for(const t of ['TEXT','TABLE','SEQUENCE','RESPONSE_ORGANIZER','ANALOGOUS_EXAMPLE']){
 support();fire(field('supportType',t));await submit(aid);check(item().supportPlan?.type===t&&item().supportPlanMode==='CUSTOM','Recurso local '+t,item().supportPlan?.type)
 }
})
test(237,'Distinguir ayuda opcional de datos necesarios para responder',async()=>{
 for(const [supportTrigger,supportUsage] of [['ON_REQUEST','SCAFFOLD'],['WHEN_STUCK','SCAFFOLD'],['ON_REQUEST','REQUIRED_INPUT']]){
 support();await submit({...aid,supportType:'TEXT',supportTrigger,supportUsage})
 const expected=supportUsage==='REQUIRED_INPUT'?'INITIAL':supportTrigger
 check(item().supportPlan?.trigger===expected&&item().supportPlan.usage===supportUsage,'Aparición '+expected+' para '+supportUsage,item().supportPlan)
 }
})
test(238,'Construir tabla accesible y conservar precisión de valores',async()=>{
 item().supportPlanMode='CUSTOM';item().supportPlan={type:'TABLE',numericAcceptance:{decimalPlaces:2},rows:['a'],columns:['x']}
 support();await submit({...aid,supportType:'TABLE',supportUsage:'REQUIRED_INPUT',supportValues:'2 | 4\n5'})
 check(notices.some(n=>n.includes('celda')),'Bloqueo de tabla incompleta')
 await submit({supportValues:aid.supportValues})
 const p=item().supportPlan;check(p.values[1][1]==='9'&&p.rows.length===2&&p.columns[1]==='Cantidad'&&p.numericAcceptance.decimalPlaces===2&&p.altText===aid.supportAltText&&p.content===aid.supportContent&&p.title===aid.supportTitle,'Tabla 2 × 2, descripción, texto y precisión conservados',p)
})
test(239,'Revisar una propuesta de apoyo antes de incorporarla',async()=>{
 const suggestion='Organiza los términos en dos grupos.'
 mock(/\/turn$/,{source:'llm',questionId:'visualStyle',intent:'EXAMPLE',suggestedValue:suggestion})
 support();fire(field('supportType','TEXT'));click('crSupportGenerate');await wait()
 check($('.support-ai-proposal').textContent.includes(suggestion)&&!item().supportPlan,'Propuesta visible sin mutación',ajax.at(-1).data.currentDraft)
 click('crSupportUseAi');await send();check(item().supportPlan.content.includes(suggestion),'La indicación adoptada quedó en el apoyo',item().supportPlan)
})
function graph(families) {
 support()
 fire(field('supportType','FUNCTION_GRAPH'));fire(field('graphCount',families.length))
 for(const [i,k] of families.entries()){
 const id=i?'B':'A';fire(field('graph'+id,k));field('graphAlt'+id,'Curva '+k+' en el plano real.')
 }
}
test(240,'Comparar dos gráficas y dirigir la propuesta a B',async()=>{
 graph(['QUADRATIC','SINE'])
 mock(/\/turn$/,d=>({source:'llm',graph:d.currentDraft.visualSupport.currentGraph,assumptions:['Escala uniforme'],reply:'Propuesta sobre el panel B'}))
 fire(field('graphTarget','B'));click('crSupportGenerate');await wait(45)
 const request=ajax.find(x=>x.url.endsWith('/turn'))?.data.currentDraft.visualSupport
 check(request?.targetPanel==='B'&&request.currentGraph.panels.length===2&&$('.support-ai-proposal').textContent.includes('Escala uniforme'),'Dos paneles, propuesta para B y supuesto visible',request)
 click('crSupportUseAi');await send();check(item().supportPlan.graph.panels.length===2,'Se aplicó la comparación de dos gráficas')
})
test(241,'Parametrizar familias de curvas con dominio acotado y ejes',async()=>{
 for(const kind of ['EXPONENTIAL','QUADRATIC','LOG','SINE']){
 graph([kind])
 fill({minA:0,maxA:2,minOpenA:'open',graphA_x_step:1})
 const key=kind==='LOG'?'base':'a';fill({['graphA_p_'+key]:2})
 await send()
 const p=item().supportPlan?.graph?.panels[0]
 check(p?.family===kind&&p.x.step===1&&p.parameters[key]===2&&p.domain.openMin&&!p.domain.openMax&&p.domain.max===2,'Dominio (0, 2] y parámetro en '+kind,p)
 }
})
})()
