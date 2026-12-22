(()=>{
const {$,all,clone,events,checks,ajax,notices,wait,S,C,F,cfg,item,text,modal,form,fields,actions,curr,question,fixture,source,draft,mock,act,field,fill,fire,click,submit,check,test}=X
const at={pi:0,ii:0}, data=()=>UI.formData(form()), send=async()=>await submit({})
function assessment(idx=0,single=false) {
 act('crItemAssessment',{pi:0,ii:idx})
 fill({planEnabled:true,planPurpose:'Despejar una incógnita lineal.',planOperation:'Sustituir y comparar.',planProduct:'Solución comprobada',planNew:'Resolver dos operaciones.',planPreparationSupport:'Utiliza una balanza.',planRationale:'Se conoce la igualdad.',planCriterion_0:true,planCriterion_1:true})
 click('crAssessmentAdd')
 fill({planEvidenceUnits:'ev_1 | Resultado y verificación'})
 fire(field('planEvidenceUnits','ev_1 | Resultado y verificación'))
 if(single){
 const d=data()
 fill({r0_label:'Despeje',r0_description:'Obtiene el valor de la incógnita.',r0_criterion:'a',r0_evidence_0:true,
       c0_weight:100,c0_criterion:'a',c0_label:'Despeje',['c0_req_'+d.r0_id]:true,planScoringComponents:''})
 return
 }
 click('crAssessmentAdd')
 fill({r0_label:'Despeje',r0_description:'Obtiene el valor de la incógnita.',r0_criterion:'a',r0_evidence_0:true,r1_label:'Verificar',r1_description:'Comprueba la igualdad por sustitución.',r1_criterion:'b',r1_evidence_0:true})
 if(!form().elements.c1_label)click('crAssessmentComponentAdd')
 const d=data()
 fill({c0_weight:50,c1_weight:50,c0_criterion:'a',c1_criterion:'b',c0_label:'Despeje',c1_label:'Verificar',['c0_req_'+d.r0_id]:true,['c1_req_'+d.r1_id]:true})
}
X.assessment=assessment
test(219,'H22 · Dos criterios vinculados una vez, tarjetas con 50 % cada una y plan coherente',async()=>{
 assessment()
 await X.snap('tarjetas','[name="c0_weight"]')
 const before=data()
 check(before.c0_weight==50&&before.c1_weight==50,'Hay dos tarjetas al 50 %',[before.c0_weight,before.c1_weight,before.planScoringComponents])
 await send()
 const a=item().assessmentSpec, p=item().activityPlan?.scoringComponents
 check(a?.componentScoring?.components?.length===2,'Se aplicaron dos componentes al borrador',a)
 check(p?.length===2&&p.every((c,i)=>c.weightBps===5000&&c.criterionId===['a','b'][i]&&c.id===a.componentScoring.components[i].id&&c.evidenceIds[0]==='ev_1'&&a.componentScoring.components[i].requirementIds[0]===a.requirements[i].id),'Persisten vínculos y pesos en evaluación y plan',p)
 act('crItemAssessment',at)
 await X.snap('plan','[name="planScoringComponents"]')
 const restored=data(),explicit=restored.planScoringComponents
 check(explicit.split('\n').length===2&&restored['c0_req_'+restored.r0_id]&&restored['c1_req_'+restored.r1_id],'El editor reabierto conserva el plan y las asociaciones',explicit)
 await submit({c0_weight:25,c1_weight:35})
 check(!!form()&&notices.at(-1).includes('100 %')&&item().assessmentSpec.componentScoring.components[0].weightBps===5000,'Un peso total de 60 % no altera el borrador')
 const repeated='c1_req_'+restored.r0_id
 await submit({c0_weight:50,c1_weight:50,[repeated]:true})
 check(!!form()&&notices.at(-1).includes('una sola vez'),'Se rechaza el requisito duplicado')
 await submit({[repeated]:false,planEvidenceUnits:'e1 | Resultado y verificación'})
 check(!!form()&&notices.at(-1).includes('ev_')&&form().elements.planEvidenceUnits===document.activeElement,'El identificador inválido devuelve el foco a las evidencias')
 await submit({planEvidenceUnits:'ev_1 | Resultado y verificación',planScoringComponents:explicit.split('\n')[0]})
 check(!!form()&&notices.at(-1).includes('plan de componentes'),'El plan explícito incompleto no se sustituye por las tarjetas')
 await submit({planScoringComponents:explicit.replace('50.00','45.00').replace('50.00','55.00'),c0_weight:45,c1_weight:55})
 check(!form()&&item().activityPlan.scoringComponents.map(c=>c.weightBps).join()==='4500,5500','Una edición explícita coherente se guarda con reparto 45/55')
 await X.reset({},false)
 assessment(0,true);await send()
 check(!form()&&item().assessmentSpec?.componentScoring?.components?.length===1&&item().assessmentSpec.componentScoring.components[0].weightBps===10000&&item().activityPlan&&!item().activityPlan.scoringComponents,'Se admite una tarjeta al 100 % sin crear agrupación opcional',notices.at(-1))
 act('crItemAssessment',at)
 check(!data().planScoringComponents,'Una única tarjeta no se presenta como plan de dos logros al reabrir')
 await send()
 check(!form()&&!item().activityPlan.scoringComponents,'Reabrir y guardar conserva la omisión del plan compuesto')
})
test(209,'Aplicar sustento y reglas generales del taller',async()=>{
 act('crAssessmentDefaults')
 await submit({evidencePolicy:'LITERAL_REQUIRED',inference:'EXPLICIT_ONLY',placement:'SEPARATE_REQUIRED',reuse:'REQUIRE_DISTINCT',absence:'true',minimum:6,rules:'Conservar las unidades\nRevisar los dos lados',guidance:'Consulta el enunciado.'})
 const v=cfg().assessmentDefaults,b=v.behavior
 check(b.minimumDistinctEvidence===6&&b.evidenceReuse==='REQUIRE_DISTINCT'&&b.allowExplicitAbsence&&b.evidencePolicy==='LITERAL_REQUIRED'&&b.inference==='EXPLICIT_ONLY'&&b.evidencePlacement==='SEPARATE_REQUIRED'&&v.rules.length===2&&v.supportGuidance.includes('Consulta'),'Quedaron criterio literal, ubicación, seis datos, ausencia explícita, dos reglas y guía',v)
})
const planCases=[
 [210,'Planificar transferencia',{planPurpose:'Transferir el procedimiento',planRole:'TRANSFER',planDifficulty:'TRANSFER',planProduct:'Solución exacta'},p=>p.role==='TRANSFER'&&p.purpose.startsWith('Transferir')&&p.difficultyBand==='TRANSFER'&&p.responseDemand.product==='Solución exacta'],
 [211,'Separar demandas opcionales, requeridas y sin pedir',{planJustification:'OPTIONAL',planSupport:'NOT_REQUIRED',planProcedure:'REQUIRED'},p=>p.responseDemand.justification==='OPTIONAL'&&p.responseDemand.procedure==='REQUIRED'&&p.responseDemand.support==='NOT_REQUIRED'],
 [212,'Configurar preparación, contexto de la pregunta y operación cognitiva',{planAssumed:'Adición\nInversos',planScenario:'Cuenta de dos personas',planOperation:'Comparar términos'},p=>p.preparation.assumedKnowledge.length===2&&p.preparation.newLearning&&p.preparation.support&&p.preparation.rationale&&p.cognitiveOperation==='Comparar términos'&&item().scenario.startsWith('Cuenta')],
 [214,'Asignar función, peso y referentes por componente',{c0_competency_comp:true,c1_objective_goal:true,c0_mathRole:'RESULT',c1_mathRole:'PROCESS',r1_demandRole:'PROCEDURE',planProcedure:'REQUIRED',c0_weight:60,c1_weight:40},p=>p.scoringComponents[0].weightBps===6000&&p.scoringComponents[1].weightBps===4000&&p.scoringComponents[0].competencyIds.includes('comp')&&p.scoringComponents[1].learningObjectiveIds.includes('goal')&&p.scoringComponents[1].mathRole==='PROCESS'&&p.scoringComponents[1].demandRole==='PROCEDURE'],
 [217,'Definir aceptación de requisito',{r1_label:'Prueba',r1_kind:'EVIDENCE',r1_demandRole:'SUPPORT',r1_rules:'Sustituye en ambos miembros',planSupport:'REQUIRED'},(p,s)=>s.requirements[1].label==='Prueba'&&s.requirements[1].kind==='EVIDENCE'&&s.requirements[1].demandRole==='SUPPORT'&&s.requirements[1].rules[0].text.startsWith('Sustituye')],
 [218,'Precisar literalidad e inferencia por requisito',{r0_evidence:'LITERAL_REQUIRED',r0_inference:'SUPPORTED_AND_MARKED',r0_placement:'SEPARATE_REQUIRED',r0_reuse:'REQUIRE_DISTINCT',r0_absence:'false',r0_minimum:2},(p,s)=>{const b=s.requirements[0].behavior;return b.evidencePolicy==='LITERAL_REQUIRED'&&b.minimumDistinctEvidence===2&&b.inference==='SUPPORTED_AND_MARKED'&&b.evidencePlacement==='SEPARATE_REQUIRED'&&!b.allowExplicitAbsence&&b.evidenceReuse==='REQUIRE_DISTINCT'}],
 [220,'Exigir un método ligado al procedimiento y diferenciar ejemplos',{r1_demandRole:'PROCEDURE',c1_mathRole:'PROCESS',planProcedure:'REQUIRED',methodMode:'RESTRICTED',methodAllowedMethods:'Sustitución\nIgualación',methodExamples:'Aislar la incógnita'},(p,s)=>s.methodPolicy.mode==='RESTRICTED'&&s.methodPolicy.allowedMethods.length===2&&s.methodPolicy.examples[0]==='Aislar la incógnita']
]
for(const [id,title,params,verify] of planCases)test(id,title,async()=>{
 assessment();await submit(params)
 check(item().activityPlan&&verify(item().activityPlan,item().assessmentSpec),'El borrador conserva la selección de «'+title+'»',item())
})
test(213,'Vincular actividad anterior y contexto de respuesta',async()=>{
 item().activityPlan={activityId:'act1'}
 assessment(1)
 await submit({contextDependency_q1:true,planPrerequisite_0:true})
 const q=item(1)
 check(q.contextDependencyIds?.includes('q1')&&q.activityPlan.prerequisiteActivityIds.includes('act1')&&q.activityPlan.preparation.contextActivityIds.includes('act1'),'La segunda pregunta enlaza el contexto y prerrequisito del paso anterior',q)
})
test(215,'Guardar respuestas en tabla y elección justificada',async()=>{
 assessment();await submit({responseType:'STRUCTURED_ROWS',rows:'Inicio\nFinal',columns:'Expresión, Razón'})
 const s=item().assessmentSpec
 check(s?.responseFormat.rows.length===2&&s.responseFormat.columns[1]==='Razón','Dos filas y dos columnas en respuesta estructurada',s?.responseFormat)
 act('crItemAssessment',at);await submit({responseType:'CHOICE_WITH_REASON',options:'Igual, Distinto'})
 check(item().assessmentSpec.options?.length===2&&item().assessmentSpec.responseType==='CHOICE_WITH_REASON','Dos alternativas con justificación',item().assessmentSpec.options)
})
test(216,'Añadir, ordenar y retirar requisitos tras confirmación',async()=>{
 assessment();act('crAssessmentMove',{i:1,delta:-1})
 check(data().r0_label==='Verificar','Cambió el orden sin perder etiquetas',data().r0_label)
 act('crAssessmentRemove',{i:1});check(modal()==='Quitar requisito','Se pide confirmar antes de retirar')
 await send();check(!form().elements.r1_label&&data().r0_label==='Verificar','Quedó únicamente el requisito seleccionado',data().r0_label)
})
test(221,'Dirigir tres pistas a componentes concretos',async()=>{
 assessment();const d=data(),p={guidance:'Una igualdad se conserva al operar en ambos lados.'}
 for(let i=0;i<3;i++)Object.assign(p,{['g'+i+'_text']:'Pista graduada '+(i+1),['g'+i+'_target_'+d.c1_id]:true})
 await submit(p);const s=item().assessmentSpec
 check(s?.supportHints.length===3&&s.supportHints.every(h=>h.targetComponentIds[0]===d.c1_id)&&s.supportGuidance.startsWith('Una igualdad'),'Guía y tres pistas dirigidas sólo al segundo componente',s?.supportHints)
})
test(222,'Solicitar propuesta de evaluación sin incorporarla automáticamente',async()=>{
 mock(/item-assessment$/,d=>({draftRevision:d.expectedRevision,assessmentSpec:{version:3,requirements:[{id:'r1',label:'Paso sugerido',description:'Comprobar el valor.',criterionId:'a',rules:[]}]}}))
 await act('crGenerateAssessment',at)
 check(ajax.some(r=>r.data?.itemId==='q1'&&r.data.expectedRevision===4)&&data().r0_label==='Paso sugerido'&&!item().assessmentSpec,'La revisión guardada abre la sugerencia y el ítem sigue intacto',data().r0_label)
})
async function policy(v){mock(/response-policy-defaults/,{defaultMaxAttemptsPerItem:11});await act('crResponsePolicy');await submit(v)}
test(169,'Clasificar cuatro documentos en la política del taller',async()=>{
 cfg().knowledgeSourceIds=['one','two','three','four']
 const roles=['AUTHORING_GUIDANCE','COURSE_CONTENT','CASE','PRIVATE_REFERENCE']
 await policy(Object.fromEntries(roles.map((r,i)=>['source_'+i,r])))
 check(Object.values(cfg().knowledgeSourceRoles).join()===roles.join(),'Asignó instrucciones, contenido, caso y referencia privada por identificador',cfg().knowledgeSourceRoles)
})
test(223,'Respetar límites de respuestas y pistas',async()=>{
 await policy({attempts:2,recommend:2,helps:0})
 check(cfg().responsePolicy.maxAttemptsPerItem===2&&cfg().responsePolicy.maxHelpDeliveries===0,'Acepta dos intentos y cero pistas',cfg().responsePolicy)
 await policy({attempts:20,recommend:10,helps:3})
 const p=cfg().responsePolicy
 check(p.maxAttemptsPerItem===20&&p.maxHelpDeliveries===3&&p.recommendHelpAfterAttempts===10,'Acepta veinte intentos con recomendación al décimo y tres pistas',p)
})
test(224,'Heredar o sobrescribir intentos por pregunta',async()=>{
 await policy({attempts:9});act('crItemAttempts',at);await submit({attemptMode:'CUSTOM',attempts:4})
 check(item().responsePolicyOverride.maxAttemptsPerItem===4&&cfg().responsePolicy.maxAttemptsPerItem===9,'Se conserva el límite global y se aplica uno local',item().responsePolicyOverride)
 act('crItemAttempts',at);await submit({attemptMode:'INHERIT'})
 check(!item().responsePolicyOverride,'Heredar elimina el ajuste local')
})
test(225,'Alternar comportamiento al agotar pistas y contexto evaluable',async()=>{
 for(const [afterHelpLimit,context] of [['KEEP_REVISING','LATEST_ONLY'],['REVIEW_AND_CONTINUE','CUMULATIVE']]){
 await policy({afterHelpLimit,context})
 check(cfg().responsePolicy.afterHelpLimit===afterHelpLimit&&cfg().responsePolicy.evidenceMode===context,'Guardó '+afterHelpLimit+' y '+context,cfg().responsePolicy)
 }
})
})()
