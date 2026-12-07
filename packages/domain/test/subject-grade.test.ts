import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateSubjectGrade, type SubjectGradeItem } from '../src/assessment/subject-grade.ts';

const graded=(assignmentId:string,weight:number|string,publishedScore:number|string|null):SubjectGradeItem=>
  ({assignmentId,weight,publishedScore,isGraded:true});

test('published zero contributes its full weight and legacy 4.8 is unchanged',()=>{
  const result=aggregateSubjectGrade([graded('a',50,0),graded('b','50.0000','4.8')],{decimals:1});
  assert.deepEqual(result,{status:'READY',score:2.4,exactScore:'2.4',weightTotal:'100',missingAssignmentIds:[]});
  assert.equal(aggregateSubjectGrade([graded('a',100,0)],{decimals:4}).exactScore,'0.0000');
});

test('four decimal precision is preserved and rounding happens only on the final aggregate',()=>{
  assert.equal(aggregateSubjectGrade([graded('a',100,'3.3333')],{decimals:4}).exactScore,'3.3333');
  const result=aggregateSubjectGrade([graded('a',50,'2.7499'),graded('b',50,'2.7501')],{decimals:1});
  assert.equal(result.exactScore,'2.8');
  assert.equal(aggregateSubjectGrade([graded('a',100,'2.5')],{decimals:0}).exactScore,'3');
});

test('missing grades keep the complete denominator and never produce a partial grade',()=>{
  const result=aggregateSubjectGrade([graded('a',20,5),graded('b',80,null)],{decimals:1});
  assert.equal(result.status,'PENDING_GRADES');
  assert.equal(result.score,null);assert.equal(result.exactScore,null);
  assert.equal(result.weightTotal,'100');assert.deepEqual(result.missingAssignmentIds,['b']);
});

test('invalid weights block aggregation even when every score exists',()=>{
  for(const weights of [[50,40],[50,60],[0,100],[-1,101],[Number.NaN,100],['50.00001',50]] as Array<[number|string,number|string]>) {
    const result=aggregateSubjectGrade([graded('a',weights[0],5),graded('b',weights[1],5)],{decimals:1});
    assert.equal(result.status,'INVALID_WEIGHTS');assert.equal(result.score,null);
  }
  const result=aggregateSubjectGrade([graded('a',40,null),graded('b',40,5)],{decimals:1});
  assert.equal(result.status,'INVALID_WEIGHTS');assert.equal(result.weightTotal,'80');
});

test('non-graded assignments do not affect weights, missing grades or results',()=>{
  const result=aggregateSubjectGrade([graded('a',100,'4.8'),{...graded('practice',99,null),isGraded:false}],{decimals:1});
  assert.equal(result.exactScore,'4.8');assert.deepEqual(result.missingAssignmentIds,[]);
  assert.equal(aggregateSubjectGrade([{...graded('practice',0,null),isGraded:false}],{decimals:1}).status,'NO_GRADED_ITEMS');
  assert.equal(aggregateSubjectGrade([],{decimals:1}).status,'NO_GRADED_ITEMS');
});

test('decimal weights are exact and input is never mutated',()=>{
  const items=[graded('a','33.3333','5'),graded('b','33.3333','5'),graded('c','33.3334','0')];
  const before=structuredClone(items);
  const result=aggregateSubjectGrade(items,{decimals:4});
  assert.equal(result.weightTotal,'100');assert.equal(result.exactScore,'3.3333');
  assert.deepEqual(items,before);
});

test('ambiguous identity, invalid official scores and invalid precision fail explicitly',()=>{
  assert.throws(()=>aggregateSubjectGrade([graded('a',50,1),graded('a',50,2)],{decimals:1}));
  assert.throws(()=>aggregateSubjectGrade([graded('',100,1)],{decimals:1}));
  for(const score of [Number.NaN,Infinity,-0.1,5.1,'3.33333','not-a-score']) {
    assert.throws(()=>aggregateSubjectGrade([graded('a',100,score)],{decimals:4}));
  }
  assert.throws(()=>aggregateSubjectGrade([graded('a',100,1)],{decimals:5 as 4}));
});
