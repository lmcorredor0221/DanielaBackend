import type { ProviderAdapter } from '../gateway/ai-gateway.js';

/**
 * MockProviderAdapter para entornos de prueba y ejecución determinista local.
 */
export class MockProviderAdapter implements ProviderAdapter {
  public providerName = 'mock-provider';
  public defaultModel = 'mock-gpt-4o';

  async complete(params: {
    systemPrompt: string;
    userPrompt: string;
    maxTokens: number;
    temperature?: number;
    cacheKey?: string;
    signal?: AbortSignal;
  }): Promise<{
    text: string;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    latencyMs: number;
    simulated: boolean;
    finishReason: string;
  }> {
    const inputTokens = Math.ceil((params.systemPrompt.length + params.userPrompt.length) / 4);
    const cachedTokens = params.cacheKey ? Math.ceil(params.systemPrompt.length / 4) : 0;
    const outputTokens = 120;
    const latencyMs = 50;

    const fullPrompt=params.systemPrompt+'\n'+params.userPrompt;
    if(/clave opening/.test(params.systemPrompt)){
      return {text:JSON.stringify({opening:'En este taller avanzarás paso a paso para practicar lo que ya sabes y descubrir nuevas ideas.'}),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
    }
    if (/"format"\s*:\s*\{\s*"review"\s*:/.test(params.userPrompt)) {
      return {text:JSON.stringify({review:{status:'PASS',issues:[]}}),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
    }
    try {
      const assessment=JSON.parse(params.userPrompt);
      if(assessment?.item&&assessment?.format&&Array.isArray(assessment.format.requirements)){
        const spec=structuredClone(assessment.format);
        const activity=assessment.item.activityPlan;
        const criterionId=activity?.criterionIds?.[0];
        const evidenceId=activity?.evidenceUnits?.[0]?.id;
        if(criterionId&&evidenceId)spec.requirements=spec.requirements.map((requirement:any)=>({...requirement,criterionId,evidenceIds:[evidenceId]}));
        return {text:JSON.stringify({assessmentSpec:spec}),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
      }
    } catch {}
    if (/AuthoringAgent|selective_generation|reparaci[oó]n|ETAPA (?:DESIGN|RUBRIC|QUESTIONS_PHASE|QUESTION_ITEM|COHERENCE_REVIEW):/i.test(fullPrompt)) {
      if(/ETAPA COHERENCE_REVIEW:/.test(fullPrompt))return {text:JSON.stringify({review:{status:'PASS',issues:[]}}),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
      if(/ETAPA DESIGN:/.test(fullPrompt)){
        let config:any={};
        const rawConfig=params.userPrompt.match(/Configuración docente actual:\n([\s\S]*?)\n\nFoco curricular seleccionado/);
        try{if(rawConfig)config=JSON.parse(rawConfig[1]);}catch{}
        const focus=config.curriculumFocus||{};
        const selected={competencyIds:focus.competencyIds?.length?focus.competencyIds:(config.competencyIds||config.compIds||[]),
          learningObjectiveIds:focus.learningObjectiveIds||[],conceptIds:focus.conceptIds||[],achievementCriterionIds:focus.achievementCriterionIds||[]};
        const rows=Object.entries(selected).flatMap(([key,ids]:any)=>ids.map((id:string)=>({key,id})));
        const requested=Number(fullPrompt.match(/exclusivamente\s+(\d+)\s+preguntas/i)?.[1]);
        const configuredPhases=Number(config.generationConstraints?.phaseCount);
        const totalActivities=requested>0?Math.min(40,requested):Math.max(3,Math.min(5,rows.length||3));
        const count=configuredPhases>0?Math.min(8,configuredPhases):(requested>0?1:totalActivities);
        const phasePlan=Array.from({length:count},(_,phaseIndex)=>{
          const start=Math.floor(phaseIndex*totalActivities/count),end=Math.floor((phaseIndex+1)*totalActivities/count);
          const activities=Array.from({length:Math.max(1,end-start)},(_,localIndex)=>{
            const activityIndex=start+localIndex;
            const assigned=rows.filter((_,rowIndex)=>rowIndex%totalActivities===activityIndex);
            const activityId=`act_mock_${activityIndex+1}`;
            const role=activityIndex===0?'FOUNDATION':activityIndex===totalActivities-1?'TRANSFER':'PRACTICE';
            const difficultyBand=activityIndex===0?'FOUNDATION':activityIndex===totalActivities-1?'TRANSFER':'GUIDED';
            const curriculum:any={competencyIds:[],learningObjectiveIds:[],conceptIds:[],achievementCriterionIds:[]};
            for(const row of assigned)curriculum[row.key].push(row.id);
            return {activityId,role,purpose:`Desarrollar el paso ${activityIndex+1} de la secuencia`,cognitiveOperation:activityIndex===0?'identificar':activityIndex===totalActivities-1?'transferir':'relacionar',
              evidenceUnits:[{id:`ev_mock_${activityIndex+1}`,description:'Respuesta observable de la actividad'}],criterionIds:['crit1'],curriculum,
              caseFactIds:[],
              prerequisiteActivityIds:activityIndex?[`act_mock_${activityIndex}`]:[],difficultyBand,
              responseDemand:{version:2,product:'Una respuesta directa que identifique o aplique el concepto.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
              preparation:{assumedKnowledge:[],newLearning:`Practicar el paso ${activityIndex+1}`,support:'Ejemplo breve y guía contextual.',rationale:'Presentar una demanda principal por actividad.',contextActivityIds:[]}};
          });
          const band=phaseIndex===0?'FOUNDATION':phaseIndex===count-1?'TRANSFER':'GUIDED';
          return {name:`Fase ${phaseIndex+1}`,learningGoal:`Practica el paso ${phaseIndex+1} del objetivo`,difficultyBand:band,itemCount:activities.length,activities};
        });
        return {text:JSON.stringify({design:{pedagogicalDesignVersion:2,caseLedgerVersion:1,caseAnchor:'',caseFactLedger:[],title:config.title||'Taller de práctica',objective:config.objective||'Practicar el objetivo del taller',phasePlan}}),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
      }
      if(/ETAPA RUBRIC:/.test(fullPrompt))return {text:JSON.stringify({rubricCriteria:[{id:'crit1',name:'Comprensión',weight:100,desc:'Reconoce el concepto y lo aplica correctamente.'}]}),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
      if(/ETAPA QUESTION_ITEM:/.test(fullPrompt)){
        let activity:any={};const match=params.userPrompt.match(/Ficha de actividad congelada: (\{[^\r\n]*\})/);
        try{if(match)activity=JSON.parse(match[1]);}catch{}
        const item={activityId:activity.activityId||'act_mock_1',scenario:'Una igualdad se mantiene verdadera cuando ambos lados tienen el mismo valor.',
          learningPurpose:activity.purpose||'Reconocer una solución que satisface una igualdad.',cognitiveOperation:activity.cognitiveOperation||'Identificar',
          expectedEvidence:activity.evidenceUnits?.map((unit:any)=>unit.description).join('; ')||'Valor que mantiene verdadera la igualdad.',
          question:'¿Cuál es el valor de x en x + 2 = 5?',expectedSolution:'x = 3',expectedAnswerRegexes:['\\b3\\b'],
          mathVerification:{kind:'NUMERIC',expectedExpression:'3'},
          hints:['¿Qué operación deshace la suma de 2?','Aplica esa operación a ambos lados de la igualdad.','Comprueba si 3 + 2 es igual a 5.'],
          explanation:'Al restar 2 a ambos lados se obtiene x = 3; al sustituir, 3 + 2 = 5.'};
        return {text:JSON.stringify({item}),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
      }
      if(/ETAPA QUESTIONS_PHASE:/.test(fullPrompt)){
        let phase:any={};const match=params.userPrompt.match(/Fase con actividades planificadas: (\{[\s\S]*?\})\nDiseño:/);
        try{if(match)phase=JSON.parse(match[1]);}catch{}
        return {text:JSON.stringify({phase:{name:phase.name||'Fase',learningGoal:phase.learningGoal||'Practicar el objetivo',difficultyBand:phase.difficultyBand||'FOUNDATION',items:(phase.activities||[]).map((activity:any,index:number)=>({activityId:activity.activityId,scenario:'Situación breve de práctica.',learningPurpose:activity.purpose,cognitiveOperation:activity.cognitiveOperation,expectedEvidence:activity.evidenceUnits?.[0]?.description||'Respuesta observable',question:'¿Qué identificas en esta situación?',expectedSolution:'La idea principal del caso.',expectedAnswerRegexes:[],hints:['Observa el dato principal.','Relaciona el concepto con el caso.','Explica la relación con tus palabras.'],explanation:'La respuesta retoma el dato principal de la situación.'}))}}),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
      }
      if (/TAREA:\s*Genera o regenera las pistas para los ítems del taller sin modificar preguntas ni rúbrica\./i.test(params.userPrompt)) {
        return {
          text: JSON.stringify({
            reply: {
              phases: [{
                name: 'Fase 1',
                items: [{
                  question: 'Pregunta base conservada',
                  hints: ['Pista mock 1', 'Pista mock 2', 'Pista mock 3']
                }]
              }]
            }
          }),
          inputTokens, outputTokens, cachedTokens, latencyMs, simulated: true, finishReason: 'stop'
        };
      }
      return {
        text: JSON.stringify({
          reply: {
            title: 'Taller Generado por Mock',
            objective: 'Desarrollar competencias de prueba con rigor conceptual',
            competencyNames: ['Razonamiento algebraico'],
            concepts: 'Ecuaciones lineales',
            prereq: 'Operaciones aritméticas básicas',
            outOfScope: 'Ecuaciones cuadráticas',
            interaction: 'Guía socrática paso a paso sin revelar la solución.',
            explainWhen: 'Cuando el estudiante solicite aclaración o falle dos intentos.',
            hintsPolicy: 'Tres pistas graduales sin revelar la respuesta.',
            maxHints: 3,
            feedback: 'Reconoce el avance y orienta el siguiente intento.',
            adapt: 'Aumenta la dificultad tras una respuesta autónoma correcta.',
            evidences: 'Respuesta, razonamiento, intentos y ayudas utilizadas.',
            recheck: 'Resolver una ecuación lineal de transferencia sin ayudas.',
            achievement: 'Resuelve correctamente al menos el 80 % de las fases.',
            evalMode: 'Híbrida',
            exampleQ: 'Si x + 2 = 5, ¿qué operación permite despejar x?',
            exampleA: 'Restar 2 a ambos lados; x = 3.',
            rubricCriteria: [
              { id: 'crit1', name: 'Planteamiento', weight: 50, desc: 'Planteamiento formal' },
              { id: 'crit2', name: 'Resolución', weight: 50, desc: 'Resolución precisa' }
            ],
            phases: [{
              name: 'Fase 1',
              items: [{
                question: '¿Cuál es el valor de x en x + 2 = 5?',
                expectedAnswerRegexes: ['3'],
                hints: ['Resta 2 a ambos lados', 'Opera los términos constantes', 'Obtén x = 3'],
                explanation: 'x = 5 - 2 = 3'
              }]
            }]
          }
        }),
        inputTokens, outputTokens, cachedTokens, latencyMs, simulated: true, finishReason: 'stop'
      };
    }

    return {
      text: `[Respuesta generada para: ${params.userPrompt.substring(0, 30)}...]`,
      inputTokens,
      outputTokens,
      cachedTokens,
      latencyMs,
      simulated: true,
      finishReason: 'stop'
    };
  }
}
