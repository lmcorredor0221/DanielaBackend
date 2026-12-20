import test from 'node:test';
import assert from 'node:assert/strict';
import { questionRequestIdentity, assertSafeHelp } from '../src/application/question-workshop-turn.ts';
import { publicItemResult } from '../src/infrastructure/pg/item-result.repo.ts';

const command={tenantId:'t',studentId:'s',sessionId:'session',studentMessage:'4',idempotencyKey:'operation',
  intent:'SUBMIT_ANSWER' as const,itemId:'i',expectedRevision:1};
test('durable operation key is scoped; changing payload produces a distinct request hash',()=>{
  const first=questionRequestIdentity(command);
  assert.deepEqual(questionRequestIdentity({...command}),first);
  for(const delta of [{studentMessage:'5'},{intent:'REQUEST_HELP' as const},{expectedRevision:2},{unableToAnswer:true}]) {
    const next=questionRequestIdentity({...command,...delta});
    assert.equal(next.key,first.key);assert.notEqual(next.requestHash,first.requestHash);
  }
  assert.notEqual(questionRequestIdentity({...command,studentId:'other'}).key,first.key);
  assert.throws(()=>questionRequestIdentity({...command,idempotencyKey:undefined}),{code:'IDEMPOTENCY_KEY_REQUIRED'});
});
test('known final solution is rejected as help while an instructional numeric step is allowed',()=>{
  const item={mathVerification:{expectedExpression:'4'}};
  assert.throws(()=>assertSafeHelp('El resultado es 4.',item),{code:'HELP_REVEALS_SOLUTION'});
  for(const text of ['The answer is 4.', 'La réponse est 4.', 'Le résultat final est 4.', 'A resposta é 4.', 'A solução é 4.']){
    assert.throws(()=>assertSafeHelp(text,item),{code:'HELP_REVEALS_SOLUTION'});
  }
  assert.throws(()=>assertSafeHelp('4',item),{code:'HELP_REVEALS_SOLUTION'});
  assert.doesNotThrow(()=>assertSafeHelp('Compara los 4 términos de la expresión.',item));
  assert.throws(()=>assertSafeHelp('Usa esta solución: respuesta privada larga.',{expectedSolution:'respuesta privada larga'}));
});
test('public item projection preserves zero/null and excludes private verification',()=>{
  const row={item_id:'i',status:'CORRECT',cycle_index:1,highest_delivered_level:3,revision:4,max_points:'10.0000',
    points:'4.00000000',verification:{expectedSolution:'PRIVATE'},config:{question:'PRIVATE'},evidence_id:'PRIVATE'};
  assert.deepEqual(publicItemResult(row),{itemId:'i',status:'CORRECT',cycleIndex:1,highestDeliveredLevel:3,revision:4,maxPoints:10,points:'4'});
  assert.equal(publicItemResult({...row,points:'0.00000000'}).points,'0');
  assert.equal(publicItemResult({...row,points:null}).points,null);
  assert.equal(JSON.stringify(publicItemResult(row)).includes('PRIVATE'),false);
  for(const [workshop_language,label] of Object.entries({es:'tu respuesta',en:'your answer',fr:'votre réponse',pt:'sua resposta'})){
    const dto=publicItemResult({...row,workshop_language,config:{assessmentSpec:{responseFormat:{columns:['Y'],rows:['X']}}}});
    assert.equal(dto.responseFormat,'X: Y: ['+label+']');
  }
});
