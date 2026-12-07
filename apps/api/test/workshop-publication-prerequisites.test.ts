import { resolveSourceImports } from './helpers/source-module.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const script=ts.transpileModule(readFileSync(new URL('../src/application/publish-workshop.ts',import.meta.url),'utf8'),{
  compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}
}).outputText.replace(/from ['"]@plataforma\/domain['"]/g,`from '${new URL('../../../packages/domain/src/index.ts',import.meta.url).href}'`)
  .replace(/from ['"]\.\.\/infrastructure\/pg\/assessment-policy.repo.js['"]/g,`from '${new URL('../src/infrastructure/pg/assessment-policy.repo.ts',import.meta.url).href}'`)
  .replace(/from ['"]\.\.\/db\/tenant-context.js['"]/g,`from '${new URL('../src/db/tenant-context.ts',import.meta.url).href}'`);
const {validateQuestionWorkshopRuntimeConfig}=await import(`data:text/javascript;base64,${Buffer.from(resolveSourceImports(script, new URL('../src/application/publish-workshop.ts', import.meta.url))).toString('base64')}`);
const config=()=>({schemaVersion:2,scoringPolicy:'QUESTION_HELP_V1',hintGenerationMode:'TEACHER',evalMode:'Híbrida',maxHints:3,
  assessmentPolicySnapshot:{id:'policy',revision:1,policy:{schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,8000,6000,4000],
    scaleMax:5,decimals:1,rounding:'HALF_UP',allowAutomaticEvaluation:false,allowAutomaticPublication:false,minConfidence:90,
    delegation:{helpFactors:false,minFactorBps:1,maxFactorBps:9999,minConfidence:false}}},
  phases:[{items:[{id:'item',hints:['Ayuda uno','Ayuda dos','Ayuda tres']}]}]});
test('QHELP teacher publication requires three available helps and a valid server policy',()=>{
  assert.doesNotThrow(()=>validateQuestionWorkshopRuntimeConfig(config()));
  for(const mutate of [
    (c:any)=>c.phases[0].items[0].hints.pop(),(c:any)=>c.phases[0].items[0].hints[1]=' ',
    (c:any)=>c.maxHints=2,(c:any)=>c.schemaVersion=1,(c:any)=>delete c.assessmentPolicySnapshot,
    (c:any)=>c.evalMode='Automática',(c:any)=>c.phases[0].items[0].helpLevels=[1,4,3]
  ]) {const c=config();mutate(c);assert.throws(()=>validateQuestionWorkshopRuntimeConfig(c));}
});
test('Hybrid and AI help modes retain three cycles without requiring teacher-authored hints; legacy untouched',()=>{
  for(const mode of ['HYBRID','DANIELA_AI']) { const c=config();c.hintGenerationMode=mode;delete (c as any).maxHints;delete (c.phases[0].items[0] as any).hints;
    validateQuestionWorkshopRuntimeConfig(c);assert.equal(c.maxHints,3); }
  const legacy={scoringPolicy:'RUBRIC_LEGACY',maxHints:1};validateQuestionWorkshopRuntimeConfig(legacy);assert.equal(legacy.maxHints,1);
});
