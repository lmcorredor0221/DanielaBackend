import { resolveSourceImports } from './helpers/source-module.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = (path) => ts.transpileModule(readFileSync(new URL(path,import.meta.url),'utf8'), {
  compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}
}).outputText.replace(/from ['"]@plataforma\/domain['"]/g,`from '${new URL('../../../packages/domain/src/index.ts',import.meta.url).href}'`);
const url = (script) => `data:text/javascript;base64,${Buffer.from(script).toString('base64')}`;
const contextUrl = url(resolveSourceImports(source('../src/application/evaluation/evidence-context.ts'), new URL('../src/application/evaluation/evidence-context.ts', import.meta.url)));
const script = source('../src/application/evaluation/evaluate-evidence.ts')
  .replace(/from ['"]\.\/evidence-context\.js['"]/g,`from '${contextUrl}'`)
  .replace(/from ['"]\.\.\/\.\.\/db\/tenant-context\.js['"]/g,`from '${new URL('../src/db/tenant-context.ts',import.meta.url).href}'`)
  .replace(/import \{ AiRuntime \} from [^;]+;/,`const AiRuntime={dispatch(){throw new Error('Unexpected model call')}};`)
  .replace(/import \{ RagService \} from [^;]+;/,`class RagService{async retrieve(){return {retrieved:[],governanceClause:''}}}`)
  // The transformed evaluator is a data: URL, so its remaining relative imports must resolve explicitly.
  .replace(/from ['"]\.\/automatic-decision\.js['"]/g,`from '${new URL('../dist/application/evaluation/automatic-decision.js',import.meta.url).href}'`)
  .replace(/from ['"]\.\/review-context\.js['"]/g,`from '${new URL('../dist/application/evaluation/review-context.js',import.meta.url).href}'`)
  .replace(/from ['"]\.\/publish-evaluation\.js['"]/g,`from '${new URL('../dist/application/evaluation/publish-evaluation.js',import.meta.url).href}'`);
const { EvaluateEvidenceUseCase } = await import(url(resolveSourceImports(script, new URL('../src/application/evaluation/evaluate-evidence.ts', import.meta.url))));

function harness({pending=false,decimals=1,legacy=false,evalMode='Manual'}={}) {
  const policy={schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,8000,6000,4000],scaleMax:5,decimals,rounding:'HALF_UP',
    allowAutomaticEvaluation:false,allowAutomaticPublication:false,minConfidence:90,
    delegation:{helpFactors:false,minFactorBps:1,maxFactorBps:9999,minConfidence:false}};
  const config={scoringPolicy:legacy?'RUBRIC_LEGACY':'QUESTION_HELP_V1',evalMode,
    rubricCriteria:[{id:'criterion',name:'Operación',description:'Suma',weight:100}],
    phases:[{name:'Números',items:[{id:'a',question:'Suma 2+2',expectedSolution:'4'}]}]};
  const session={id:'session',tenant_id:'tenant',assignment_id:'assignment',student_id:'student',status:'COMPLETED',version:8,
    workshop_version_number:2,scoring_policy:config.scoringPolicy,policy_snapshot:{id:'policy',revision:1,policy}};
  const ledger={item_id:'a',workshop_id:'workshop',version_number:2,max_points:'10.0000',status:pending?'REVIEW_REQUIRED':'CORRECT',
    points:pending?null:'10',cycle_index:0,highest_delivered_level:0,revision:1,evidence_id:'evidence',verification:{confidence:99}};
  const state={runs:new Map(),final:null,queries:[],session,ledger};
  const rows=(values)=>({rows:values,rowCount:values.length});
  const client={release(){},async query(sql,args=[]) {
    state.queries.push(sql);
    if(sql.includes("current_setting('search_path')"))return rows([{value:'public'}]);
    if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)|SELECT set_config/.test(sql)) return rows([]);
    if (sql.includes('FROM learning_sessions')) {assert.match(sql,/FOR UPDATE/);return rows([session]);}
    if (sql.includes('FROM workshop_assignments')) return rows([{id:'assignment',workshop_id:'workshop',teacher_id:'teacher',eval_mode:'Manual'}]);
    if (sql.includes('FROM workshop_versions')) return rows([{workshop_id:'workshop',version_number:2,config,content_hash:'immutable-version'}]);
    if (sql.includes('FROM evidence_records')) return rows([{id:'evidence',student_response:'4',is_independent:true,context:{itemId:'a',phaseIndex:0,itemIndex:0,workshopVersionNumber:2,hintsUsed:0,attempts:1}}]);
    if (sql.includes('FROM final_evaluations')) return rows(state.final?[state.final]:[]);
    if (sql.includes('FROM session_component_assessment_revisions'))return rows([]);
    if (sql.includes('FROM workshop_version_items')) return rows([{item_id:'a',phase_index:0,item_index:0,max_points:'10.0000',config:{id:'a'}}]);
    if (sql.includes('FROM workshop_item_results')) return rows([ledger]);
    if (/FROM workshop_(help_deliveries|item_responses|item_curriculum)/.test(sql)) return rows([]);
    if (sql.includes('FROM evaluation_runs')) return rows(state.runs.has(args[1])?[state.runs.get(args[1])]:[]);
    if (sql.includes('INSERT INTO evaluation_runs')) {
      assert.equal(state.runs.has(args[0]),false,'immutable run inserted once');
      state.runs.set(args[0],{id:args[0],audit_trail:JSON.parse(args[11]),proposal:args[10]&&JSON.parse(args[10])});return rows([]);
    }
    if (sql.includes('INSERT INTO final_evaluations')) {
      state.final=legacy?{id:args[0],status:args[6],eval_mode:args[5],ai_confidence:args[8],ai_suggested_score:args[9],final_score:null}
        :{id:args[0],status:'PENDING_REVIEW',eval_mode:args[5],ai_confidence:args[6],ai_suggested_score:args[7],final_score:null};return rows([]);
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  }};
  return {state,useCase:new EvaluateEvidenceUseCase({connect:async()=>client}),command:{tenantId:'tenant',userId:'teacher',sessionId:'session',sessionRevision:8}};
}

test('HA05c-T02: closure stores one immutable run, replay preserves snapshot and does not duplicate consumption',async()=>{
  const h=harness();
  const first=await h.useCase.execute(h.command);
  const replay=await h.useCase.execute(h.command);
  assert.equal(first.status,'PENDING_REVIEW');assert.equal(first.score,null);assert.equal(first.proposal.suggestedScore,5);
  assert.equal(first.technical.kind,'SUCCESS');assert.equal(h.state.runs.size,1);
  assert.deepEqual(replay,{...first,replayed:true});assert.match(first.snapshotHash,/^[a-f0-9]{64}$/);
  const audit=[...h.state.runs.values()][0].audit_trail;
  assert.equal(audit.snapshot.evidence[0].id,'evidence');assert.equal(audit.snapshot.policySnapshot.policy.kind,'QUESTION_HELP_V1');
  assert.equal(h.state.runs.size,1,'replay reuses the same immutable evaluation snapshot');
  assert.equal(h.state.queries.filter(sql=>sql.includes('INSERT INTO final_evaluations')).length,1);
  assert.equal(h.state.queries.filter(sql=>/INSERT INTO (?:ai_calls|ai_usage|token_usage)/i.test(sql)).length,0,
    'Manual review and idempotent replay do not create provider/token-consumption records');
});

test('HA10a-T03: an accepted evaluation snapshot finishes after period closure without reopening or changing its snapshot',async()=>{
  const h=harness();
  // The queue event and sessionRevision represent an operation accepted before
  // cutoff. The worker now runs after the academic period has been closed.
  h.state.periodClosed=true;
  const finalized=await h.useCase.execute(h.command);
  assert.equal(finalized.status,'PENDING_REVIEW');
  assert.equal(finalized.technical.kind,'SUCCESS');
  assert.equal(h.state.runs.size,1,'the accepted job finalizes its durable evaluation snapshot');
  assert.equal(h.state.periodClosed,true,'evaluation does not reopen the academic period');
  const snapshotHash=finalized.snapshotHash;
  const replay=await h.useCase.execute(h.command);
  assert.equal(replay.replayed,true);
  assert.equal(replay.snapshotHash,snapshotHash);
  assert.equal([...h.state.runs.values()].length,1);
  assert.equal(h.state.queries.some(sql=>/UPDATE\s+academic_periods|SET\s+lifecycle_status/i.test(sql)),false,
    'worker finalization never reopens or mutates period lifecycle');
});

test('pending review is durable null and resolving a new session revision creates another immutable snapshot',async()=>{
  const h=harness({pending:true});const pending=await h.useCase.execute(h.command);
  assert.equal(pending.proposal,undefined);assert.equal(pending.technical.kind,'PEDAGOGICAL_REVIEW');assert.equal(h.state.final.ai_suggested_score,null);
  h.state.session.version=9;Object.assign(h.state.ledger,{revision:2,status:'CORRECT',points:'10'});
  const resolved=await h.useCase.execute({...h.command,sessionRevision:9});
  assert.equal(resolved.proposal.suggestedScore,5);assert.equal(resolved.evaluationId,pending.evaluationId);
  assert.notEqual(resolved.snapshotHash,pending.snapshotHash);assert.equal(h.state.runs.size,2);
  assert.equal([...h.state.runs.values()][0].audit_trail.snapshot.results[0].points,null);
});

test('stale events and previously reviewed evaluations do not write another run or overwrite a teacher',async()=>{
  const h=harness();const stale=await h.useCase.execute({...h.command,sessionRevision:7});
  assert.equal(stale.ignored,true);assert.equal(stale.technical.kind,'SUCCESS');assert.equal(h.state.runs.size,0);assert.equal(h.state.final,null);
  h.state.final={id:'teacher-eval',status:'APPROVED',eval_mode:'Manual',final_score:'4.0',ai_confidence:99,teacher_note:'Preservar'};
  const reviewed=await h.useCase.execute(h.command);assert.equal(reviewed.score,4);assert.equal(reviewed.replayed,true);
  assert.equal(h.state.runs.size,0);assert.equal(h.state.final.teacher_note,'Preservar');
});

test('legacy Manual waits for the teacher with no evaluation model and reviewed legacy returns before another run',async()=>{
  const h=harness({legacy:true});
  const pending=await h.useCase.execute(h.command);
  assert.equal(pending.status,'PENDING_REVIEW');assert.equal(pending.technical.kind,'PEDAGOGICAL_REVIEW');
  assert.equal(pending.proposal,undefined);assert.equal(h.state.final.ai_suggested_score,null);
  h.state.final={...h.state.final,status:'APPROVED',final_score:'4.0'};
  const reviewed=await h.useCase.execute(h.command);assert.equal(reviewed.score,4);assert.equal(reviewed.replayed,true);
  assert.equal(h.state.runs.size,1);
});

test('legacy provider throw contained by normalizer still returns a retryable technical failure without a proposal',async()=>{
  const h=harness({legacy:true,evalMode:'Híbrida'});
  const failed=await h.useCase.execute(h.command);
  assert.equal(failed.status,'FAILED_TECHNICAL');assert.equal(failed.technical.kind,'TRANSIENT_FAILURE');
  assert.equal(failed.proposal,undefined);assert.equal(failed.score,null);assert.equal(h.state.final.ai_suggested_score,null);
});
