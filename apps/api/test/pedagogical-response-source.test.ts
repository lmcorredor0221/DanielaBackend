import test from 'node:test';
import assert from 'node:assert/strict';
import {processQuestionResponse,generateQuestionHelp} from '../src/application/question-pedagogy.ts';
import {verifyItemAssessment,itemResponseFormat} from '../src/application/workshop-item-assessment.ts';
import {initialHelpCycleState} from '../../../packages/domain/src/runtime/help-cycle.ts';
const spec:any={version:2,responseType:'CHOICE_WITH_REASON',evidencePolicy:'PARAPHRASE_ALLOWED',options:['A','B'],requirements:[
 {id:'choice',label:'La elección',criterionId:'c',description:'Selecciona A',kind:'CHOICE',hints:['Revisa la opción respaldada.']},
 {id:'support',label:'El respaldo',criterionId:'c',description:'Justifica con el testimonio',kind:'EVIDENCE',hints:['Busca el testimonio que respalda tu elección.']}
]};
const base:any={pool:{},tenantId:'fixture',userId:'teacher',sessionId:'preview',subjectId:'subject',workshopId:'draft',versionNumber:1,title:'Prueba',
 item:{id:'q',question:'Elige A o B y justifica.',expectedSolution:'PRIVATE_SOLUTION',curriculum:{criterionIds:['c']},assessmentSpec:spec},studentMessage:'A',hintsUsed:0,attempts:1,
 config:{evalMode:'Automática',knowledgeMode:'AI_ONLY',minConfidence:75,responsePolicy:{version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,evidenceMode:'CUMULATIVE'}}};
function ports(requirements:any[],relevance='RELEVANT',requests:any[]=[]) {return {dispatch:async(request:any)=>{requests.push(request);return {status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({relevance,confidence:95,requirements})}} as any;}};}
const part=[{id:'choice',status:'MET',evidence:[{turn:1,quote:'A'}]},{id:'support',status:'MISSING',evidence:[]}];
test('A is grounded and partial; follow-up completes same item with no new hint',async()=>{
 const first=await processQuestionResponse({...base,state:initialHelpCycleState()},ports(part));
 assert.equal(first.verdict.status,'PARTIAL');assert.equal(first.state.status,'AWAITING_REVISION');assert.equal(first.state.cycleIndex,0);
 assert.match(first.reply,/Ya lograste/);assert.match(first.reply,/El respaldo/);assert.doesNotMatch(first.reply,/PRIVATE_SOLUTION/);
 const requests:any[]=[];
 const second=await processQuestionResponse({...base,state:first.state,attempts:2,studentMessage:'Lo dijo en su testimonio.',previousResponses:['A']},ports([
   part[0],{id:'support',status:'MET',evidence:[{turn:2,quote:'Lo dijo en su testimonio.'}]}],'RELEVANT',requests));
 assert.equal(second.state.status,'CORRECT');assert.equal(second.state.cycleIndex,0);assert.equal(second.interventionType,'confirm_independent');
 assert.match(requests[0].input.prompt,/studentTurns/);assert.match(requests[0].input.prompt,/"turn":1,"text":"A"/);
});
test('an identical cumulative response reuses its verified diagnosis without another model call',async()=>{
 const first=await processQuestionResponse({...base,state:initialHelpCycleState()},ports(part));
 let calls=0;
 const reused=await processQuestionResponse({...base,state:first.state,attempts:2,previousResponses:['A'],
  previousDiagnosis:first.verdict.diagnosis,previousVerification:first.verification}, {dispatch:async()=>{calls++;throw new Error('Identical answer should reuse the verified result');}});
 assert.equal(calls,0);
 assert.equal(reused.verdict.status,'PARTIAL');
 assert.equal(reused.state.status,'AWAITING_REVISION');
 assert.deepEqual(reused.verification.diagnosis,first.verification.diagnosis);
 assert.equal((reused.verification.details as any).identicalResponseReused,true);
});
test('relevant paraphrases always reach semantic extraction; no lexical veto',async()=>{
 const requests:any[]=[];
 const result=await verifyItemAssessment({...base,studentMessage:'El horario de llegada.'},ports([
 {id:'choice',status:'PARTIAL',evidence:[{turn:1,quote:'El horario de llegada.'}]},part[1]],'RELEVANT',requests));
 assert.equal(requests.length,1);assert.equal(result.status,'PARTIAL');
});
test('segment references preserve original wording across similar cumulative answers',async()=>{
 const first='A\nDice: entre tres a cinco días.',last='Respaldo: entre tres y cinco días.';
 const result=await verifyItemAssessment({...base,studentMessage:last,previousResponses:[first]},ports([
  {id:'choice',status:'MET',evidence:[{segmentId:'turn_1_line_1_part_1'}]},
  {id:'support',status:'MET',evidence:[{segmentId:'turn_2_line_1_part_1'}]}]));
 assert.equal(result.status,'CORRECT');
 assert.equal((result.verification as any).extraction.requirements[1].evidence[0].quote,last);
 assert.equal((result.verification as any).extraction.requirements[1].evidence[0].turn,2);
 await assert.rejects(verifyItemAssessment(base,ports([{id:'choice',status:'MET',evidence:[{segmentId:'teacher_solution'}]},part[1]])),(e:any)=>e.code==='EVALUATION_EVIDENCE_INVALID');
});
test('evidence segmentation preserves ranges and negations joined by conjunctions',async()=>{
 const answer='La demora es de tres y hasta cinco días, pero el sistema no confirma la fecha.';
 let prompt='';
 await verifyItemAssessment({...base,studentMessage:answer}, {dispatch:async(request:any)=>{
  prompt=request.input.prompt;
  return {status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({relevance:'RELEVANT',confidence:99,
   requirements:[{id:'choice',status:'MET',evidence:[{segmentId:'turn_1_line_1_part_1'}]},part[1]]})}} as any;
 }});
 assert.ok(prompt.includes('La demora es de tres y hasta cinco días, pero el sistema no confirma la fecha.'));
});
test('a short authorized choice remains grounded inside a longer explanation',async()=>{
 const answer='A, porque así lo dice su testimonio.';
 const result=await verifyItemAssessment({...base,studentMessage:answer},ports([part[0],
  {id:'support',status:'MET',evidence:[{turn:1,quote:'porque así lo dice su testimonio.'}]}]));
 assert.equal(result.status,'CORRECT');
 await assert.rejects(verifyItemAssessment({...base,studentMessage:'casa'},ports([part[0],part[1]])),(e:any)=>e.code==='EVALUATION_EVIDENCE_INVALID');
});
test('untrusted quotations from solution, hints, another turn or fabricated text fail reversibly',async()=>{
 for(const evidence of [[{turn:1,quote:'PRIVATE_SOLUTION'}],[{turn:2,quote:'A'}],[{turn:1,quote:'texto inventado'}]]) {
   await assert.rejects(verifyItemAssessment(base,ports([{...part[0],evidence},part[1]])),(e:any)=>e.code==='EVALUATION_EVIDENCE_INVALID');
 }
});
test('missing, duplicated, extra requirements and malformed extraction cannot advance',async()=>{
 for(const rows of [[part[0]],[part[0],part[0]],[part[0],{...part[1],id:'unknown'}]])
  await assert.rejects(verifyItemAssessment(base,ports(rows)),(e:any)=>e.code==='EVALUATION_REQUIREMENTS_INVALID');
});
test('one technical extraction recovery preserves the same learner attempt and evidence',async()=>{
 let calls=0;
 const result=await processQuestionResponse({...base,state:initialHelpCycleState()},{dispatch:async()=>{
  calls++;
  return {status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({relevance:'RELEVANT',confidence:95,
   requirements:calls===1?[{...part[0],evidence:[{turn:1,quote:'inventado'}]},part[1]]:part})}} as any;
 }});
 assert.equal(calls,2);assert.equal(result.verdict.status,'PARTIAL');assert.equal(result.state.cycleIndex,0);
 assert.equal((result.verdict.verification as any).forensicAudit.extractionAttempts,2);
});
test('a supported misconception is diagnosed despite an inconsistent off-topic label',async()=>{
 const answer='B es correcta porque lo afirmó.';
 const result=await verifyItemAssessment({...base,studentMessage:answer},ports([
 {id:'choice',status:'MISCONCEPTION',evidence:[{turn:1,quote:answer}]},part[1]],'OFF_TOPIC'));
 assert.equal(result.status,'INCORRECT');assert.deepEqual(result.diagnosis.misconceptionRequirementIds,['choice']);
 assert.match(result.feedback,/Centrémonos en: La elección\. Revisa ese elemento con el caso/);
 assert.doesNotMatch(result.feedback,/PRIVATE_SOLUTION/);
});
test('context stays item-scoped and clarification names the missing relation without leaking the reference',async()=>{
 const requests:any[]=[];
 const result=await verifyItemAssessment({...base,phaseContext:{name:'Fase',items:[{expectedSolution:'OTHER_ITEM_SECRET'}]}},ports([
  part[0],{...part[1],gap:'CONNECTION'}],'RELEVANT',requests));
 assert.doesNotMatch(requests[0].input.prompt,/OTHER_ITEM_SECRET/);
 assert.match(result.feedback,/Cómo conecta (ese dato|esa evidencia)/);assert.doesNotMatch(result.feedback,/PRIVATE_SOLUTION/);
 assert.equal(result.diagnosis?.requirements[1].gap,'CONNECTION');
});
test('help targets the missing requirement and preserves achieved work',async()=>{
 const first=await processQuestionResponse({...base,state:initialHelpCycleState()},ports(part));let captured:any;
 await generateQuestionHelp({respond:async(input:any)=>{captured=input;return {reply:'Ayuda',generatedBy:'teacher'};},reviewHelp:async()=>({approved:true,issues:[]})} as any,
 {...base,config:{...base.config,knowledgeSourceIds:['guide','reference','case'],knowledgeSourceRoles:{guide:'AUTHORING_GUIDANCE',reference:'PRIVATE_REFERENCE',case:'CASE'}},state:first.state,verification:first.verification,previousResponses:['A'],deliveredHelps:[]});
 assert.match(captured.teacherHint,/testimonio/);assert.deepEqual(captured.verifiedFeedback.achieved,['La elección']);
 assert.equal(captured.verifiedFeedback.focus,'El respaldo');assert.doesNotMatch(JSON.stringify(captured),/PRIVATE_SOLUTION/);
 assert.deepEqual(captured.config.knowledgeSourceIds,['case']);
});
test('pedagogical review regenerates a misleading hint without exposing private rules to generation',async()=>{
 const first=await processQuestionResponse({...base,state:initialHelpCycleState()},ports(part));
 const generated:any[]=[],reviews:any[]=[];
 const runtime:any={respond:async(c:any)=>{generated.push(c);return {reply:generated.length===1?'Misleading hint':'Useful guidance',generatedBy:'llm'};},
  reviewHelp:async(c:any,d:any)=>{reviews.push(d);return {approved:reviews.length>1,issues:reviews.length===1?['CONTRADICTS_ACCEPTANCE']:[]};}};
 const result=await generateQuestionHelp(runtime,{...base,state:first.state,verification:first.verification,previousResponses:['A']});
 assert.equal(generated.length,2);assert.deepEqual(generated[1].pedagogyCorrections,['CONTRADICTS_ACCEPTANCE']);
 assert.doesNotMatch(JSON.stringify(generated),/PRIVATE_SOLUTION/);assert.equal(reviews[0].item.expectedSolution,'PRIVATE_SOLUTION');
 assert.equal(result.reply,'Useful guidance');assert.equal(result.qualityReview?.approved,true);assert.equal(first.state.cycleIndex,0);
});
test('HYBRID can use a reviewed authored hint, with explicit provenance, after two rejected generations',async()=>{
 let count=0;
 const runtime:any={respond:async()=>({reply:'Unhelpful hint',generatedBy:'llm'}),reviewHelp:async()=>({approved:++count===3,issues:count<3?['UNHELPFUL']:[]})};
 const result=await generateQuestionHelp(runtime,{...base,config:{...base.config,hintGenerationMode:'HYBRID'},state:initialHelpCycleState()});
 assert.equal(result.generatedBy,'teacher');assert.equal(result.providerCallMade,true);assert.equal(result.qualityReview?.fallback,true);assert.equal(count,2);
 assert.equal(result.qualityReview?.reviewer,'AUTHORED_RULES');assert.equal(result.qualityReview?.llmApproved,false);
});
test('format examples only use labels and placeholders, no answers or provider calls',()=>{
 assert.equal(itemResponseFormat({...spec,responseFormat:{rows:['Dice','Hace'],columns:['Respuesta']}}),
 'Dice: Respuesta: [tu respuesta]\nHace: Respuesta: [tu respuesta]');
 assert.equal(itemResponseFormat(undefined),undefined);
});
test('design documents are excluded from evaluation retrieval',async()=>{
 let retrievals=0;
 const input={...base,config:{...base.config,knowledgeMode:'HYBRID',knowledgeSourceIds:['guide'],knowledgeSourceRoles:{guide:'AUTHORING_GUIDANCE'}}};
 await verifyItemAssessment(input,{...ports(part),retrieve:async()=>{retrievals++;throw new Error('Must not retrieve');}});
 assert.equal(retrievals,0);
 const strict=await verifyItemAssessment({...input,config:{...input.config,knowledgeMode:'STRICT_DOCS'}},{dispatch:async()=>{throw new Error('Must not dispatch');}});
 assert.equal(strict.status,'REVIEW_REQUIRED');assert.deepEqual(strict.reasons,['DOCUMENT_CONTEXT_MISSING']);
});
