import type { ProviderAdapter } from '../gateway/ai-gateway.js';

const MOCK_WORKSHOP_TRANSLATIONS:Record<string,Record<string,string>>={
  en:{
    'En este taller avanzarás paso a paso para practicar lo que ya sabes y descubrir nuevas ideas.':'In this workshop, you will move step by step, practice what you know, and discover new ideas.',
    'Desarrollar el paso 1 de la secuencia':'Develop step 1 of the sequence','identificar':'identify','transferir':'transfer','relacionar':'connect',
    'Respuesta observable de la actividad':'Observable response to the activity','Una respuesta directa que identifique o aplique el concepto.':'A direct response that identifies or applies the concept.',
    'Practicar el paso 1':'Practice step 1','Ejemplo breve y guía contextual.':'Brief example and contextual guidance.','Presentar una demanda principal por actividad.':'Present one main task per activity.',
    'Fase 1':'Phase 1','Practica el paso 1 del objetivo':'Practice step 1 of the objective','Taller de práctica':'Practice workshop','Practicar el objetivo del taller':'Practice the workshop objective',
    'Comprensión':'Understanding','Reconoce el concepto y lo aplica correctamente.':'Recognizes the concept and applies it correctly.',
    'Una igualdad se mantiene verdadera cuando ambos lados tienen el mismo valor.':'An equation remains true when both sides have the same value.',
    'Reconocer una solución que satisface una igualdad.':'Recognize a solution that satisfies an equation.','Identificar':'Identify','Valor que mantiene verdadera la igualdad.':'Value that keeps the equation true.',
    '¿Cuál es el valor de x en x + 2 = 5?':'What is the value of x in x + 2 = 5?','¿Qué operación deshace la suma de 2?':'Which operation reverses adding 2?',
    'Aplica esa operación a ambos lados de la igualdad.':'Apply that operation to both sides of the equation.','Comprueba si 3 + 2 es igual a 5.':'Check whether 3 + 2 equals 5.',
    'Al restar 2 a ambos lados se obtiene x = 3; al sustituir, 3 + 2 = 5.':'Subtracting 2 from both sides gives x = 3; substituting it gives 3 + 2 = 5.',
    'Practicar el objetivo':'Practice the objective','Situación breve de práctica.':'Brief practice scenario.','Respuesta observable':'Observable response',
    '¿Qué identificas en esta situación?':'What do you identify in this situation?','La idea principal del caso.':'The main idea of the case.',
    'Observa el dato principal.':'Look at the main fact.','Relaciona el concepto con el caso.':'Connect the concept to the case.','Explica la relación con tus palabras.':'Explain the connection in your own words.',
    'La respuesta retoma el dato principal de la situación.':'The response uses the main fact from the scenario.',
    'Pregunta base conservada':'Preserved base question','Pista mock 1':'Mock hint 1','Pista mock 2':'Mock hint 2','Pista mock 3':'Mock hint 3',
    'Taller Generado por Mock':'Mock-generated workshop','Desarrollar competencias de prueba con rigor conceptual':'Develop test competencies with conceptual rigor',
    'Razonamiento algebraico':'Algebraic reasoning','Ecuaciones lineales':'Linear equations','Operaciones aritméticas básicas':'Basic arithmetic operations','Ecuaciones cuadráticas':'Quadratic equations',
    'Guía socrática paso a paso sin revelar la solución.':'Step-by-step Socratic guidance without revealing the solution.',
    'Cuando el estudiante solicite aclaración o falle dos intentos.':'When the student asks for clarification or has two unsuccessful attempts.',
    'Tres pistas graduales sin revelar la respuesta.':'Three gradual hints without revealing the answer.','Reconoce el avance y orienta el siguiente intento.':'Acknowledge progress and guide the next attempt.',
    'Aumenta la dificultad tras una respuesta autónoma correcta.':'Increase difficulty after a correct independent response.','Respuesta, razonamiento, intentos y ayudas utilizadas.':'Response, reasoning, attempts, and help used.',
    'Resolver una ecuación lineal de transferencia sin ayudas.':'Solve a transfer linear equation without help.','Resuelve correctamente al menos el 80 % de las fases.':'Correctly solve at least 80% of the phases.',
    'Híbrida':'Hybrid','Si x + 2 = 5, ¿qué operación permite despejar x?':'If x + 2 = 5, which operation isolates x?',
    'Restar 2 a ambos lados; x = 3.':'Subtract 2 from both sides; x = 3.','Planteamiento':'Setup','Planteamiento formal':'Formal setup','Resolución':'Solution','Resolución precisa':'Accurate solution',
    'Resta 2 a ambos lados':'Subtract 2 from both sides','Opera los términos constantes':'Simplify the constant terms','Obtén x = 3':'Obtain x = 3','x = 5 - 2 = 3':'x = 5 - 2 = 3'
  },
  fr:{
    'En este taller avanzarás paso a paso para practicar lo que ya sabes y descubrir nuevas ideas.':'Dans cet atelier, vous avancerez étape par étape pour mettre en pratique vos acquis et découvrir de nouvelles idées.',
    'Desarrollar el paso 1 de la secuencia':'Développer l’étape 1 de la séquence','identificar':'identifier','transferir':'transférer','relacionar':'relier',
    'Respuesta observable de la actividad':'Réponse observable à l’activité','Una respuesta directa que identifique o aplique el concepto.':'Une réponse directe qui identifie ou applique le concept.',
    'Practicar el paso 1':'Pratiquer l’étape 1','Ejemplo breve y guía contextual.':'Exemple bref et accompagnement contextualisé.','Presentar una demanda principal por actividad.':'Présenter une tâche principale par activité.',
    'Fase 1':'Étape 1','Practica el paso 1 del objetivo':'Pratiquez l’étape 1 de l’objectif','Taller de práctica':'Atelier de pratique','Practicar el objetivo del taller':'Pratiquer l’objectif de l’atelier',
    'Comprensión':'Compréhension','Reconoce el concepto y lo aplica correctamente.':'Reconnaît le concept et l’applique correctement.',
    'Una igualdad se mantiene verdadera cuando ambos lados tienen el mismo valor.':'Une égalité reste vraie lorsque ses deux membres ont la même valeur.',
    'Reconocer una solución que satisface una igualdad.':'Reconnaître une solution qui satisfait une égalité.','Identificar':'Identifier','Valor que mantiene verdadera la igualdad.':'Valeur qui maintient l’égalité.',
    '¿Cuál es el valor de x en x + 2 = 5?':'Quelle est la valeur de x dans x + 2 = 5 ?','¿Qué operación deshace la suma de 2?':'Quelle opération annule l’addition de 2 ?',
    'Aplica esa operación a ambos lados de la igualdad.':'Appliquez cette opération aux deux membres de l’égalité.','Comprueba si 3 + 2 es igual a 5.':'Vérifiez si 3 + 2 est égal à 5.',
    'Al restar 2 a ambos lados se obtiene x = 3; al sustituir, 3 + 2 = 5.':'En soustrayant 2 aux deux membres, on obtient x = 3 ; en remplaçant x, 3 + 2 = 5.',
    'Practicar el objetivo':'Pratiquer l’objectif','Situación breve de práctica.':'Brève situation d’entraînement.','Respuesta observable':'Réponse observable',
    '¿Qué identificas en esta situación?':'Que relevez-vous dans cette situation ?','La idea principal del caso.':'L’idée principale du cas.',
    'Observa el dato principal.':'Observez le fait principal.','Relaciona el concepto con el caso.':'Reliez le concept au cas.','Explica la relación con tus palabras.':'Expliquez le lien avec vos propres mots.',
    'La respuesta retoma el dato principal de la situación.':'La réponse reprend le fait principal de la situation.',
    'Pregunta base conservada':'Question initiale conservée','Pista mock 1':'Indice simulé 1','Pista mock 2':'Indice simulé 2','Pista mock 3':'Indice simulé 3',
    'Taller Generado por Mock':'Atelier généré par le simulateur','Desarrollar competencias de prueba con rigor conceptual':'Développer des compétences de test avec rigueur conceptuelle',
    'Razonamiento algebraico':'Raisonnement algébrique','Ecuaciones lineales':'Équations linéaires','Operaciones aritméticas básicas':'Opérations arithmétiques de base','Ecuaciones cuadráticas':'Équations du second degré',
    'Guía socrática paso a paso sin revelar la solución.':'Accompagnement socratique étape par étape sans révéler la solution.',
    'Cuando el estudiante solicite aclaración o falle dos intentos.':'Lorsque l’étudiant demande une précision ou échoue deux fois.',
    'Tres pistas graduales sin revelar la respuesta.':'Trois indices progressifs sans révéler la réponse.','Reconoce el avance y orienta el siguiente intento.':'Reconnaître les progrès et guider la tentative suivante.',
    'Aumenta la dificultad tras una respuesta autónoma correcta.':'Augmenter la difficulté après une réponse autonome correcte.','Respuesta, razonamiento, intentos y ayudas utilizadas.':'Réponse, raisonnement, tentatives et aides utilisées.',
    'Resolver una ecuación lineal de transferencia sin ayudas.':'Résoudre une équation linéaire de transfert sans aide.','Resuelve correctamente al menos el 80 % de las fases.':'Résoudre correctement au moins 80 % des étapes.',
    'Híbrida':'Hybride','Si x + 2 = 5, ¿qué operación permite despejar x?':'Si x + 2 = 5, quelle opération permet d’isoler x ?',
    'Restar 2 a ambos lados; x = 3.':'Soustraire 2 aux deux membres ; x = 3.','Planteamiento':'Mise en place','Planteamiento formal':'Mise en place formelle','Resolución':'Résolution','Resolución precisa':'Résolution précise',
    'Resta 2 a ambos lados':'Soustrayez 2 aux deux membres','Opera los términos constantes':'Effectuez les opérations sur les constantes','Obtén x = 3':'Obtenez x = 3','x = 5 - 2 = 3':'x = 5 - 2 = 3'
  },
  pt:{
    'En este taller avanzarás paso a paso para practicar lo que ya sabes y descubrir nuevas ideas.':'Neste workshop, você avançará passo a passo, praticará o que já sabe e descobrirá novas ideias.',
    'Desarrollar el paso 1 de la secuencia':'Desenvolver a etapa 1 da sequência','identificar':'identificar','transferir':'transferir','relacionar':'relacionar',
    'Respuesta observable de la actividad':'Resposta observável da atividade','Una respuesta directa que identifique o aplique el concepto.':'Uma resposta direta que identifique ou aplique o conceito.',
    'Practicar el paso 1':'Praticar a etapa 1','Ejemplo breve y guía contextual.':'Exemplo breve e orientação contextual.','Presentar una demanda principal por actividad.':'Apresentar uma tarefa principal por atividade.',
    'Fase 1':'Etapa 1','Practica el paso 1 del objetivo':'Pratique a etapa 1 do objetivo','Taller de práctica':'Workshop de prática','Practicar el objetivo del taller':'Praticar o objetivo do workshop',
    'Comprensión':'Compreensão','Reconoce el concepto y lo aplica correctamente.':'Reconhece o conceito e o aplica corretamente.',
    'Una igualdad se mantiene verdadera cuando ambos lados tienen el mismo valor.':'Uma igualdade permanece verdadeira quando os dois lados têm o mesmo valor.',
    'Reconocer una solución que satisface una igualdad.':'Reconhecer uma solução que satisfaz uma igualdade.','Identificar':'Identificar','Valor que mantiene verdadera la igualdad.':'Valor que mantém a igualdade verdadeira.',
    '¿Cuál es el valor de x en x + 2 = 5?':'Qual é o valor de x em x + 2 = 5?','¿Qué operación deshace la suma de 2?':'Qual operação desfaz a adição de 2?',
    'Aplica esa operación a ambos lados de la igualdad.':'Aplique essa operação aos dois lados da igualdade.','Comprueba si 3 + 2 es igual a 5.':'Verifique se 3 + 2 é igual a 5.',
    'Al restar 2 a ambos lados se obtiene x = 3; al sustituir, 3 + 2 = 5.':'Subtraindo 2 dos dois lados, obtemos x = 3; substituindo, 3 + 2 = 5.',
    'Practicar el objetivo':'Praticar o objetivo','Situación breve de práctica.':'Situação breve de prática.','Respuesta observable':'Resposta observável',
    '¿Qué identificas en esta situación?':'O que você identifica nesta situação?','La idea principal del caso.':'A ideia principal do caso.',
    'Observa el dato principal.':'Observe o dado principal.','Relaciona el concepto con el caso.':'Relacione o conceito ao caso.','Explica la relación con tus palabras.':'Explique a relação com suas palavras.',
    'La respuesta retoma el dato principal de la situación.':'A resposta retoma o dado principal da situação.',
    'Pregunta base conservada':'Pergunta-base preservada','Pista mock 1':'Dica simulada 1','Pista mock 2':'Dica simulada 2','Pista mock 3':'Dica simulada 3',
    'Taller Generado por Mock':'Workshop gerado pelo simulador','Desarrollar competencias de prueba con rigor conceptual':'Desenvolver competências de teste com rigor conceitual',
    'Razonamiento algebraico':'Raciocínio algébrico','Ecuaciones lineales':'Equações lineares','Operaciones aritméticas básicas':'Operações aritméticas básicas','Ecuaciones cuadráticas':'Equações quadráticas',
    'Guía socrática paso a paso sin revelar la solución.':'Orientação socrática passo a passo sem revelar a solução.',
    'Cuando el estudiante solicite aclaración o falle dos intentos.':'Quando o estudante pedir esclarecimentos ou errar duas tentativas.',
    'Tres pistas graduales sin revelar la respuesta.':'Três dicas graduais sem revelar a resposta.','Reconoce el avance y orienta el siguiente intento.':'Reconheça o progresso e oriente a próxima tentativa.',
    'Aumenta la dificultad tras una respuesta autónoma correcta.':'Aumente a dificuldade após uma resposta autônoma correta.','Respuesta, razonamiento, intentos y ayudas utilizadas.':'Resposta, raciocínio, tentativas e ajudas utilizadas.',
    'Resolver una ecuación lineal de transferencia sin ayudas.':'Resolver uma equação linear de transferência sem ajuda.','Resuelve correctamente al menos el 80 % de las fases.':'Resolva corretamente pelo menos 80% das etapas.',
    'Híbrida':'Híbrida','Si x + 2 = 5, ¿qué operación permite despejar x?':'Se x + 2 = 5, qual operação permite isolar x?',
    'Restar 2 a ambos lados; x = 3.':'Subtrair 2 dos dois lados; x = 3.','Planteamiento':'Formulação','Planteamiento formal':'Formulação formal','Resolución':'Resolução','Resolución precisa':'Resolução precisa',
    'Resta 2 a ambos lados':'Subtraia 2 dos dois lados','Opera los términos constantes':'Opere os termos constantes','Obtén x = 3':'Obtenha x = 3','x = 5 - 2 = 3':'x = 5 - 2 = 3'
  }
};

function localizedMockJson(value:unknown,language:'es'|'en'|'fr'|'pt'):string {
  if(language==='es')return JSON.stringify(value);
  const dictionary=MOCK_WORKSHOP_TRANSLATIONS[language]||{};
  const translate=(text:string)=>{
    if(dictionary[text])return dictionary[text];
    const dynamic=[
      [/^Desarrollar el paso (\d+) de la secuencia$/,'Develop step $1 of the sequence','Développer l’étape $1 de la séquence','Desenvolver a etapa $1 da sequência'],
      [/^Practicar el paso (\d+)$/,'Practice step $1','Pratiquer l’étape $1','Praticar a etapa $1'],
      [/^Fase (\d+)$/,'Phase $1','Étape $1','Etapa $1'],
      [/^Practica el paso (\d+) del objetivo$/,'Practice step $1 of the objective','Pratiquez l’étape $1 de l’objectif','Pratique a etapa $1 do objetivo']
    ];
    for(const [pattern,en,fr,pt] of dynamic){const match=text.match(pattern as RegExp);if(match)return String(({en,fr,pt} as Record<string,string>)[language]).replace('$1',match[1]);}
    return text;
  };
  const visit=(item:any):any=>typeof item==='string'?translate(item):Array.isArray(item)?item.map(visit):item&&typeof item==='object'?Object.fromEntries(Object.entries(item).map(([key,child])=>[key,visit(child)])):item;
  return JSON.stringify(visit(value));
}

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
    const language:'es'|'en'|'fr'|'pt'=params.systemPrompt.includes('Required content language: English')?'en':params.systemPrompt.includes('Langue de contenu obligatoire : français')?'fr':params.systemPrompt.includes('Idioma de conteúdo obrigatório: português')?'pt':'es';
    if(/clave opening/.test(params.systemPrompt)){
      return {text:localizedMockJson({opening:'En este taller avanzarás paso a paso para practicar lo que ya sabes y descubrir nuevas ideas.'},language),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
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
          learningObjectiveIds:focus.learningObjectiveIds||[],conceptIds:focus.conceptIds||[],curriculumCriterionIds:focus.curriculumCriterionIds||[]};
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
            const curriculum:any={competencyIds:[],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]};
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
        return {text:localizedMockJson({design:{pedagogicalDesignVersion:2,caseLedgerVersion:1,caseAnchor:'',caseFactLedger:[],title:config.title||'Taller de práctica',objective:config.objective||'Practicar el objetivo del taller',phasePlan}},language),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
      }
      if(/ETAPA RUBRIC:/.test(fullPrompt))return {text:localizedMockJson({rubricCriteria:[{id:'crit1',name:'Comprensión',weight:100,desc:'Reconoce el concepto y lo aplica correctamente.'}]},language),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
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
        return {text:localizedMockJson({item},language),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
      }
      if(/ETAPA QUESTIONS_PHASE:/.test(fullPrompt)){
        let phase:any={};const match=params.userPrompt.match(/Fase con actividades planificadas: (\{[\s\S]*?\})\nDiseño:/);
        try{if(match)phase=JSON.parse(match[1]);}catch{}
        return {text:localizedMockJson({phase:{name:phase.name||'Fase',learningGoal:phase.learningGoal||'Practicar el objetivo',difficultyBand:phase.difficultyBand||'FOUNDATION',items:(phase.activities||[]).map((activity:any,index:number)=>({activityId:activity.activityId,scenario:'Situación breve de práctica.',learningPurpose:activity.purpose,cognitiveOperation:activity.cognitiveOperation,expectedEvidence:activity.evidenceUnits?.[0]?.description||'Respuesta observable',question:'¿Qué identificas en esta situación?',expectedSolution:'La idea principal del caso.',expectedAnswerRegexes:[],hints:['Observa el dato principal.','Relaciona el concepto con el caso.','Explica la relación con tus palabras.'],explanation:'La respuesta retoma el dato principal de la situación.'}))}},language),inputTokens,outputTokens,cachedTokens,latencyMs,simulated:true,finishReason:'stop'};
      }
      if (/TAREA:\s*Genera o regenera las pistas para los ítems del taller sin modificar preguntas ni rúbrica\./i.test(params.userPrompt)) {
        return {
          text: localizedMockJson({
            reply: {
              phases: [{
                name: 'Fase 1',
                items: [{
                  question: 'Pregunta base conservada',
                  hints: ['Pista mock 1', 'Pista mock 2', 'Pista mock 3']
                }]
              }]
            }
          },language),
          inputTokens, outputTokens, cachedTokens, latencyMs, simulated: true, finishReason: 'stop'
        };
      }
      return {
        text: localizedMockJson({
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
        },language),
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
