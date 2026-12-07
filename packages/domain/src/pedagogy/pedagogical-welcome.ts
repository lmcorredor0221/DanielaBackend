import crypto from 'node:crypto';
import { canonicalAuthoringJson } from './authoring-draft.js';
import { DEFAULT_MAX_ATTEMPTS_PER_ITEM, resolveResponsePolicy } from '@plataforma/contracts';

const numberEs=(value:number)=>new Intl.NumberFormat('es-CO',{maximumFractionDigits:4}).format(value);

/** Inputs that change the learning purpose or the public scoring rules invalidate this artifact. */
export function pedagogicalWelcomeSourceHash(title:string,config:any,effectivePolicy:any=null):string {
  const phases=Array.isArray(config?.phases)?config.phases:[];
  const items=phases.flatMap((phase:any,phaseIndex:number)=>(Array.isArray(phase?.items)?phase.items:[]).map((item:any,itemIndex:number)=>({
    id:item.id||`p${phaseIndex}i${itemIndex}`,question:item.question||item.q||item.prompt||'',scenario:item.scenario||'',learningPurpose:item.learningPurpose||'',
    expectedEvidence:item.expectedEvidence||'',learningGoal:phase.learningGoal||'',curriculum:item.curriculum||{},maxPoints:Number.isFinite(Number(item.maxPoints))?Number(item.maxPoints):null,
    responsePolicy:resolveResponsePolicy(config,item)||null
  })));
  const rules={
    schemaVersion:1,title,subjectId:config?.academicContext?.subjectId||config?.subjectId||null,objective:config?.objective||'',
    competencies:config?.competencyIds||config?.compIds||[],curriculumFocus:config?.curriculumFocus||{},rubric:(config?.rubricCriteria||[]).map((row:any)=>({name:row.name||'',description:row.description||row.desc||'',weight:row.weight||0})),
    evaluationMode:config?.evalMode||'Híbrida',minimumConfidence:config?.minConfidence??75,scoringPolicy:config?.scoringPolicy==='QUESTION_HELP_V1'||config?.responsePolicy?.version===2?'QUESTION_HELP_V1':config?.scoringPolicy||'RUBRIC_LEGACY',
    responsePolicy:config?.responsePolicy||null,maxHints:config?.maxHints??3,effectivePolicy:effectivePolicy?{
      scaleMax:effectivePolicy.scaleMax,decimals:effectivePolicy.decimals,rounding:effectivePolicy.rounding,helpFactorsBps:effectivePolicy.helpFactorsBps,
      allowAutomaticEvaluation:effectivePolicy.allowAutomaticEvaluation,allowAutomaticPublication:effectivePolicy.allowAutomaticPublication,minConfidence:effectivePolicy.minConfidence
    }:null,items
  };
  return crypto.createHash('sha256').update(canonicalAuthoringJson(rules)).digest('hex');
}

export function pedagogicalWelcomeFacts(title:string,config:any,effectivePolicy:any=null) {
  const items=(config?.phases||[]).flatMap((phase:any)=>(phase.items||[]));
  const questionHelp=config?.scoringPolicy==='QUESTION_HELP_V1'||config?.responsePolicy?.version===2;
  const hasExplicitPoints=items.length>0&&items.every((item:any)=>Number.isFinite(Number(item.maxPoints))&&Number(item.maxPoints)>0);
  const totalPoints=questionHelp&&hasExplicitPoints?items.reduce((sum:number,item:any)=>sum+Number(item.maxPoints),0):null;
  const scaleMax=Number.isFinite(Number(effectivePolicy?.scaleMax))?Number(effectivePolicy.scaleMax):null;
  const resolved:any[]=items.map((item:any)=>resolveResponsePolicy(config,item)).filter(Boolean);
  const attempts:number[]=[...new Set<number>(resolved.map((policy:any)=>Number(policy.maxAttemptsPerItem||DEFAULT_MAX_ATTEMPTS_PER_ITEM)))].sort((a,b)=>a-b);
  const helpLimits:number[]=[...new Set<number>(resolved.map((policy:any)=>Number(policy.maxHelpDeliveries??3)))].sort((a,b)=>a-b);
  const legacyHelpLimit=Number(config?.maxHints??3);
  const helpLimit=resolved.length?(helpLimits.at(-1)??3):legacyHelpLimit;
  const factors:number[]=Array.isArray(effectivePolicy?.helpFactorsBps)?effectivePolicy.helpFactorsBps.map((value:number)=>Number(value)/100):[];
  const attemptText=attempts.length?(attempts.length===1?`${attempts[0]} respuestas evaluables por pregunta`:`entre ${attempts[0]} y ${attempts.at(-1)} respuestas evaluables, según la pregunta`):null;
  let helpFactorText='';
  if(factors.length&&helpLimit>0){
    const labels=['sin ayuda',...factors.slice(1).map((_,index)=>`ayuda ${index+1}`)];
    const formatted=factors.map((factor:number,index:number)=>`${labels[index]||`nivel ${index}`} ${numberEs(factor)} %`).join(', ');
    helpFactorText=factors.every(value=>value===factors[0])
      ?`La política vigente mantiene el mismo factor de puntaje en todos los niveles de ayuda (${numberEs(factors[0])} %).`
      :`Los factores de puntaje configurados son: ${formatted}; la aplicación sigue la rúbrica y la política de cada pregunta.`;
  }
  const scoringText=totalPoints!==null&&scaleMax!==null
    ?`Este taller suma ${numberEs(totalPoints)} puntos y la nota se expresa de 0 a ${numberEs(scaleMax)}.`
    :scaleMax!==null?`La nota se expresa en la escala vigente de 0 a ${numberEs(scaleMax)}; no hay puntos por pregunta definidos en esta versión.`
      :'La evaluación sigue los criterios y pesos de la rúbrica publicada; consulta la nota y su escala al finalizar.';
  const publicRules={
    objective:String(config?.objective||'').trim()||null,totalPoints,scaleMax,evaluationMode:String(config?.evalMode||'Híbrida'),
    attemptText,helpLimit,factors,helpFactorText,
    helpFactorsPublic:factors.length>0
  };
  return {title,objective:String(config?.objective||'').trim(),totalPoints,scaleMax,evaluationMode:String(config?.evalMode||'Híbrida'),attemptText,
    helpLimit,factors,helpFactorText,itemCount:items.length,publicRules,
    factText:[scoringText,
      `La evaluación es ${String(config?.evalMode||'Híbrida').toLowerCase()} y sigue los criterios y pesos de la rúbrica publicada.`,
      attemptText?`Cada pregunta permite ${attemptText}.`:null,
      helpLimit>0?`Puedes solicitar hasta ${helpLimit} ${helpLimit===1?'pista':'pistas'} por pregunta.`:'Este taller no tiene pistas configuradas.',
      helpFactorText||null].filter(Boolean).join(' ')};
}

export function pedagogicalWelcomeText(opening:string,facts:ReturnType<typeof pedagogicalWelcomeFacts>):string {
  const intro=opening.trim().replace(/^¡?hola[^.!?]*[.!?]\s*/i,'').trim();
  const objective=facts.objective?`El propósito es ${facts.objective.replace(/[.!?]+$/,'')}.`:'';
  const openingParagraph=[intro,objective].filter(Boolean).join(' ');
  const learningAndRules=[facts.factText,'Este taller también es un espacio para aprender: puedes equivocarte, revisar tus ideas y pedir pistas sin temor. Daniela te orientará sin revelar la respuesta.'].filter(Boolean).join(' ');
  return [openingParagraph,learningAndRules].filter(Boolean).join('\n\n');
}

export function currentPedagogicalWelcome(config:any,title:string) {
  const artifact=config?.pedagogicalWelcome;
  if(!artifact||artifact.schemaVersion!==1||typeof artifact.text!=='string'||!artifact.text.trim())return null;
  const policy=config?.assessmentPolicySnapshot?.policy||null;
  const expected=pedagogicalWelcomeSourceHash(title,config,policy);
  return artifact.sourceHash===expected?artifact:null;
}

/** Return messages for a new chat only. Reads the stored artifact and never calls an LLM. */
export function initialPedagogicalWelcomeLog(config:any,title:string,now=Date.now()) {
  const entries:any[]=[{role:'ai',text:'¡Hola! Soy Daniela. Me alegra acompañarte en este taller.',timestamp:now,messageType:'GREETING'}];
  const artifact=currentPedagogicalWelcome(config,title);
  if(artifact)entries.push({role:'ai',text:artifact.text,timestamp:now+1,messageType:'WELCOME',welcomeVersion:artifact.schemaVersion,
    publicRules:artifact.publicRules||null});
  return entries;
}
