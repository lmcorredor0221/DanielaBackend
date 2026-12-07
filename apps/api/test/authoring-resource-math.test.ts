import test from 'node:test';
import assert from 'node:assert/strict';
import {completeAuthoringComponents} from '../src/application/authoring/component-completion.service.js';
import {buildAuthoringQuestionItemContract} from '@plataforma/contracts';

test('R2 format repair cannot add or relax numeric acceptance to hide wrong values',async()=>{
  const activity={activityId:'a',componentRequirements:{version:1 as const,scenario:true,initialGuidance:false,hintsCount:0,resource:{required:true,type:'TABLE' as const,role:'TASK_DATA' as const}}};
  const contract=buildAuthoringQuestionItemContract({phaseIndex:0,itemIndex:0,activityId:'a',itemId:'q'},activity.componentRequirements);
  for(const inherited of [false,true])for(const acceptance of [undefined,{absoluteTolerance:0.001}]){
    const malformed={kind:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',columns:['x','f(x)'],rows:[['1','10']],...(acceptance?{numericAcceptance:acceptance}:{})};
    const item:any={id:'q',activityId:'a',question:'Usa los datos.',scenario:'f(x) = x.',expectedSolution:'Referencia.',explanation:'Explicación.',hints:[],
      ...(inherited?{}:{supportPlan:malformed})};
    const phase=inherited?{supportPlan:{questionIds:['q'],plan:malformed}}:{};
    let saved:any;
    await assert.rejects(()=>completeAuthoringComponents({item,activity,phase,contract,maxActions:2,persist:async s=>{saved=s},run:async()=>({supportPlan:{type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',rows:['A'],columns:['x','f(x)'],values:[['1','10']],numericAcceptance:{absoluteTolerance:1000}}})}),{code:'AUTHORING_COMPONENT_SCOPE_VIOLATION'});
    assert.equal(saved.actions[0].accepted,false);assert.deepEqual(saved.item,item);
  }
});
