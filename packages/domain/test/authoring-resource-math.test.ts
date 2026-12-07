import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as domain from '../src/index.js';

const audit=(item:any,options:any={})=>(domain as any).auditAuthoringResourceMath({item,...options});
const original=JSON.parse(fs.readFileSync(new URL('../../../test/fixtures/authoring/question-recovery.json',import.meta.url),'utf8'));
const frozen=JSON.parse(original.checkpoints.stage_QUESTION_ITEM_phase_2_item_1.output.reply).item;
const shapeFixed=()=>({...structuredClone(frozen),supportPlan:{type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',title:frozen.supportPlan.title,
  columns:['x','g(x)'],rows:['A','B','C','D','E'],values:structuredClone(frozen.supportPlan.rows)}});
const exact=()=>{const item=shapeFixed();item.supportPlan.values[1][1]='1,901196';item.supportPlan.values[3][1]='2,101204';
  item.scenario=item.scenario.replace('1,940','1,901196').replace('2,060','2,101204');
  item.expectedSolution="g'(x) = 12x² − 2. g'(1) = 10. La pendiente cercana de la tabla es (2,101204 − 1,901196)/(1,01 − 0,99) = 10,0004.";return item;};
const table=(formula:string,headers:string[],values:string[][])=>({question:'Contrasta los valores declarados.',scenario:formula,expectedSolution:'Referencia privada.',
  supportPlan:{type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',columns:headers,rows:values.map((_,i)=>`Fila ${i+1}`),values}});

test('R2 frozen shape-corrected resource exposes both false cells and the reference slope contradiction',()=>{
  const item=shapeFixed(),before=JSON.stringify(item),report=audit(item);
  assert.equal(report.status,'INCONSISTENT');
  const cells=report.checks.filter((c:any)=>c.kind==='TABLE_CELL'&&c.path.startsWith('item.supportPlan')&&c.result.status==='INCONSISTENT');
  assert.deepEqual(cells.map((c:any)=>c.path),['item.supportPlan.values[1][1]','item.supportPlan.values[3][1]']);
  assert.ok(Math.abs(cells[0].expectedValue-1.901196)<1e-12);assert.ok(Math.abs(cells[1].expectedValue-2.101204)<1e-12);
  const slope=report.checks.find((c:any)=>c.kind==='REFERENCE_SECANT'&&c.result.status==='INCONSISTENT');
  assert.equal(slope.observedValue,6);assert.ok(Math.abs(slope.expectedValue-10.0004)<1e-9);assert.equal(slope.derivativeValue,10);
  assert.equal(JSON.stringify(item),before);assert.equal(report.normalization.llmCalls,0);assert.ok(report.trace.events.length>0);
});
test('R2 separate exact fixture verifies covered data; matching values never approve pedagogy',()=>{
  const report=audit(exact());assert.equal(report.status,'VERIFIED');assert.equal(report.humanReviewed,false);
  assert.ok(report.checks.some((c:any)=>c.kind==='DERIVATIVE'));assert.equal(report.checks.some((c:any)=>c.result.status!=='VERIFIED'),false);
});
test('R2 numerical precision is explicit and reuses the existing numeric acceptance contract',()=>{
  const item:any=table('h(t) = t/3.',['t','h(t)'],[['1','0,33'],['3','1,00']]);
  assert.equal(audit(item).status,'INCONSISTENT');
  item.supportPlan.numericAcceptance={decimalPlaces:2,roundingMode:'HALF_UP'};assert.equal(audit(item).status,'VERIFIED');
  item.supportPlan.numericAcceptance={absoluteTolerance:0.004};assert.equal(audit(item).status,'VERIFIED');
  item.supportPlan.numericAcceptance={decimalPlaces:2};assert.equal(audit(item).status,'REVIEW_REQUIRED');
});
test('R2 alternative rational functions, variable names, Unicode and decimal commas',()=>{
  for(const item of [table('p(t) = 2t + 1.',['t','p(t)'],[['-1','-1'],['1,5','4']]),table('r(x) = 1/(x+1).',['x','r(x)'],[['0','1'],['1','1/2']]),
    table('f(x) = x².',['x','f(x)'],[['-2','4'],['0,5','0,25']])])assert.equal(audit(item).status,'VERIFIED');
});
test('R2 conflicting formulas, Markdown copies and explicit numeric reference claims are detected',()=>{
  const conflict:any=table('f(x) = 2x.',['x','f(x)'],[['1','2']]);conflict.question='Usa f(x) = 3x.';
  assert.equal(audit(conflict).status,'INCONSISTENT');
  const copy:any=table('f(x) = 2x.\n| x | f(x) |\n|---|---|\n| 1 | 3 |',['x','f(x)'],[['1','2']]);
  assert.ok(audit(copy).checks.some((c:any)=>c.path==='item.scenario'&&c.result.status==='INCONSISTENT'));
  copy.scenario='f(x) = 2x.';copy.expectedSolution='f(1) = 3.';
  assert.ok(audit(copy).checks.some((c:any)=>c.kind==='POINT_CLAIM'&&c.result.status==='INCONSISTENT'));
});
test('R2 unsupported, ambiguous, undefined and unbound data remain explicitly unverified',()=>{
  for(const item of [table('f(x) = sin(x).',['x','f(x)'],[['0','0']]),table('f(x) = 1/x.',['x','f(x)'],[['0','0']]),
    table('No hay fórmula declarada.',['x','f(x)'],[['1','1']]),table('f(x,y) = x+y.',['x','f(x,y)'],[['1','2']]),
    table('f(x) = x.',['x','f(x)'],[['1 m','1']])])assert.equal(audit(item).status,'REVIEW_REQUIRED');
  assert.equal(audit(table('Comparar casos.',['Caso','Cantidad'],[['A','2']])).status,'NOT_APPLICABLE');
});
test('R2 inherited resources are checked only for their targets and reports are hash-bound',()=>{
  const item=exact(),phase={supportPlan:{questionIds:['q2'],plan:item.supportPlan}};delete (item as any).supportPlan;(item as any).id='q2';
  const report=audit(item,{phase});assert.equal(report.status,'VERIFIED');
  assert.equal(audit({...item,id:'q1'},{phase}).status,'NOT_APPLICABLE');
  const changed=structuredClone(phase);changed.supportPlan.plan.values[0][1]='0';
  assert.notEqual(audit(item,{phase:changed}).sourceHash,report.sourceHash);
});

test('R2 acceptance gates recompute mathematical facts for every creation mode and ignore claimed approvals',()=>{
  for(const creationMode of ['MANUAL','AI','DOCUMENT']){
    const config={creationMode,phases:[{items:[{...shapeFixed(),humanReviewed:true,numericAudit:{status:'VERIFIED'},id:'q2'}]}]};
    const findings=domain.authoringIntegrityFindings(config);assert.ok(findings.some(f=>f.code==='AUTHORING_RESOURCE_NUMERIC_INCONSISTENT'));
    assert.throws(()=>domain.validateCanonicalWorkshop(config),/AUTHORING_RESOURCE_NUMERIC_INCONSISTENT/);
  }
  assert.doesNotThrow(()=>domain.validateCanonicalWorkshop({phases:[{items:[exact()]}]}));
});

test('R2 equations in known functions, conditional definitions and rounded secants are not overstated',()=>{
  assert.equal(audit(table('sin(x) = 0.',['x','sin(x)'],[['1','0']])).status,'REVIEW_REQUIRED');
  assert.equal(audit(table('f(x) = x si x > 0.',['x','f(x)'],[['-1','-1']])).status,'REVIEW_REQUIRED');
  const rounded:any=table('f(x) = x².',['x','f(x)'],[['0,9','0,81'],['1,1','1,21']]);
  rounded.expectedSolution="f'(x) = 2x. f'(1) = 2.";rounded.supportPlan.numericAcceptance={decimalPlaces:2,roundingMode:'HALF_UP'};
  assert.ok(audit(rounded).pending.some((p:any)=>p.reason==='SECANT_ROUNDING_PROPAGATION_REQUIRES_REVIEW'));
});

test('R2 resource precision does not authorize rounding for another function in the prose',()=>{
  const item:any=table('f(x) = x/3. h(x) = x/7.\n| x | h(x) |\n|---|---|\n| 1 | 0,14 |',['x','f(x)'],[['1','0,33']]);
  item.supportPlan.numericAcceptance={decimalPlaces:2,roundingMode:'HALF_UP'};
  const report=audit(item);
  assert.equal(report.status,'INCONSISTENT');
  assert.ok(report.checks.some((c:any)=>c.path==='item.scenario'&&c.result.status==='INCONSISTENT'));
  assert.ok(report.checks.some((c:any)=>c.path.startsWith('item.supportPlan')&&c.result.status==='VERIFIED'));
});
