import test from 'node:test';
import assert from 'node:assert/strict';
import {mapGeneratedRemediationCandidates} from '../dist/application/remediation/generate-workshop.js';

const gap={sourceItemId:'source_1',competencyIds:['comp_1'],learningObjectiveIds:['obj_1'],conceptIds:['concept_1'],criterionIds:['criterion_1'],
 componentId:'explanation',requirementIds:['req_explain'],gapType:'PARTIAL',achievementBps:5000,weightBps:4000,diagnosis:'NOT_ACHIEVED',evidenceId:'ev_source',reason:'PARTIAL'};
const candidate=(question='Relaciona un síntoma con una causa del caso.')=>({question,scenario:'En el registro, varias personas abandonaron el trámite en el paso de validación.',
 expectedSolution:'El abandono se observa en validación; la causa debe contrastarse con la información del registro.',expectedAnswerRegexes:[],
 hints:['¿Qué dato observable se repite en el caso?','Separa lo que observas de lo que supones sobre la causa.','¿Qué información adicional distinguiría la causa de una coincidencia?'],
 activityPlan:{activityId:'act_rem_1',role:'PRACTICE',purpose:'Relaciona evidencia y una causa posible.',cognitiveOperation:'RELATE',
  evidenceUnits:[{id:'ev_1',description:'Relación explicada entre síntoma y causa'}],criterionIds:['crit1'],prerequisiteActivityIds:[],difficultyBand:'GUIDED',
  responseDemand:{version:2,product:'Relacionar un síntoma con una causa posible.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
  preparation:{assumedKnowledge:['Identificar síntomas'],newLearning:'Distinguir síntoma de causa',support:'El caso mantiene el mismo registro',rationale:'La identificación previa prepara la relación.',contextActivityIds:[]}},
 assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[{id:'req_1',criterionId:'crit1',evidenceIds:['ev_1'],label:'Relación',description:'Relaciona un síntoma y una causa posible a partir del caso.',kind:'CONTENT',demandRole:'JUSTIFICATION',rules:[],behavior:{},supportHints:[]}],rules:[],behavior:{},supportHints:[]},
 curriculum:{competencyIds:['wrong'],learningObjectiveIds:['wrong'],conceptIds:['wrong'],criterionIds:['crit1']},maxPoints:10});

test('the refuerzo adapter preserves the generated contract and scopes it to the confirmed gap',()=>{
 const generated=mapGeneratedRemediationCandidates([gap],[candidate()],new Set(),'op_1','deepseek-chat');
 assert.equal(generated.length,1);
 assert.equal(generated[0].question,candidate().question);
 assert.equal(generated[0].expectedSolution,candidate().expectedSolution);
 assert.deepEqual(generated[0].hints,candidate().hints);
 assert.equal(generated[0].assessmentSpec.version,3);
 assert.deepEqual(generated[0].curriculum.competencyIds,['comp_1']);
 assert.deepEqual(generated[0].curriculum.learningObjectiveIds,['obj_1']);
 assert.deepEqual(generated[0].curriculum.conceptIds,['concept_1']);
 assert.equal(generated[0].activityPlan.responseDemand.justification,'REQUIRED');
 assert.equal(generated[0].provenance.operationId,'op_1');
});

test('an incomplete candidate is rejected; it is never replaced by a repeated or generic question',()=>{
 assert.throws(()=>mapGeneratedRemediationCandidates([gap,gap],[candidate()],new Set(),'op_1','model'),error=>error.code==='REMEDIATION_CANDIDATE_COUNT_MISMATCH');
 assert.throws(()=>mapGeneratedRemediationCandidates([gap],[candidate('')],new Set(),'op_1','model'),error=>error.code==='REMEDIATION_CANDIDATE_INCOMPLETE');
 assert.throws(()=>mapGeneratedRemediationCandidates([gap],[candidate()],new Set(['relaciona un síntoma con una causa del caso.']),'op_1','model'),
  error=>error.code==='REMEDIATION_DUPLICATE_SEEN_QUESTION');
 const broken=candidate();delete broken.expectedSolution;
 assert.throws(()=>mapGeneratedRemediationCandidates([gap],[broken],new Set(),'op_1','model'),error=>error.code==='REMEDIATION_CANDIDATE_INCOMPLETE');
});
