import crypto from 'node:crypto';
import { canonicalAuthoringJson } from './authoring-draft.js';
import { DEFAULT_MAX_ATTEMPTS_PER_ITEM, resolveResponsePolicy, resolveWorkshopLanguage, workshopLanguageLocale, workshopMessage } from '@plataforma/contracts';

const formatNumber=(value:number,language:unknown)=>new Intl.NumberFormat(workshopLanguageLocale(language),{maximumFractionDigits:4}).format(value);
const replaceTemplate=(template:string,values:Record<string,string|number>)=>template.replace(/\{([^}]+)\}/g,(_match,key)=>String(values[key]??''));

/** Inputs that change the learning purpose or the public scoring rules invalidate this artifact. */
export function pedagogicalWelcomeSourceHash(title:string,config:any,effectivePolicy:any=null):string {
  const language=resolveWorkshopLanguage(config?.language??config?.lang);
  const phases=Array.isArray(config?.phases)?config.phases:[];
  const items=phases.flatMap((phase:any,phaseIndex:number)=>(Array.isArray(phase?.items)?phase.items:[]).map((item:any,itemIndex:number)=>({
    id:item.id||`p${phaseIndex}i${itemIndex}`,question:item.question||item.q||item.prompt||'',scenario:item.scenario||'',learningPurpose:item.learningPurpose||'',
    expectedEvidence:item.expectedEvidence||'',learningGoal:phase.learningGoal||'',curriculum:item.curriculum||{},maxPoints:Number.isFinite(Number(item.maxPoints))?Number(item.maxPoints):null,
    responsePolicy:resolveResponsePolicy(config,item)||null
  })));
  const rules={
    schemaVersion:2,language,title,subjectId:config?.academicContext?.subjectId||config?.subjectId||null,objective:config?.objective||'',
    competencies:config?.competencyIds||config?.compIds||[],curriculumFocus:config?.curriculumFocus||{},rubric:(config?.rubricCriteria||[]).map((row:any)=>({name:row.name||'',description:row.description||row.desc||'',weight:row.weight||0})),
    evaluationMode:config?.evalMode||'Híbrida',minimumConfidence:config?.minConfidence??75,scoringPolicy:config?.scoringPolicy==='QUESTION_HELP_V1'||config?.responsePolicy?.version===2?'QUESTION_HELP_V1':config?.scoringPolicy||'RUBRIC_LEGACY',
    responsePolicy:config?.responsePolicy||null,maxHints:config?.maxHints??3,effectivePolicy:effectivePolicy?{
      scaleMax:effectivePolicy.scaleMax,decimals:effectivePolicy.decimals,rounding:effectivePolicy.rounding,helpFactorsBps:effectivePolicy.helpFactorsBps,
      allowAutomaticEvaluation:effectivePolicy.allowAutomaticEvaluation,allowAutomaticPublication:effectivePolicy.allowAutomaticPublication,minConfidence:effectivePolicy.minConfidence
    }:null,items
  };
  return crypto.createHash('sha256').update(canonicalAuthoringJson(rules)).digest('hex');
}

/** The v1 hash remains readable for immutable historical workshop artifacts. */
function legacyPedagogicalWelcomeSourceHash(title:string,config:any,effectivePolicy:any=null):string {
  const phases=Array.isArray(config?.phases)?config.phases:[];
  const items=phases.flatMap((phase:any,phaseIndex:number)=>(Array.isArray(phase?.items)?phase.items:[]).map((item:any,itemIndex:number)=>({
    id:item.id||`p${phaseIndex}i${itemIndex}`,question:item.question||item.q||item.prompt||'',scenario:item.scenario||'',learningPurpose:item.learningPurpose||'',
    expectedEvidence:item.expectedEvidence||'',learningGoal:phase.learningGoal||'',curriculum:item.curriculum||{},maxPoints:Number.isFinite(Number(item.maxPoints))?Number(item.maxPoints):null,
    responsePolicy:resolveResponsePolicy(config,item)||null
  })));
  const rules={schemaVersion:1,title,subjectId:config?.academicContext?.subjectId||config?.subjectId||null,objective:config?.objective||'',
    competencies:config?.competencyIds||config?.compIds||[],curriculumFocus:config?.curriculumFocus||{},rubric:(config?.rubricCriteria||[]).map((row:any)=>({name:row.name||'',description:row.description||row.desc||'',weight:row.weight||0})),
    evaluationMode:config?.evalMode||'Híbrida',minimumConfidence:config?.minConfidence??75,scoringPolicy:config?.scoringPolicy==='QUESTION_HELP_V1'||config?.responsePolicy?.version===2?'QUESTION_HELP_V1':config?.scoringPolicy||'RUBRIC_LEGACY',
    responsePolicy:config?.responsePolicy||null,maxHints:config?.maxHints??3,effectivePolicy:effectivePolicy?{
      scaleMax:effectivePolicy.scaleMax,decimals:effectivePolicy.decimals,rounding:effectivePolicy.rounding,helpFactorsBps:effectivePolicy.helpFactorsBps,
      allowAutomaticEvaluation:effectivePolicy.allowAutomaticEvaluation,allowAutomaticPublication:effectivePolicy.allowAutomaticPublication,minConfidence:effectivePolicy.minConfidence
    }:null,items};
  return crypto.createHash('sha256').update(canonicalAuthoringJson(rules)).digest('hex');
}

export function pedagogicalWelcomeFacts(title:string,config:any,effectivePolicy:any=null) {
  const language=resolveWorkshopLanguage(config?.language??config?.lang);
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
  const attemptText=attempts.length?(language==='es'
    ?attempts.length===1?`${attempts[0]} respuestas evaluables por pregunta`:`entre ${attempts[0]} y ${attempts.at(-1)} respuestas evaluables, según la pregunta`
    :language==='en'?attempts.length===1?`${attempts[0]} assessable response per question`:`between ${attempts[0]} and ${attempts.at(-1)} assessable responses, depending on the question`
      :language==='fr'?attempts.length===1?`${attempts[0]} réponse évaluable par question`:`entre ${attempts[0]} et ${attempts.at(-1)} réponses évaluables, selon la question`
        :attempts.length===1?`${attempts[0]} resposta avaliável por questão`:`entre ${attempts[0]} e ${attempts.at(-1)} respostas avaliáveis, conforme a questão`):null;
  let helpFactorText='';
  if(factors.length&&helpLimit>0){
    const labels=language==='en'?['no help',...factors.slice(1).map((_,index)=>`hint ${index+1}`)]:language==='fr'?['sans aide',...factors.slice(1).map((_,index)=>`indice ${index+1}`)]:language==='pt'?['sem ajuda',...factors.slice(1).map((_,index)=>`dica ${index+1}`)]:['sin ayuda',...factors.slice(1).map((_,index)=>`ayuda ${index+1}`)];
    const formatted=factors.map((factor:number,index:number)=>`${labels[index]||`level ${index}`} ${formatNumber(factor,language)} %`).join(', ');
    helpFactorText=factors.every(value=>value===factors[0])
      ?replaceTemplate(workshopMessage(language,'helpFactorsConstant'),{factor:formatNumber(factors[0],language)})
      :replaceTemplate(workshopMessage(language,'helpFactorsSentence'),{factors:formatted});
  }
  const scoringText=totalPoints!==null&&scaleMax!==null
    ?replaceTemplate(workshopMessage(language,'pointsSentence'),{points:formatNumber(totalPoints,language),scale:formatNumber(scaleMax,language)})
    :scaleMax!==null?(language==='en'?`The score uses the current scale from 0 to ${formatNumber(scaleMax,language)}; no points are set per question in this version.`:language==='fr'?`La note suit l’échelle actuelle de 0 à ${formatNumber(scaleMax,language)} ; aucun point par question n’est défini dans cette version.`:language==='pt'?`A nota usa a escala atual de 0 a ${formatNumber(scaleMax,language)}; esta versão não define pontos por questão.`:`La nota se expresa en la escala vigente de 0 a ${formatNumber(scaleMax,language)}; no hay puntos por pregunta definidos en esta versión.`)
      :(language==='en'?'Assessment follows the criteria and weights in the published rubric; check your score and scale when you finish.':language==='fr'?'L’évaluation suit les critères et les pondérations du barème publié ; consultez votre note et son échelle à la fin.':language==='pt'?'A avaliação segue os critérios e pesos da rubrica publicada; confira sua nota e a escala ao finalizar.':'La evaluación sigue los criterios y pesos de la rúbrica publicada; consulta la nota y su escala al finalizar.');
  const evaluationMode=String(config?.evalMode||'Híbrida');
  const localizedMode=language==='en'?evaluationMode==='Manual'?'manual':evaluationMode==='Automática'?'automatic':'hybrid'
    :language==='fr'?evaluationMode==='Manual'?'manuelle':evaluationMode==='Automática'?'automatique':'hybride'
      :language==='pt'?evaluationMode==='Manual'?'manual':evaluationMode==='Automática'?'automática':'híbrida':evaluationMode;
  const publicHelpLimit=helpLimit>0?replaceTemplate(workshopMessage(language,'helpLimitSentence'),{count:helpLimit}):workshopMessage(language,'helpNone');
  const factText=[scoringText,
      replaceTemplate(workshopMessage(language,'evaluationSentence'),{mode:localizedMode}),
      attemptText?replaceTemplate(workshopMessage(language,'attemptsSentence'),{attempts:attemptText}):null,
      publicHelpLimit,
      helpFactorText||null].filter(Boolean).join(' ');
  const publicRules={
    objective:String(config?.objective||'').trim()||null,totalPoints,scaleMax,evaluationMode,
    attemptText,helpLimit,factors,helpFactorText,
    helpFactorsPublic:factors.length>0
  };
  return {language,title,objective:String(config?.objective||'').trim(),totalPoints,scaleMax,evaluationMode,attemptText,
    helpLimit,factors,helpFactorText,itemCount:items.length,publicRules,
    factText};
}

export function pedagogicalWelcomeText(opening:string,facts:ReturnType<typeof pedagogicalWelcomeFacts>):string {
  const language=resolveWorkshopLanguage(facts.language);
  const intro=opening.trim().replace(/^¡?hola[^.!?]*[.!?]\s*/i,'').trim();
  const objective=facts.objective?`${workshopMessage(language,'objectiveLabel')} ${facts.objective.replace(/[.!?]+$/,'')}.`:'';
  const openingParagraph=[intro,objective].filter(Boolean).join(' ');
  const learningAndRules=[facts.factText,workshopMessage(language,'learningEncouragement')].filter(Boolean).join(' ');
  return [openingParagraph,learningAndRules].filter(Boolean).join('\n\n');
}

export function currentPedagogicalWelcome(config:any,title:string) {
  const artifact=config?.pedagogicalWelcome;
  if(!artifact||![1,2].includes(artifact.schemaVersion)||typeof artifact.text!=='string'||!artifact.text.trim())return null;
  const policy=config?.assessmentPolicySnapshot?.policy||null;
  const expected=artifact.schemaVersion===1?legacyPedagogicalWelcomeSourceHash(title,config,policy):pedagogicalWelcomeSourceHash(title,config,policy);
  return artifact.sourceHash===expected?artifact:null;
}

/** Return messages for a new chat only. Reads the stored artifact and never calls an LLM. */
export function initialPedagogicalWelcomeLog(config:any,title:string,now=Date.now()) {
  const artifact=currentPedagogicalWelcome(config,title);
  const greetingLanguage=artifact?.schemaVersion===1?'es':config?.language??config?.lang;
  const entries:any[]=[{role:'ai',text:workshopMessage(greetingLanguage,'greeting'),timestamp:now,messageType:'GREETING'}];
  if(artifact)entries.push({role:'ai',text:artifact.text,timestamp:now+1,messageType:'WELCOME',welcomeVersion:artifact.schemaVersion,
    publicRules:artifact.publicRules||null});
  return entries;
}
