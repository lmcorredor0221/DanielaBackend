import test from 'node:test';
import assert from 'node:assert/strict';
import {buildQuestionEvaluationSnapshot} from '../src/application/evaluation/evidence-context.ts';
import {scoreQuestionComponents} from '../../../packages/domain/src/assessment/question-component-scoring.ts';
import {scoreQuestion} from '../../../packages/domain/src/assessment/question-scoring.ts';

const policy:any={schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,7000,5000,2500],helpPenaltyBasis:'HIGHEST_LEVEL',scaleMax:5,decimals:2,
 rounding:'HALF_UP',allowAutomaticEvaluation:true,allowAutomaticPublication:false,minConfidence:80,delegation:{helpFactors:true,minFactorBps:1,maxFactorBps:10000,minConfidence:true}};
const spec:any={version:4,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements:[
 {id:'r1',criterionId:'criterion',label:'Decisión',description:'Explica una decisión sustentada.',kind:'CONTENT',rules:[],behavior:{},supportHints:[]},
 {id:'r2',criterionId:'criterion',label:'Evidencia',description:'Conecta la evidencia.',kind:'EVIDENCE',rules:[],behavior:{},supportHints:[]}],rules:[],behavior:{},supportHints:[],
 componentScoring:{version:1,components:[
  {id:'c1',label:'Decisión',criterionId:'criterion',weightBps:7000,requirementIds:['r1'],levels:[{id:'none',achievementBps:0,label:'Pendiente',descriptor:'No existe evidencia suficiente para acreditar este componente.'},
   {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'Hay una idea relevante, pero falta completarla o fundamentarla.'},
   {id:'full',achievementBps:10000,label:'Logrado',descriptor:'La decisión está fundamentada con evidencia del caso.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'},
  {id:'c2',label:'Evidencia',criterionId:'criterion',weightBps:3000,requirementIds:['r2'],levels:[{id:'none',achievementBps:0,label:'Pendiente',descriptor:'No hay evidencia que conecte el caso y la respuesta.'},
   {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'Menciona evidencia, pero falta explicar su relación.'},
   {id:'full',achievementBps:10000,label:'Logrado',descriptor:'Explica de forma clara cómo la evidencia respalda la respuesta.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'}]}};
const verification:any={diagnosis:{componentLevels:[{componentId:'c1',levelId:'full',achievementBps:10000},{componentId:'c2',levelId:'partial',achievementBps:5000}]},
 details:{extraction:{components:[{id:'c1',evidence:[{turn:1}]},{id:'c2',evidence:[{turn:1}]}]}}};

test('published score snapshot deterministically replays component-level teacher corrections and scoped help',()=>{
 const help={cycleIndex:1,helpLevel:1,componentIds:['c2']};
 const adjustments=[{componentId:'c2',achievementBps:10000,cycleIndex:1,sourceTurn:1,actorId:'teacher',note:'La evidencia escrita completa la relación.'}];
 const componentScoring=scoreQuestionComponents({spec,maxPoints:10,policy,responses:[{cycleIndex:0,verification}],helps:[help],teacherAdjustments:adjustments,provisional:false});
 assert.equal(componentScoring.exactScore,'9.55');
 const itemScore=scoreQuestion({itemId:'q',maxPoints:10,status:'CLOSED_ASSESSED',cycleIndex:1,highestDeliveredLevel:1,
  assessedPoints:componentScoring.exactScore,componentScoringVersion:1},policy);
 const built=buildQuestionEvaluationSnapshot({session:{id:'session',tenant_id:'tenant',student_id:'student',assignment_id:'assignment',version:3,
  status:'COMPLETED',scoring_policy:'QUESTION_HELP_V1',workshop_version_number:1,policy_snapshot:{id:'policy',revision:1,policy}},
  version:{workshop_id:'workshop',version_number:1,content_hash:'hash'},
  config:{scoringPolicy:'QUESTION_HELP_V1',evalMode:'Automática',phases:[{items:[{id:'q'}]}]},
  items:[{item_id:'q',phase_index:0,item_index:0,workshop_id:'workshop',version_number:1,max_points:10,config:{assessmentSpec:spec}}],
  results:[{item_id:'q',workshop_id:'workshop',version_number:1,max_points:10,status:'CLOSED_ASSESSED',cycle_index:1,highest_delivered_level:1,
   points:itemScore.exactPoints,evidence_id:null,verification:{componentScoring:{...componentScoring,teacherAdjustments:adjustments}}}],
  evidence:[],helps:[{item_id:'q',cycle_index:1,help_level:1,pedagogy_context:{hintSelection:{targetComponentIds:['c2']}}}],
  responses:[{item_id:'q',attempt_number:1,cycle_index:0,verification}],mappings:[]});
 assert.equal(built.snapshot.engineVersion,'question-scoring-1+components-1');
 assert.equal(built.score.items[0].exactPoints,'9.55');
 assert.throws(()=>buildQuestionEvaluationSnapshot({session:{id:'session',tenant_id:'tenant',student_id:'student',assignment_id:'assignment',version:3,
  status:'COMPLETED',scoring_policy:'QUESTION_HELP_V1',workshop_version_number:1,policy_snapshot:{id:'policy',revision:1,policy}},
  version:{workshop_id:'workshop',version_number:1,content_hash:'hash'},config:{scoringPolicy:'QUESTION_HELP_V1',evalMode:'Automática',phases:[{items:[{id:'q'}]}]},
  items:[{item_id:'q',phase_index:0,item_index:0,workshop_id:'workshop',version_number:1,max_points:10,config:{assessmentSpec:spec}}],
  results:[{item_id:'q',workshop_id:'workshop',version_number:1,max_points:10,status:'CLOSED_ASSESSED',cycle_index:1,highest_delivered_level:1,
   points:'9.54',evidence_id:null,verification:{componentScoring:{...componentScoring,teacherAdjustments:adjustments}}}],evidence:[],
  helps:[{item_id:'q',cycle_index:1,help_level:1,pedagogy_context:{hintSelection:{targetComponentIds:['c2']}}}],
  responses:[{item_id:'q',attempt_number:1,cycle_index:0,verification}],mappings:[]}));
});
