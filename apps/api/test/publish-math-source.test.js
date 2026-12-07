import assert from 'node:assert/strict';
import test from 'node:test';
import { PublishWorkshopUseCase } from '../dist/application/publish-workshop.js';

const pool = { connect: async () => { throw new Error('VALIDATION_PASSED'); } };
const base = { tenantId:'t',teacherId:'u',subjectId:'s',title:'Cálculo',targetSectionIds:['section'],
  config:{ rubricCriteria:[{id:'r',name:'Resolución',weight:100}],hintsPolicy:'Una pregunta a la vez.',phases:[{name:'Derivada',items:[{
    question:'Deriva x^3',mathVerification:{kind:'DERIVATIVE',sourceExpression:'x^3',expectedExpression:'3*x^2'}
  }]}]}};

test('valid teacher solution and text hint policy reach publication transaction', async () => {
  for (const evalMode of ['Manual','Automática','Híbrida']) {
    await assert.rejects(new PublishWorkshopUseCase(pool).execute({...base,evalMode}), /VALIDATION_PASSED/);
  }
});
test('incoherent derivative reference cannot be published', async () => {
  const input=structuredClone(base);input.config.phases[0].items[0].mathVerification.expectedExpression='2*x';
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(input), /incoherente/);
});

test('explicit NONE allows publishing despite stale, incoherent math reference', async () => {
  const input=structuredClone(base);input.config.phases[0].items[0].mathVerification.expectedExpression='2*x';
  input.config.phases[0].items[0].mathVerificationPolicy={version:1,verificationMode:'NONE',normalizationMode:'RULES_ONLY'};
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(input), /VALIDATION_PASSED/);
});
test('missing derivative source and invalid spec are rejected', async () => {
  const input=structuredClone(base);delete input.config.phases[0].items[0].mathVerification.sourceExpression;
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(input), /Referencia matemática inválida/);
});
test('rubric weights must total exactly 100 rather than rounding', async () => {
  const input=structuredClone(base);input.config.rubricCriteria[0].weight=99.6;
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(input), /exactamente 100/);
});

test('canonical V2 publication requires explicit assignment weight and graded flag before DB access', async () => {
  const input={...base,isGraded:true,weight:100,config:{
    schemaVersion:2,creationMode:'MANUAL',academicContext:{subjectId:'s',gradeLevel:'10'},
    rubricCriteria:[{id:'criterion',name:'Comprensión',weight:100}],
    phases:[{name:'Fase',items:[{id:'item',question:'¿Cuánto es dos más dos?',maxPoints:10,expectedSolution:'4',
      curriculum:{competencyIds:['competency'],learningObjectiveIds:['objective'],conceptIds:['concept'],criterionIds:['criterion']}}]}]
  }};
  const missingWeight={...input};delete missingWeight.weight;
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(missingWeight),/V2 requieren condición calificable y peso de asignación explícitos/);
  const missingGraded={...input};delete missingGraded.isGraded;
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(missingGraded),/V2 requieren condición calificable y peso de asignación explícitos/);
});

test('integral constant requirement is independent of the stored primitive', async () => {
  const input=structuredClone(base);input.config.phases[0].items[0].mathVerification={kind:'INTEGRAL',sourceExpression:'x',expectedExpression:'x^2/2',requireIntegrationConstant:true};
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(input), /VALIDATION_PASSED/);
});

test('explicit numeric acceptance is validated and reaches workshop publication',async()=>{
  const input=structuredClone(base);
  input.config.phases[0].items[0].mathVerification={kind:'NUMERIC',expectedExpression:'1/3',
    numericAcceptance:{absoluteTolerance:0.001,decimalPlaces:3,roundingMode:'HALF_EVEN'}};
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(input),/VALIDATION_PASSED/);
});

test('equation and quantity references pass through the existing publication contract',async()=>{
  for(const mathVerification of [
    {kind:'EQUATION',expectedExpression:'2*y+4=10',variable:'y',excludedValues:['0']},
    {kind:'QUANTITY',expectedExpression:'1',unit:'m'}
  ]){
    const input=structuredClone(base);input.config.phases[0].items[0].mathVerification=mathVerification;
    await assert.rejects(new PublishWorkshopUseCase(pool).execute(input),/VALIDATION_PASSED/);
  }
  const unsupported=structuredClone(base);unsupported.config.phases[0].items[0].mathVerification={kind:'QUANTITY',expectedExpression:'1',unit:'furlong'};
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(unsupported),/incoherente/);
});

function componentMathPublication(components){
  const levelRows=[{id:'none',achievementBps:0,label:'Sin evidencia',descriptor:'No hay evidencia verificable para el resultado.'},
    {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'La respuesta demuestra una parte relevante del criterio.'},
    {id:'full',achievementBps:10000,label:'Logrado',descriptor:'La respuesta demuestra el criterio con evidencia completa.'}];
  const spec={version:4,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements:[
    {id:'process',criterionId:'criterion',label:'Procedimiento',description:'Explica el planteamiento de la operación.',kind:'CONTENT',rules:[],behavior:{},supportHints:[]},
    {id:'result',criterionId:'criterion',label:'Resultado',description:'Indica el resultado matemático esperado.',kind:'CONTENT',rules:[],behavior:{},supportHints:[]}],
    rules:[],behavior:{},supportHints:[],componentScoring:{version:1,components:components.map((value,index)=>({id:`c${index}`,label:value.label,criterionId:'criterion',
      weightBps:5000,requirementIds:[index===0?'process':'result'],levels:levelRows,defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY',...(value.mathRole?{mathRole:value.mathRole}:{})}))}};
  return {tenantId:'t',teacherId:'u',subjectId:'s',title:'Cálculo',targetSectionIds:['section'],isGraded:true,weight:100,evalMode:'Híbrida',config:{schemaVersion:2,
    creationMode:'MANUAL',academicContext:{subjectId:'s',gradeLevel:'10'},rubricCriteria:[{id:'criterion',name:'Resolución',weight:100}],hintsPolicy:'Una pregunta a la vez.',
    phases:[{name:'Fase',items:[{id:'item',question:'Resuelve dos más dos y explica el procedimiento.',maxPoints:10,expectedSolution:'4',semanticVerificationRequired:true,
      mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'},mathVerification:{kind:'NUMERIC',expectedExpression:'4'},assessmentSpec:spec,
      curriculum:{competencyIds:['competency'],learningObjectiveIds:['objective'],conceptIds:['concept'],criterionIds:['criterion']}}]}]}};
}

test('math component roles are optional for legacy V4 but partial mapping cannot be published',async()=>{
  const missing=componentMathPublication([{label:'Procedimiento'},{label:'Resultado',mathRole:'RESULT'}]);
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(missing),error=>error.code==='MATH_COMPONENT_MAPPING_INVALID');
  const noResult=componentMathPublication([{label:'Procedimiento',mathRole:'PROCESS'},{label:'Resultado',mathRole:'EXPLANATION'}]);
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(noResult),error=>error.code==='MATH_COMPONENT_MAPPING_INVALID');
  const legacy=componentMathPublication([{label:'Procedimiento'},{label:'Resultado'}]);
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(legacy),/VALIDATION_PASSED/);
  const mapped=componentMathPublication([{label:'Procedimiento',mathRole:'PROCESS'},{label:'Resultado',mathRole:'RESULT'}]);
  await assert.rejects(new PublishWorkshopUseCase(pool).execute(mapped),/VALIDATION_PASSED/);
});
