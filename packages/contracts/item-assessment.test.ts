import assert from 'node:assert/strict';
import test from 'node:test';
import { ItemAssessmentSpecV3Schema, ItemAssessmentSpecV4Schema } from './src/item-assessment.ts';

const base={version:4 as const,responseType:'OPEN_TEXT' as const,evidencePolicy:'PARAPHRASE_ALLOWED' as const,
  requirements:[{id:'r1',criterionId:'c1',label:'Resultado',description:'Expresa el resultado matemático y sus unidades.',kind:'CONTENT' as const,
    rules:[],behavior:{},supportHints:[]}],rules:[],behavior:{},supportHints:[],componentScoring:{version:1 as const,components:[{
    id:'c1',label:'Resultado',criterionId:'c1',weightBps:10000,requirementIds:['r1'],
    levels:[{id:'none',achievementBps:0,label:'Sin evidencia',descriptor:'No se acredita el resultado en la respuesta.'},
      {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'El resultado aparece con algún detalle todavía pendiente.'},
      {id:'full',achievementBps:10000,label:'Logrado',descriptor:'El resultado matemático coincide con la condición esperada.'}],
    defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY' as const
  }]}};

test('V4 component math role is optional for compatibility and strict when supplied',()=>{
  assert.equal(ItemAssessmentSpecV4Schema.safeParse(base).success,true);
  assert.equal(ItemAssessmentSpecV4Schema.safeParse({...base,componentScoring:{...base.componentScoring,components:[{...base.componentScoring.components[0],mathRole:'RESULT'}]}}).success,true);
  assert.equal(ItemAssessmentSpecV4Schema.safeParse({...base,componentScoring:{...base.componentScoring,components:[{...base.componentScoring.components[0],mathRole:'ARBITRARY'}]}}).success,false);
});

test('method policy separates any valid method, binding alternatives and non-binding examples',()=>{
  const free={...base,methodPolicy:{mode:'ANY_VALID',examples:['Resolver por factorización']}};
  assert.equal(ItemAssessmentSpecV4Schema.safeParse(free).success,true);
  const restricted={...base,methodPolicy:{mode:'RESTRICTED',allowedMethods:['Despejar aplicando la misma operación en ambos miembros'],examples:['Resolver por inspección']},
    requirements:[{...base.requirements[0],demandRole:'PROCEDURE' as const}],
    componentScoring:{...base.componentScoring,components:[{...base.componentScoring.components[0],mathRole:'PROCESS' as const}]}};
  assert.equal(ItemAssessmentSpecV4Schema.safeParse(restricted).success,true);
  assert.equal(ItemAssessmentSpecV4Schema.safeParse({...restricted,methodPolicy:{mode:'RESTRICTED',examples:['Un ejemplo que no restringe']} }).success,false);
  assert.equal(ItemAssessmentSpecV4Schema.safeParse({...restricted,methodPolicy:{mode:'ANY_VALID',allowedMethods:['Factorizar']} }).success,false);
  assert.equal(ItemAssessmentSpecV4Schema.safeParse({...restricted,requirements:[{...restricted.requirements[0],demandRole:'PRODUCT'}]}).success,false);

  const v3={version:3 as const,responseType:'OPEN_TEXT' as const,evidencePolicy:'NONE' as const,
    requirements:[{id:'procedure',criterionId:'c1',label:'Procedimiento',description:'Muestra el procedimiento solicitado.',kind:'CONTENT' as const,
      demandRole:'PROCEDURE' as const,rules:[],behavior:{},supportHints:[]}],rules:[],behavior:{},supportHints:[],
    methodPolicy:{mode:'RESTRICTED' as const,allowedMethods:['Sustitución']}};
  assert.equal(ItemAssessmentSpecV3Schema.safeParse(v3).success,true);
});
