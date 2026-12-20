import test from 'node:test';
import assert from 'node:assert/strict';
import {upgradeItemAssessmentSpec,resolvePedagogicalAssessment,ItemAssessmentSpecSchema} from '@plataforma/contracts';
import {generateQuestionHelp} from '../dist/application/question-pedagogy.js';
import {verifyItemAssessment} from '../dist/application/workshop-item-assessment.js';
import {verifyWorkshopAnswer} from '../dist/application/workshop-answer-verifier.js';
import {workshopMessage} from '@plataforma/contracts';
import {initialHelpCycleState} from '@plataforma/domain';
import {PromptCompiler} from '../../../packages/agents/dist/authoring/prompt-compiler.js';

const hint=(id,level,text,status='REVIEWED')=>({id,level,strategy:'GUIDED_QUESTION',text,status});
const spec={version:3,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements:[
 {id:'req-a',criterionId:'crit-a',label:'Primera idea',description:'Comprueba la primera idea.',rules:[{id:'rule-a',text:'Admite una explicación equivalente con fundamento.'}],behavior:{evidenceReuse:'REQUIRE_DISTINCT'},supportGuidance:'Guía específica para la primera idea.',supportHints:[hint('hint-a1',1,'¿Qué dato ayuda a explicar tu primera idea?'),hint('hint-a2',2,'¿Qué relación observas entre tu idea y un dato del caso?'),hint('hint-a3',3,'Añade un dato y explica qué significa para tu interpretación.','DRAFT')]},
 {id:'req-b',criterionId:'crit-a',label:'Segunda idea',description:'Comprueba la segunda idea.',rules:[{id:'rule-b',text:'Acepta una paráfrasis fundamentada de la segunda idea.'}],behavior:{},supportGuidance:'Guía específica para la segunda idea.',supportHints:[]}
],rules:[{id:'item-rule',text:'Considera la evidencia proporcionada en el mismo ejercicio.'}],behavior:{inference:'SUPPORTED'},supportGuidance:'Guía general del ejercicio.',supportHints:[hint('item-hint-1',1,'¿Qué parte de la consigna quieres revisar?')]};

test('v2 adapter preserves authored acceptance text and hint content with deterministic bounded ids',()=>{
 const legacy={version:2,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements:[
  {id:'r'.repeat(64),criterionId:'crit-a',label:'Respuesta',description:'Acepta una explicación equivalente.',hints:['Piensa qué dato del caso respalda tu idea.']}
 ]};
 const first=upgradeItemAssessmentSpec(legacy,['Revisa la información que ofrece el caso.']);
 const second=upgradeItemAssessmentSpec(legacy,['Revisa la información que ofrece el caso.']);
 assert.equal(first.requirements[0].rules[0].text,legacy.requirements[0].description);
 assert.equal(first.requirements[0].supportHints[0].text,legacy.requirements[0].hints[0]);
 assert.deepEqual(first,second);
 assert.ok(first.requirements[0].rules[0].id.length<=64);
 assert.ok(first.requirements[0].supportHints[0].id.length<=64);
 assert.equal(first.requirements[0].supportHints[0].status,'REVIEWED');
});

test('effective behavior and rules inherit in order and remain requirement scoped',()=>{
 const config={assessmentDefaults:{behavior:{inference:'EXPLICIT_ONLY',evidencePlacement:'SEPARATE_REQUIRED'},rules:[{id:'default-rule',text:'Usa sólo material pertinente a la consigna.'}]}};
 const item={assessmentSpec:spec};
 const a=resolvePedagogicalAssessment(config,item,'req-a');
 const b=resolvePedagogicalAssessment(config,item,'req-b');
 assert.equal(a.settings.inference,'SUPPORTED');
 assert.equal(a.settings.evidencePlacement,'SEPARATE_REQUIRED');
 assert.equal(a.settings.evidenceReuse,'REQUIRE_DISTINCT');
 assert.deepEqual(a.rules.map(rule=>rule.id),['default-rule','item-rule','rule-a']);
 assert.deepEqual(b.rules.map(rule=>rule.id),['default-rule','item-rule','rule-b']);
 assert.equal(a.supportHints[0].id,'hint-a1');
});

test('hint selector delivers reviewed hints for the pending requirement once and in configured order',async()=>{
 const studentInput={pool:{},tenantId:'t',userId:'teacher',sessionId:'preview',subjectId:'subject',workshopId:'draft',versionNumber:1,title:'Taller genérico',
  item:{id:'item-a',question:'Explica tu idea con el caso.',curriculum:{criterionIds:['crit-a']},assessmentSpec:spec},
  config:{responsePolicy:{version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,evidenceMode:'CUMULATIVE'},hintGenerationMode:'TEACHER',
   assessmentDefaults:{behavior:{inference:'SUPPORTED'}}},state:initialHelpCycleState(),attempts:1,previousResponses:['Tengo una idea.'],deliveredHelps:[],
  verification:{status:'PARTIAL',reasons:[],diagnosis:{requirements:[{id:'req-a',label:'Primera idea',status:'PARTIAL'},{id:'req-b',label:'Segunda idea',status:'MET'}]}}};
 const received=[];const runtime={respond:async context=>{received.push(context);return {reply:context.teacherHint,generatedBy:'teacher',sourceIds:[],referencedSources:[]};},reviewHelp:async()=>({approved:true,issues:[]})};
 const first=await generateQuestionHelp(runtime,studentInput);
 assert.equal(first.hintSelection.hintId,'hint-a1');assert.equal(first.hintSelection.requirementId,'req-a');
 assert.equal(first.generatedBy,'teacher');assert.equal(first.providerCallMade,false);
 assert.match(first.reply,/¿Qué dato ayuda a explicar tu primera idea\?/);
 assert.equal(received.length,0,'Las pistas revisadas en modo TEACHER se entregan desde configuración sin llamar al proveedor.');
 const second=await generateQuestionHelp(runtime,{...studentInput,state:{...studentInput.state,cycleIndex:1},deliveredHintIds:['hint-a1'],deliveredHelps:[first.reply]});
 assert.equal(second.hintSelection.hintId,'hint-a2');
 assert.doesNotMatch(JSON.stringify(second),/hint-a3|Añade un dato/);
 assert.equal(received.length,0);
});

test('HYBRID keeps the help cycle usable when the separate reviewer truncates, without regenerating the hint',async()=>{
 const studentInput={pool:{},tenantId:'t',userId:'teacher',sessionId:'preview',subjectId:'subject',workshopId:'draft',versionNumber:1,title:'Taller genérico',
  item:{id:'item-a',question:'Explica tu idea con el caso.',curriculum:{criterionIds:['crit-a']},assessmentSpec:spec},
  config:{responsePolicy:{version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,evidenceMode:'CUMULATIVE'},hintGenerationMode:'HYBRID',
   assessmentDefaults:{behavior:{inference:'SUPPORTED'}}},state:initialHelpCycleState(),attempts:1,previousResponses:['Tengo una idea.'],deliveredHelps:[],
  verification:{status:'PARTIAL',reasons:[],diagnosis:{requirements:[{id:'req-a',label:'Primera idea',status:'PARTIAL'},{id:'req-b',label:'Segunda idea',status:'MET'}]}}};
 let generated=0,reviewed=0;
 const runtime={respond:async()=>{generated++;return {reply:'La propuesta del modelo que el revisor no alcanzó a validar.',generatedBy:'llm'};},
  reviewHelp:async()=>{reviewed++;throw Object.assign(new Error('truncated'),{code:'AI_OUTPUT_TRUNCATED'});}};
 const result=await generateQuestionHelp(runtime,studentInput);
 assert.equal(generated,1,'Un fallo de revisión no vuelve a generar una pista ni consume tokens adicionales.');
 assert.equal(reviewed,1);
 assert.equal(result.generatedBy,'teacher');
 assert.equal(result.reply,'Ya lograste: Segunda idea. Puedes continuar con el siguiente paso.\n\n¿Qué dato ayuda a explicar tu primera idea?');
 assert.equal(result.qualityReview?.fallback,true);
 assert.equal(result.qualityReview?.reviewer,'AUTHORED_RULES');
 assert.equal(result.qualityReview?.llmApproved,false);
 assert.equal(result.hintSelection.hintId,'hint-a1');
});

const policyInput=(item,studentMessage)=>({pool:{},tenantId:'t',userId:'teacher',sessionId:'policy-test',subjectId:'subject',workshopId:'draft',versionNumber:1,title:'Parámetros',
 config:{evalMode:'Automática',knowledgeMode:'AI_ONLY',minConfidence:75,responsePolicy:{version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,evidenceMode:'CUMULATIVE'}},
 item,studentMessage,attempts:1,hintsUsed:0,previousResponses:[]});
async function assertModelMet(input,chooseSegments=()=>[0]){
 let observed;
 const result=await verifyItemAssessment(input,{dispatch:async request=>{
  const prompt=JSON.parse(request.input.prompt);observed=prompt;
  return {status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({relevance:'RELEVANT',confidence:99,requirements:prompt.item.requirements.map((entry,index)=>({
   id:entry.id,status:'MET',gap:'NONE',evidence:chooseSegments(index,prompt).map(i=>({segmentId:prompt.evidenceSegments[i]?.id||prompt.evidenceSegments[0].id}))}))})}};
  }});
 return {result,observed};
}
const configuredSpec=(requirements,behavior={})=>({version:3,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements,behavior,rules:[],supportHints:[]});
const criterion=(id,label,kind='CONTENT',behavior={})=>({id,criterionId:'criterion',label,description:`Evalúa ${label.toLowerCase()} con los datos de la pregunta.`,kind,rules:[],behavior,supportHints:[]});

test('literal, ausencia explícita y cantidad mínima de evidencia are enforced after semantic extraction',async()=>{
 const literal=policyInput({id:'literal',question:'¿Qué ocurrió el martes?',scenario:'El martes se recogieron 30 toneladas de residuos.',curriculum:{criterionIds:['criterion']},assessmentSpec:configuredSpec([criterion('fact','El hecho')],{evidencePolicy:'LITERAL_REQUIRED'})},
  'El martes juntaron treinta toneladas de desechos.');
 const strictLiteral=await assertModelMet(literal);
 assert.equal(strictLiteral.result.status,'PARTIAL');assert.ok(strictLiteral.result.verification.forensicAudit.policyAdjustments.some(x=>x.code==='LITERAL_EVIDENCE_REQUIRED'));
 const absence=policyInput({id:'absence',question:'¿Qué se informó el miércoles?',scenario:'El registro menciona lunes y martes, pero no incluye el miércoles.',curriculum:{criterionIds:['criterion']},assessmentSpec:configuredSpec([criterion('absence','Ausencia')],{allowExplicitAbsence:false})},
  'El registro no menciona el miércoles.');
 const strictAbsence=await assertModelMet(absence);assert.equal(strictAbsence.result.status,'PARTIAL');
 assert.ok(strictAbsence.result.verification.forensicAudit.policyAdjustments.some(x=>x.code==='EXPLICIT_ABSENCE_NOT_ACCEPTED'));
 const mixedAbsence=policyInput({id:'mixed-absence',question:'¿Qué valor informó el registro para el lunes?',
  scenario:'El registro informa 4 unidades el lunes y no incluye información del miércoles.',curriculum:{criterionIds:['criterion']},
  assessmentSpec:configuredSpec([criterion('monday','El valor del lunes')],{allowExplicitAbsence:false})},
  'El registro no menciona el miércoles, pero el lunes reporta 4 unidades.');
 const validWithUnknown=await assertModelMet(mixedAbsence);
 assert.equal(validWithUnknown.result.status,'CORRECT');
 assert.deepEqual(validWithUnknown.result.verification.forensicAudit.policyAdjustments,[]);
 const multiple=policyInput({id:'minimum',question:'¿Qué patrón aparece?',scenario:'El registro muestra tres valores.',curriculum:{criterionIds:['criterion']},assessmentSpec:configuredSpec([criterion('trend','La tendencia')],{minimumDistinctEvidence:2})},
  'Los registros fueron 4.\nLuego, 5.\nFinalmente, 6.');
 const insufficient=await assertModelMet(multiple);assert.ok(insufficient.observed.evidenceSegments.length>=3);
 assert.equal(insufficient.result.status,'PARTIAL');assert.ok(insufficient.result.verification.forensicAudit.policyAdjustments.some(x=>x.code==='MINIMUM_DISTINCT_EVIDENCE_NOT_MET'));
 const sufficient=await assertModelMet(multiple,(index,prompt)=>[0,1]);
 assert.equal(sufficient.result.status,'CORRECT');
});

for(const [language,statement,hedge] of [
 ['es','El coste aumenta','Probablemente'],['en','Costs are increasing','Likely'],
 ['fr','Les coûts augmentent','Probablement'],['pt','Os custos aumentam','Provavelmente']
])test('R9 distingue inferencia de evidencia explícita en '+language,async()=>{
 const data=policyInput({id:'cost',question:'Cost?',scenario:statement,curriculum:{criterionIds:['criterion']},
   assessmentSpec:configuredSpec([criterion('fact','Cost')],{inference:'EXPLICIT_ONLY'})},statement);
 data.config.language=language;
 assert.equal((await assertModelMet(data)).result.status,'CORRECT');
 data.studentMessage=hedge+' '+statement;
 const {result}=await assertModelMet(data);
 assert.equal(result.status,'PARTIAL');
 assert.ok(result.verification.forensicAudit.policyAdjustments.some(r=>r.code==='INFERENCE_NOT_EXPLICIT'));
});
test('R9 una extracción optimista no puede aprobar un resultado matemático falso ni felicitar al estudiante',async()=>{
 const components=['RESULT','PROCESS'].map((mathRole,n)=>({
   id:'c'+n,label:mathRole,mathRole,criterionId:'criterion',weightBps:5000,requirementIds:['r'+n],defaultPartialLevelId:'half',
   levels:['none','half','full'].map((id,i)=>({id,achievementBps:i*5000,label:id,descriptor:mathRole+' achievement '+id}))
 }));
 const spec=ItemAssessmentSpecSchema.parse({...configuredSpec([criterion('r0','Result'),criterion('r1','Method')]),
   version:4,componentScoring:{version:1,components}});
 for(const language of ['es','en','fr','pt'])for(const hasMethod of [false,true]){
   const data=policyInput({id:'math',question:'2 + 2 = ?',mathVerification:{kind:'NUMERIC',expectedExpression:'4'},
     semanticVerificationRequired:true,assessmentSpec:spec,curriculum:{criterionIds:['criterion']}},'5');
   data.config.language=language;
   if(hasMethod)data.previousResponses=['2 + 2'];
   const out=await verifyWorkshopAnswer(data,{dispatch:async request=>{
     const {evidenceSegments:segments}=JSON.parse(request.input.prompt);
     const claim=n=>n===0||hasMethod;
     const evidence=n=>claim(n)?[{segmentId:(n===0?segments.at(-1):segments[0]).id}]:[];
     return {status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({
       relevance:'RELEVANT',confidence:99,
       requirements:components.map((_,n)=>({id:'r'+n,status:claim(n)?'MET':'MISSING',evidence:evidence(n)})),
       components:components.map((c,n)=>({id:c.id,levelId:claim(n)?'full':'none',evidence:evidence(n)}))
     })}};
   }});
   assert.equal(out.status,hasMethod?'PARTIAL':'INCORRECT');
   assert.equal(out.feedback,workshopMessage(language,hasMethod?'mathResultPartial':'genericIncorrect'));
   assert.ok(!out.diagnosis.satisfiedRequirementIds.includes('r0'));
   assert.deepEqual(out.diagnosis.misconceptionRequirementIds,['r0']);
   assert.deepEqual(out.diagnosis.componentLevels.map(c=>c.achievementBps),[0,hasMethod?10000:0]);
 }
});
test('distinct evidence and separate placement prevent reuse of one answer fragment',async()=>{
 const requirements=[criterion('claim','La conclusión'),criterion('evidence','El sustento','EVIDENCE')];
 const answer='El martes hubo más recolección porque el registro muestra 30 toneladas.';
 const reused=policyInput({id:'reuse',question:'Compara el martes y sustenta tu conclusión.',scenario:'Lunes: 24 toneladas; martes: 30 toneladas.',curriculum:{criterionIds:['criterion']},
  assessmentSpec:configuredSpec(requirements,{evidenceReuse:'REQUIRE_DISTINCT'})},answer);
 const distinct=await assertModelMet(reused,()=>[0]);
 assert.equal(distinct.result.status,'PARTIAL');assert.ok(distinct.result.verification.forensicAudit.policyAdjustments.some(x=>x.code==='EVIDENCE_REUSED_ACROSS_REQUIREMENTS'));
 const separate=policyInput({id:'placement',question:'Escribe la conclusión y el sustento por separado.',scenario:'Lunes: 24 toneladas; martes: 30 toneladas.',curriculum:{criterionIds:['criterion']},
  assessmentSpec:configuredSpec(requirements,{evidencePlacement:'SEPARATE_REQUIRED'})},answer);
 const sameFragment=await assertModelMet(separate,()=>[0]);
 assert.equal(sameFragment.result.status,'PARTIAL');assert.ok(sameFragment.result.verification.forensicAudit.policyAdjustments.some(x=>x.code==='EVIDENCE_NOT_SEPARATE_FROM_CLAIM'));
 const separatedAnswer=policyInput({...separate.item,assessmentSpec:configuredSpec(requirements,{evidencePlacement:'SEPARATE_REQUIRED'})},
  'El martes hubo más recolección.\nDato: el registro muestra 30 toneladas.');
 const separateFragments=await assertModelMet(separatedAnswer,(index,prompt)=>index===0?[0]:[1]);
 assert.equal(separateFragments.result.status,'CORRECT');
});

test('inference setting is resolved into the evaluator input for the selected requirement',async()=>{
 const item={id:'inference',question:'¿Qué conclusión se obtiene?',scenario:'La medición subió de 4 a 6.',curriculum:{criterionIds:['criterion']},
  assessmentSpec:configuredSpec([criterion('conclusion','La conclusión')],{inference:'EXPLICIT_ONLY'})};
 const result=await assertModelMet(policyInput(item,'La medición aumentó.'));
 const effective=result.observed.item.requirements[0].policy.settings;
 assert.equal(effective.inference,'EXPLICIT_ONLY');
 const inferred=await assertModelMet(policyInput(item,'Los datos sugieren que la medición va a seguir aumentando.'));
 assert.equal(inferred.result.status,'PARTIAL');assert.ok(inferred.result.verification.forensicAudit.policyAdjustments.some(x=>x.code==='INFERENCE_NOT_EXPLICIT'));
 const supportedItem={...item,assessmentSpec:configuredSpec([criterion('conclusion','La conclusión')],{inference:'SUPPORTED'})};
 const supported=await assertModelMet(policyInput(supportedItem,'Los datos sugieren que la medición va a seguir aumentando.'));
 assert.equal(supported.result.status,'CORRECT');
});

test('absence and inference policy only inspect the evidence assigned to that requirement',async()=>{
 const item={id:'scoped',question:'Indica el hecho y qué información falta.',scenario:'El registro informa 30 unidades, pero no incluye la temperatura.',
  curriculum:{criterionIds:['criterion']},assessmentSpec:configuredSpec([
   criterion('reported','Dato informado','CONTENT',{allowExplicitAbsence:false}),
   criterion('missing','Dato ausente','CONTENT',{allowExplicitAbsence:true})
  ])};
 const result=await assertModelMet(policyInput(item,'El registro informa 30 unidades.\nNo hay información sobre la temperatura.'),(index)=>[index]);
 assert.equal(result.result.status,'CORRECT');
 assert.deepEqual(result.result.diagnosis.requirements.map(row=>row.status),['MET','MET']);
 assert.deepEqual(result.result.verification.forensicAudit.policyAdjustments,[]);
});

test('six configured evidence fragments are extractable and a question support plan is validated',async()=>{
 const item={id:'six-evidence',question:'Identifica seis datos.',scenario:'El registro contiene seis filas.',curriculum:{criterionIds:['criterion']},
  assessmentSpec:configuredSpec([criterion('six','Los seis datos','CONTENT',{minimumDistinctEvidence:6})])};
 const answer=['Dato uno.','Dato dos.','Dato tres.','Dato cuatro.','Dato cinco.','Dato seis.'].join('\n');
 const result=await assertModelMet(policyInput(item,answer),()=>[0,1,2,3,4,5]);
 assert.equal(result.result.status,'CORRECT');
 const withSupport={...spec,supportPlan:{type:'TABLE',trigger:'ON_REQUEST',rows:['Hecho'],columns:['Dato','Interpretación'],reviewed:true}};
 assert.equal(ItemAssessmentSpecSchema.safeParse(withSupport).success,true);
 assert.equal(ItemAssessmentSpecSchema.safeParse({...withSupport,supportPlan:{...withSupport.supportPlan,columns:[]}}).success,false);
});

test('authoring generation prompt carries only the selected curriculum focus',()=>{
 const prompt=PromptCompiler.compileSelectiveGenerationPrompt({scope:'PHASES',context:{institutionName:'Demo',subjectName:'Diseño',gradeLevel:'Semestre 2',
  competencies:[{id:'comp-a',name:'Escucha activa'},{id:'comp-b',name:'Programación'}],
  curriculum:{learningObjectives:[{id:'obj-a',competencyIds:['comp-a'],conceptIds:['concept-a'],text:'Analizar necesidades'}],concepts:[{id:'concept-a',competencyIds:['comp-a'],name:'Empatía',description:'Perspectiva de usuario'}],curriculumCriteria:[{id:'crit-a',competencyIds:['comp-a'],objectiveIds:['obj-a'],conceptIds:['concept-a'],contextConceptIds:[],text:'Sustenta decisiones'}]},
  tutorRules:[],knowledgeSources:[],sourceExcerpts:[]},
  currentConfig:{title:'Diseño centrado en personas',objective:'Comprender necesidades',curriculumFocus:{competencyIds:['comp-a'],learningObjectiveIds:['obj-a'],conceptIds:['concept-a'],curriculumCriterionIds:['crit-a']}},instruction:'Redacta con progresión.'});
 assert.match(prompt.systemPrompt,/Escucha activa/);assert.doesNotMatch(prompt.systemPrompt,/Programación/);
 const compiled=prompt.systemPrompt+'\n'+prompt.userPrompt;
 assert.match(compiled,/Analizar necesidades/);assert.match(compiled,/Empatía/);assert.match(compiled,/Sustenta decisiones/);
});
