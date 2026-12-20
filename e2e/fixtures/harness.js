/**
 * Harness compartido para los escenarios E2E (AC-01...AC-14).
 * Provee:
 * 1. Verificación estricta de base de datos desechable antes de conectar.
 * 2. Servidor Mock de IA HTTP con contador de peticiones y bloqueo de red externa.
 * 3. Servidor Mock IdP / OIDC con contador de peticiones.
 * 4. Servidor API real escuchando en puerto efímero.
 * 5. Servidor Frontend estático de producción (dist/).
 * 6. Generación de tokens JWT de prueba (docente, estudiante, admin de tenant A y B).
 * 7. Inyección de axe-core para auditorías de accesibilidad sin violaciones críticas.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import axeCore from 'axe-core';
import { app } from '../../apps/api/dist/server.js';
import { signAccessToken } from '../../apps/api/dist/security/tokens.js';
import { generateRawRefreshToken, hashRefreshToken } from '../../apps/api/dist/security/sessions.js';
import { getDbPool, closeDbPool } from '../../apps/api/dist/db/pool.js';
import { aiService } from '../../apps/api/dist/services/ai.service.js';
import { AuthoringGenerationService } from '../../apps/api/dist/application/authoring/generation.service.js';
import { OpenAiProviderAdapter } from '@plataforma/ai-gateway';
import { assertE2EDatabaseTarget } from './database-safety.js';
import { installE2ENetworkGuard } from './network-safety.js';
import cleanupContract from '../../scripts/exec/cleanup-contract.cjs';

const { attemptCleanupSteps, createCleanupAggregate } = cleanupContract;

installE2ENetworkGuard();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');
const DIST_DIR = path.join(ROOT, 'dist');

export class E2EHarness {
  constructor() {
    this.apiServer = null;
    this.apiPort = 0;
    this.apiUrl = '';

    this.aiServer = null;
    this.aiPort = 0;
    this.aiUrl = '';
    this.aiScriptedHandler = null;
    this.aiAuthoringStageHandler = null;
    this.aiRequestCount = 0;
    this.aiRequests = [];

    this.idpServer = null;
    this.idpPort = 0;
    this.idpUrl = '';
    this.idpScriptedHandler = null;
    this.idpRequestCount = 0;
    this.idpRequests = [];

    this.webServer = null;
    this.webPort = 0;
    this.webUrl = '';

    this.pool = null;
    this.originalCreateAdapter = null;
    this.originalAiCallUsageSource = undefined;
    this.authoringWorkerTimer = null;
    this.authoringWorkerBusy = false;
    this.authoringWorkerError = null;
    this.ownedEvaluationPids = [];
  }

  async start() {
    // 1. Valida el mismo destino que getDbPool() usará, antes de SQL.
    assertE2EDatabaseTarget(process.env.TEST_DATABASE_URL, process.env.DATABASE_URL);
    this.originalAiCallUsageSource = process.env.AI_CALL_USAGE_SOURCE;
    process.env.AI_CALL_USAGE_SOURCE = 'FIXTURE';

    this.pool = getDbPool();
    await this.ensureTenant('inst_andina');

    // 2. Servidor Mock de IA con contador de solicitudes
    this.aiServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        this.aiRequestCount++;
        const record = { method: req.method, url: req.url, body, timestamp: Date.now() };
        this.aiRequests.push(record);

        if (this.aiScriptedHandler) {
          return this.aiScriptedHandler(req, res, body);
        }

        // Respuesta local con contrato válido para tutoría; ninguna llamada sale del harness.
        let userPrompt = '';
        let systemPrompt = '';
        try {
          const request = JSON.parse(body);
          userPrompt = request.messages?.find(message => message.role === 'user')?.content || '';
          systemPrompt = request.messages?.find(message => message.role === 'system')?.content || '';
        } catch { /* retain empty prompt for the neutral fixture */ }
        const tutorRequest = /WORKSHOP_SUPPORT|SUBJECT_TUTOR|socratic_guidance|socratic_hint/.test(body);
        const welcomeRequest = /pedagogical_welcome|PEDAGOGICAL_WELCOME|apertura pedagógica cálida|clave opening/i.test(body);
        const authoringStage = /Redacta ahora (?:la orientación para (?:reemplazar|añadir) una sola pregunta|la instrucción pedagógica completa para el taller solicitado)/i.test(userPrompt) ? 'INSTRUCTION_COMPOSE'
          : /ETAPA DESIGN:/i.test(userPrompt) ? 'DESIGN'
          : /ETAPA RUBRIC:/i.test(userPrompt) ? 'RUBRIC'
          : /ETAPA QUESTION_ITEM:/i.test(userPrompt) ? 'QUESTION_ITEM'
          : /ETAPA QUESTIONS_PHASE:/i.test(userPrompt) ? 'QUESTIONS_PHASE'
          : /"task"\s*:\s*"Repara (?:el diseño en su origen|únicamente los defectos comprobados)/i.test(userPrompt) ? 'PEDAGOGICAL_REPAIR'
          : /ETAPA COHERENCE_REVIEW:|Comprueba el contenido efectivo completo|"reviewUnit"\s*:\s*\{\s*"kind"\s*:\s*"(?:ITEM|RELATIONS)"/i.test(userPrompt) ? 'COHERENCE_REVIEW'
          : /Antes de redactar comprueba preparación/i.test(userPrompt) ? 'DESIGN_REVIEW'
          : /"item"\s*:\s*\{[\s\S]*"rubric"\s*:\s*\[/i.test(userPrompt) ? 'ITEM_ASSESSMENT'
          : '';
        let tutorInput = {};
        if (tutorRequest) {
          try {
            const request = JSON.parse(body);
            tutorInput = JSON.parse(request.messages?.find(message => message.role === 'user')?.content || '{}');
          } catch { /* keep the controlled neutral response */ }
        }
        const question = String(tutorInput.question || '').toLowerCase();
        const studentMessage = String(tutorInput.studentMessage || '').toLowerCase();
        const correctTutorAnswer = (question.includes('x + 2 = 5') && /\b3\b/.test(studentMessage))
          || (question.includes('permanece constante') && studentMessage.includes('constante'))
          || (question.includes('reduce a la mitad') && studentMessage.includes('cuadruplic'));
        const isHintRequest = /socratic_hint/.test(body) || Boolean(tutorInput.requestHint);
        const evaluatorRequest = /EVALUATOR AGENT/.test(body);
        let evaluatorInput = '';
        let evaluatorQuote = '3';
        let evaluatorCriteria = ['crit1', 'crit2', 'crit3'];
        if (evaluatorRequest) {
          try {
            const request = JSON.parse(body);
            evaluatorInput = request.messages?.find(message => message.role === 'user')?.content || '';
            const quoteMatch = evaluatorInput.match(/---FENCE-[a-z0-9]+---\s+("(?:\\.|[^"\\])*")\s+---FENCE-/i);
            if (quoteMatch) evaluatorQuote = JSON.parse(quoteMatch[1]);
            const ids = [...evaluatorInput.matchAll(/- Criterio \[([^\]]+)\] «([^»]*)»/g)];
            if (ids.length) evaluatorCriteria = ids.map(match => ({ id: match[1], name: match[2] }));
          } catch { /* use the small default fixture contract */ }
        }
        const tutorSourceIds = (tutorInput.retrieved || []).map(source => source.sourceId).filter(Boolean);
        let authoringPayload = null;
        try { authoringPayload = JSON.parse(userPrompt); } catch { /* stage-specific prompts may not be JSON */ }
        let activityPlan = authoringPayload?.item?.activityPlan ? structuredClone(authoringPayload.item.activityPlan) : {
          activityId: 'act_mock_1', role: 'FOUNDATION',
          purpose: 'Determinar el valor de la incógnita en una ecuación lineal sencilla.',
          cognitiveOperation: 'Identificar el valor que satisface la igualdad',
          evidenceUnits: [{ id: 'ev_mock_1', description: 'Valor que mantiene la igualdad verdadera.' }],
          criterionIds: ['crit1'],
          curriculum: { competencyIds: [], learningObjectiveIds: [], conceptIds: [], curriculumCriterionIds: [] },
          prerequisiteActivityIds: [], difficultyBand: 'FOUNDATION',
          responseDemand: { version: 2, product: 'Indicar el valor de x que hace verdadera la igualdad.', justification: 'NOT_REQUIRED', support: 'NOT_REQUIRED', procedure: 'NOT_REQUIRED' },
          preparation: { assumedKnowledge: ['Operaciones aritméticas básicas'], newLearning: 'Reconocer el valor que satisface una ecuación lineal.', support: 'La tutora puede orientar con una pregunta breve si el estudiante lo necesita.', rationale: 'Una actividad breve permite comprobar la igualdad sin exigir una explicación adicional.', contextActivityIds: [] }
        };
        if(authoringStage==='QUESTION_ITEM'){
          const match=userPrompt.match(/Ficha de actividad congelada:\s*(\{[^\r\n]*\})/);
          try{if(match)activityPlan=JSON.parse(match[1]);}catch{}
        }
        const eh05V4AuthoringFixture=userPrompt.includes('EH05_V4')||Array.isArray(activityPlan.scoringComponents)&&activityPlan.scoringComponents.length>0;
        if(eh05V4AuthoringFixture&&!Array.isArray(activityPlan.scoringComponents)){
          activityPlan.evidenceUnits=[
            {id:'ev_mock_step',description:'Operación aplicada en ambos miembros de la igualdad.'},
            {id:'ev_mock_result',description:'Valor de x que satisface la igualdad original.'}
          ];
          activityPlan.responseDemand.procedure='REQUIRED';
          activityPlan.scoringComponents=[
            {id:'cmp_mock_process',label:'Procedimiento de despeje',criterionId:'crit1',demandRole:'PROCEDURE',evidenceIds:['ev_mock_step'],weightBps:4000,mathRole:'PROCESS'},
            {id:'cmp_mock_result',label:'Resultado de la ecuación',criterionId:'crit1',demandRole:'PRODUCT',evidenceIds:['ev_mock_result'],weightBps:6000,mathRole:'RESULT'}
          ];
        }
        const makeAssessmentFixture=()=>{
          const requirements=activityPlan.scoringComponents.map(component=>({
            id:`req_${crypto.createHash('sha256').update(String(component.id)).digest('hex').slice(0,16)}`,
            criterionId:component.criterionId,evidenceIds:component.evidenceIds,label:component.label,
            description:`Demuestra con evidencia observable el componente ${component.label}.`,
            kind:'CONTENT',demandRole:component.demandRole,rules:[],behavior:{},supportHints:[]
          }));
          return {version:4,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements,rules:[],behavior:{},
            supportGuidance:'Comprueba el resultado en la igualdad original.',supportHints:[],
            supportPlan:{type:'NONE',trigger:'ON_REQUEST'},
            componentScoring:{version:1,components:activityPlan.scoringComponents.map((component,index)=>({
              id:component.id,label:component.label,criterionId:component.criterionId,weightBps:component.weightBps,
              mathRole:component.mathRole,requirementIds:[requirements[index].id],
              levels:[
                {id:'none',achievementBps:0,label:'Sin evidencia',descriptor:`No demuestra el componente ${component.label}.`},
                {id:'partial',achievementBps:5000,label:'Parcial',descriptor:`Demuestra parte de ${component.label}, pero deja un aspecto propio pendiente.`},
                {id:'complete',achievementBps:10000,label:'Logrado',descriptor:`Demuestra de forma suficiente ${component.label} con evidencia observable.`}
              ],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'
            }))}
          };
        };
        let authoringRepairRequest = {};
        if (authoringStage === 'PEDAGOGICAL_REPAIR') {
          try { authoringRepairRequest = JSON.parse(userPrompt); } catch { /* invalid repair prompt remains unhandled by the fixture */ }
        }
        const authoringRepairIssues = Array.isArray(authoringRepairRequest.issues) ? authoringRepairRequest.issues.map(String) : [];
        const repairContent = authoringRepairRequest.content && typeof authoringRepairRequest.content === 'object'
          ? structuredClone(authoringRepairRequest.content) : null;
        let repairedPlan = null;
        if (repairContent) {
          const emptyCaseLedgerIsReported = authoringRepairIssues.some(issue => /Registro canónico de hechos incompleto o inválido/.test(issue));
          const missingActivityCaseFactsReported = authoringRepairIssues.some(issue => /caseFactIds/.test(issue));
          const hasNoDeclaredCase = !String(repairContent.caseAnchor || '').trim()
            && !Object.prototype.hasOwnProperty.call(repairContent, 'caseFactLedger');
          // The synthetic DESIGN fixture has no case. Repair only the specific
          // omitted empty ledger/IDs; preserve any declared case or factual data.
          if (emptyCaseLedgerIsReported && hasNoDeclaredCase) {
            repairContent.caseAnchor = '';
            repairContent.caseFactLedger = [];
            if (missingActivityCaseFactsReported) {
              repairContent.phasePlan = (repairContent.phasePlan || []).map(phase => ({
                ...phase,
                activities: (phase.activities || []).map(activity => ({ ...activity, caseFactIds: Array.isArray(activity.caseFactIds) ? activity.caseFactIds : [] }))
              }));
            }
            repairedPlan = repairContent;
          }
        }
        const authoringResponse = authoringStage === 'INSTRUCTION_COMPOSE'
          ? { reply: 'Reemplaza exclusivamente la pregunta seleccionada. Conserva la rúbrica y las demás fases; redacta una consigna, referencia privada y tres pistas graduales para el producto de aprendizaje de esa pregunta.' }
          : authoringStage === 'DESIGN'
          ? { design: {
              title: 'Taller Generado por Mock', objective: 'Resolver una ecuación lineal sencilla y comprobar la igualdad.',
              competencyNames: ['Razonamiento algebraico'], concepts: 'Ecuaciones lineales', prerequisites: 'Operaciones aritméticas básicas',
              outOfScope: 'Ecuaciones cuadráticas', interactionPolicy: 'Guía socrática paso a paso sin revelar la solución.',
              explainWhen: 'Cuando el estudiante solicite aclaración.', hintsPolicy: 'Tres pistas graduales sin revelar la respuesta.', maxHints: 3,
              feedbackPolicy: 'Reconoce el avance y orienta el siguiente intento.', adaptationPolicy: 'Ajusta el apoyo a la respuesta del estudiante.',
              evidencesToCollect: 'El valor de x que satisface la igualdad.', recheckExercise: 'Resolver una ecuación lineal de transferencia.',
              achievementCriterion: 'Identifica correctamente el valor de la incógnita.', evalMode: 'Híbrida',
               exampleQ: 'Si x + 2 = 5, ¿qué operación permite despejar x?', exampleA: 'Restar 2 a ambos lados; x = 3.', openQuestions: [],
               rubricPlan: [{ id: 'crit1', name: 'Resolución de la igualdad', weight: 100, purpose: 'Valorar si la respuesta satisface la igualdad.' }],
              phasePlan: [{ name: 'Fase 1', learningGoal: 'Reconocer una solución que satisface una igualdad.', difficultyBand: 'FOUNDATION', itemCount: 1, activities: [activityPlan] }]
            } }
          : authoringStage === 'RUBRIC'
          ? { rubricCriteria: [{ id: 'crit1', name: 'Resolución de la igualdad', weight: 100, desc: 'Identifica el valor que mantiene verdadera la igualdad.' }] }
          : authoringStage === 'QUESTION_ITEM'
          ? { item: { activityId: activityPlan.activityId, scenario: 'Una igualdad se mantiene verdadera cuando ambos lados tienen el mismo valor.',
              learningPurpose: activityPlan.purpose, cognitiveOperation: activityPlan.cognitiveOperation,
              expectedEvidence: activityPlan.evidenceUnits?.map(unit=>unit.description).join('; ') || 'Valor que mantiene verdadera la igualdad.',
              question: eh05V4AuthoringFixture?'¿Qué operación aplicas en ambos miembros para despejar x y cuánto vale si x + 2 = 5?':'¿Cuál es el valor de x en x + 2 = 5?', expectedSolution: 'x = 3', expectedAnswerRegexes: ['\\b3\\b'],
              mathVerification: { kind: 'NUMERIC', expectedExpression: '3' },
              hints: ['¿Qué operación deshace la suma de 2?', 'Aplica esa operación a ambos lados de la igualdad.', 'Comprueba si 3 + 2 es igual a 5.'],
              explanation: 'Al restar 2 a ambos lados se obtiene x = 3; al sustituir, 3 + 2 = 5.' } }
          : authoringStage === 'QUESTIONS_PHASE'
          ? { phase: { name: 'Fase 1', learningGoal: 'Reconocer una solución que satisface una igualdad.', difficultyBand: 'FOUNDATION', items: [{
              activityId: 'act_mock_1', scenario: 'Una igualdad se mantiene verdadera cuando ambos lados tienen el mismo valor.',
              learningPurpose: activityPlan.purpose, cognitiveOperation: activityPlan.cognitiveOperation,
              expectedEvidence: activityPlan.evidenceUnits[0].description,
              question: eh05V4AuthoringFixture?'¿Qué operación aplicas en ambos miembros para despejar x y cuánto vale si x + 2 = 5?':'¿Cuál es el valor de x en x + 2 = 5?', expectedSolution: 'x = 3', expectedAnswerRegexes: ['\\b3\\b'],
              mathVerification: { kind: 'NUMERIC', expectedExpression: '3' },
              hints: ['¿Qué operación deshace la suma de 2?', 'Aplica esa operación a ambos lados de la igualdad.', 'Comprueba si 3 + 2 es igual a 5.'],
              explanation: 'Al restar 2 a ambos lados se obtiene x = 3; al sustituir, 3 + 2 = 5.'
            }] } }
          : authoringStage === 'PEDAGOGICAL_REPAIR' && repairedPlan
          ? { design: repairedPlan }
          : authoringStage === 'DESIGN_REVIEW' || authoringStage === 'COHERENCE_REVIEW'
          ? { review: { status: 'PASS', issues: [] } }
          : authoringStage === 'ITEM_ASSESSMENT'
          ? eh05V4AuthoringFixture?makeAssessmentFixture():{ version: 3, responseType: 'OPEN_TEXT', evidencePolicy: 'NONE', requirements: [{
              id: 'req_mock_1', criterionId: activityPlan.criterionIds?.[0] || 'crit1', evidenceIds: [activityPlan.evidenceUnits?.[0]?.id || 'ev_mock_1'],
              label: activityPlan.evidenceUnits?.[0]?.description || 'Evidencia prevista para la actividad',
              description: `Indica la evidencia prevista para la actividad: ${activityPlan.evidenceUnits?.[0]?.description || 'resultado esperado'}.`,
              kind: 'CONTENT', demandRole: 'PRODUCT', rules: [], behavior: {}, supportHints: []
            }], rules: [], behavior: {}, supportGuidance: 'Comprueba el valor sustituyéndolo en la igualdad.', supportHints: [],
            supportPlan: { type: 'NONE', trigger: 'ON_REQUEST' } }
          : null;
        const scriptedAuthoringResponse=authoringStage&&this.aiAuthoringStageHandler
          ?this.aiAuthoringStageHandler({stage:authoringStage,systemPrompt,userPrompt,parsedUserPrompt:authoringPayload,defaultResponse:authoringResponse})
          :undefined;
        if(scriptedAuthoringResponse?.fixtureHttpError){
          const {status=503,message='Fallo de proveedor local controlado'}=scriptedAuthoringResponse.fixtureHttpError;
          res.writeHead(status,{'Content-Type':'application/json'});
          res.end(JSON.stringify({error:{message}}));
          return;
        }
        const effectiveAuthoringResponse=scriptedAuthoringResponse===undefined?authoringResponse:scriptedAuthoringResponse;
        const content = tutorRequest && tutorInput.profile === 'SUBJECT_TUTOR'
          ? JSON.stringify({ reply: `${tutorInput.objective || 'Tutor fixture'} · ${tutorInput.studentMessage}`, action: 'socratic_question', sourceIds: tutorSourceIds })
          : tutorRequest
          ? JSON.stringify({ reply: correctTutorAnswer ? 'La evidencia presentada concuerda con la relación del material autorizado.' : 'Identifica el principio del material y comprueba tu resultado con los datos del enunciado.', action: correctTutorAnswer ? 'confirm_independent' : isHintRequest ? 'gradual_hint' : 'socratic_question', answerStatus: correctTutorAnswer ? 'correct' : 'not_attempted', sourceIds: tutorSourceIds })
          : welcomeRequest
          ? JSON.stringify({ opening: 'En este taller aprenderás a resolver y justificar cada paso con confianza.' })
          : authoringStage === 'INSTRUCTION_COMPOSE' && typeof effectiveAuthoringResponse?.reply === 'string'
          ? effectiveAuthoringResponse.reply
          : evaluatorRequest
          ? JSON.stringify({
              extractedClaims: [{ claimId: 'claim_1', verbatimQuote: evaluatorQuote, conceptualMeaning: 'La cita procede exactamente de la respuesta del estudiante.' }],
              criteriaAlignment: evaluatorCriteria.map(criterion => ({
                criterionId: criterion.id, criterionName: criterion.name,
                status: 'MET', rationale: 'La cita exacta respalda el criterio en este fixture controlado.', verbatimQuote: evaluatorQuote, confidence: 95
              })),
              detectedMisconceptions: []
            })
          : effectiveAuthoringResponse
          ? JSON.stringify(effectiveAuthoringResponse)
          : JSON.stringify({
              evaluation: {
                suggestedScore: 4.8,
                masteryLevel: 3,
                rationale: 'Demostró dominio cabal del procedimiento matemático.',
                criteria: [{
                  criterionId: 'crit_1', level: 3, independenceMode: 'INDEPENDENT',
                  rationale: 'Resolución precisa paso a paso', evidenceQuotes: ['x + 2 = 5']
                }]
              }
            });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'mock_cmpl_' + Date.now(),
          choices: [{
            message: {
              role: 'assistant',
              content
            }
          }]
        }));
      });
    });

    await new Promise((resolve, reject) => {
      this.aiServer.listen(0, '127.0.0.1', () => {
        this.aiPort = this.aiServer.address().port;
        this.aiUrl = `http://127.0.0.1:${this.aiPort}`;
        resolve();
      });
      this.aiServer.on('error', reject);
    });

    this.originalCreateAdapter = aiService.createAdapter;
    aiService.createAdapter = (cfg, strict) => cfg.activeProvider === 'openai' && cfg.openaiApiKey === 'e2e-local-key'
      ? new OpenAiProviderAdapter('e2e-local-key', cfg.openaiModel || 'gpt-4o-mini', `${this.aiUrl}/v1/chat/completions`)
      : this.originalCreateAdapter.call(aiService, cfg, strict);

    // 3. Servidor Mock IdP / OIDC con contador de solicitudes
    this.idpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        this.idpRequestCount++;
        const record = { method: req.method, url: req.url, body, timestamp: Date.now() };
        this.idpRequests.push(record);

        if (this.idpScriptedHandler) {
          return this.idpScriptedHandler(req, res, body);
        }

        if (req.url === '/.well-known/openid-configuration') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            issuer: this.idpUrl,
            authorization_endpoint: `${this.idpUrl}/auth`,
            token_endpoint: `${this.idpUrl}/token`,
            userinfo_endpoint: `${this.idpUrl}/userinfo`,
            jwks_uri: `${this.idpUrl}/jwks`
          }));
        }

        if (req.url === '/token') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            access_token: 'mock_idp_token_' + Date.now(),
            token_type: 'Bearer',
            expires_in: 3600
          }));
        }

        if (req.url === '/userinfo') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            sub: 'usr_oidc_docente',
            name: 'Docente OIDC E2E',
            email: 'docente@andina.edu',
            role: 'docente'
          }));
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      });
    });

    await new Promise((resolve, reject) => {
      this.idpServer.listen(0, '127.0.0.1', () => {
        this.idpPort = this.idpServer.address().port;
        this.idpUrl = `http://127.0.0.1:${this.idpPort}`;
        resolve();
      });
      this.idpServer.on('error', reject);
    });

    // 4. Servidor API real
    this.apiServer = http.createServer(app);
    await new Promise((resolve, reject) => {
      this.apiServer.listen(0, '127.0.0.1', () => {
        this.apiPort = this.apiServer.address().port;
        this.apiUrl = `http://127.0.0.1:${this.apiPort}`;
        resolve();
      });
      this.apiServer.on('error', reject);
    });

    // The product queues authoring generation for its worker. E2E starts an
    // isolated API without a separate worker process, so drain only the demo
    // tenant's pending authoring operations through the production handler.
    this.authoringWorkerTimer = setInterval(() => {
      void this.processPendingAuthoringOperation();
    }, 50);
    this.authoringWorkerTimer.unref?.();

    // 5. Servidor Web estático (dist)
    const MIME = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml'
    };

    this.webServer = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-cache');
      const url = req.url.split('?')[0];

      // Proxy de API y configuración cliente al servidor real, en el mismo origen.
      if (url.startsWith('/api/') || url === '/config.json') {
        const proxyReq = http.request({
          hostname: '127.0.0.1',
          port: this.apiPort,
          path: req.url,
          method: req.method,
          headers: req.headers
        }, proxyRes => {
          res.writeHead(proxyRes.statusCode, proxyRes.headers);
          proxyRes.pipe(res);
        });
        proxyReq.on('error', err => {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad_gateway', message: err.message }));
        });
        req.pipe(proxyReq);
        return;
      }

      let filePath = path.join(DIST_DIR, url === '/' ? 'index.html' : url);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(DIST_DIR, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });

    await new Promise((resolve, reject) => {
      this.webServer.listen(0, '127.0.0.1', () => {
        this.webPort = this.webServer.address().port;
        this.webUrl = `http://127.0.0.1:${this.webPort}`;
        resolve();
      });
      this.webServer.on('error', reject);
    });
  }

  setAiHandler(fn) {
    this.aiScriptedHandler = fn;
  }

  resetAiHandler() {
    this.aiScriptedHandler = null;
  }

  setAuthoringStageHandler(fn) {
    this.aiAuthoringStageHandler=fn;
  }

  resetAuthoringStageHandler() {
    this.aiAuthoringStageHandler=null;
  }

  getAiRequestCount() {
    return this.aiRequestCount;
  }

  getIdpRequestCount() {
    return this.idpRequestCount;
  }

  async ensureTenant(tenantId) {
    await this.pool.query(
      `INSERT INTO tenants (id, slug, name, domain, status, created_at, updated_at)
       VALUES ($1, $1, $2, $3, 'ACTIVE', $4, $4)
       ON CONFLICT (id) DO NOTHING;`,
      [tenantId, `Institución sintética ${tenantId}`, `${tenantId}.test`, Date.now()]
    );
  }

  resetRequestCounters() {
    this.aiRequestCount = 0;
    this.aiRequests.length = 0;
    this.idpRequestCount = 0;
    this.idpRequests.length = 0;
  }

  async processPendingAuthoringOperation() {
    if (!this.pool || this.authoringWorkerBusy) return;
    this.authoringWorkerBusy = true;
    try {
      const pending = await this.pool.query(
        `SELECT tenant_id,id FROM authoring_operations
         WHERE tenant_id='inst_andina' AND status='PENDING'
         ORDER BY created_at,id LIMIT 1`
      );
      const operation = pending.rows[0];
      if (operation) {
        await new AuthoringGenerationService(this.pool).runQueuedOperation(operation.tenant_id, operation.id);
      }
    } catch (error) {
      this.authoringWorkerError = error;
      console.error('[e2e-authoring-worker]', error);
    } finally {
      this.authoringWorkerBusy = false;
    }
  }

  async createTokens(tenantId = 'inst_andina', overrides = {}) {
    await this.ensureTenant(tenantId);
    const adminId=overrides.adminId||`u_admin_${tenantId}`;
    const docenteId=overrides.docenteId||`u_docente_${tenantId}`;
    const estudianteId=overrides.estudianteId||`u_estudiante_${tenantId}`;
    const [admin,docente,estudiante]=await Promise.all([
      this.createSessionToken({tenantId,userId:adminId,email:`admin-${adminId}@${tenantId}.edu`,role:'admin',name:'Administrador E2E'}),
      this.createSessionToken({tenantId,userId:docenteId,email:`docente-${docenteId}@${tenantId}.edu`,role:'docente',name:'Docente E2E'}),
      this.createSessionToken({tenantId,userId:estudianteId,email:`estudiante-${estudianteId}@${tenantId}.edu`,role:'estudiante',name:'Estudiante E2E'})
    ]);

    return { admin, docente, estudiante };
  }

  async createSessionToken({tenantId,userId,email,role,name=`${role} E2E`}) {
    await this.ensureTenant(tenantId);
    const now=Date.now();
    const sessionId=`ses_e2e_${crypto.randomBytes(12).toString('hex')}`;
    const familyId=`fam_e2e_${crypto.randomBytes(12).toString('hex')}`;
    await this.pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
      VALUES($1,$2,$3,$4,$5,'local','ACTIVE',$6)
      ON CONFLICT(id) DO UPDATE SET tenant_id=EXCLUDED.tenant_id,email=EXCLUDED.email,name=EXCLUDED.name,
        role=EXCLUDED.role,provider='local',status='ACTIVE'`,[userId,tenantId,email,name,role,now]);
    const token=await signAccessToken({sub:userId,tid:tenantId,role,email,sid:sessionId});
    const rawRefreshToken=generateRawRefreshToken();
    await this.pool.query(`INSERT INTO auth_sessions(id,tenant_id,user_id,family_id,refresh_token_hash,user_agent,ip_address,
      expires_at,revoked,created_at,last_used_at,auth_method,auth_policy_version,auth_provider_id)
      VALUES($1,$2,$3,$4,$5,'Playwright E2E','127.0.0.1',$6,FALSE,$7,$7,'LOCAL',1,NULL)`,
    [sessionId,tenantId,userId,familyId,hashRefreshToken(rawRefreshToken),now+30*24*60*60*1000,now]);
    return token;
  }

  async runAxe(page) {
    await page.evaluate(axeCore.source);
    const results = await page.evaluate(async () => {
      // @ts-ignore
      return await window.axe.run(document, {
        runOnly: {
          type: 'tag',
          values: ['wcag2a', 'wcag2aa']
        }
      });
    });
    const criticalViolations = results.violations.filter(v => v.impact === 'critical');
    return {
      violations: results.violations,
      criticalViolations
    };
  }

  /** Run the real evaluation job/outbox code in a short-lived, owned Node process. */
  async runOwnedEvaluationProcess(command, timeoutMs = 20_000) {
    if (!command || !['consume', 'replay'].includes(command.mode) || !command.tenantId) {
      throw new Error('Comando de proceso de evaluación inválido.');
    }
    const script = path.join(ROOT, 'e2e', 'fixtures', 'evaluation-process-worker.cjs');
    const child = spawn(process.execPath, [script], {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    if (child.pid) this.ownedEvaluationPids.push(child.pid);
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let timedOut = false;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, timeoutMs);
      child.stdout.on('data', chunk => {
        outputBytes += chunk.length;
        if (outputBytes > 256 * 1024) {
          child.kill('SIGTERM');
          return;
        }
        stdout.push(chunk);
      });
      child.stderr.on('data', chunk => stderr.push(chunk));
      child.once('error', error => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        const out = Buffer.concat(stdout).toString('utf8').trim();
        const err = Buffer.concat(stderr).toString('utf8').trim().slice(-2000);
        if (timedOut) return reject(new Error(`Proceso de evaluación ${child.pid} excedió ${timeoutMs} ms.`));
        if (code !== 0) return reject(new Error(`Proceso de evaluación ${child.pid} terminó con ${code ?? signal}: ${err || out}`));
        try {
          const result = JSON.parse(out);
          if (Number(result.processId) !== Number(child.pid)) throw new Error('PID reportado no coincide con el proceso propiedad del harness.');
          resolve(result);
        } catch (error) {
          reject(new Error(`Salida inválida del proceso de evaluación ${child.pid}: ${error.message}; stderr=${err}`));
        }
      });
      child.stdin.end(JSON.stringify(command) + '\n');
    });
  }

  async restartApi() {
    if (this.apiServer) {
      const current = this.apiServer;
      await new Promise((resolve, reject) => current.close(error => error ? reject(error) : resolve()));
    }
    this.apiServer = http.createServer(app);
    await new Promise((resolve, reject) => {
      this.apiServer.listen(0, '127.0.0.1', () => {
        this.apiPort = this.apiServer.address().port;
        this.apiUrl = 'http://127.0.0.1:' + this.apiPort;
        resolve();
      });
      this.apiServer.on('error', reject);
    });
  }

  async stop() {
    if (this.authoringWorkerTimer) {
      clearInterval(this.authoringWorkerTimer);
      this.authoringWorkerTimer = null;
    }
    const steps = [{ name: 'authoring worker idle', run: async () => {
      const deadline = Date.now() + 10_000;
      while (this.authoringWorkerBusy && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      if (this.authoringWorkerBusy) throw new Error('El worker de autoría no terminó dentro del límite; el pool se cerrará de todos modos.');
    } }];
    const closeServer = (server, name) => new Promise((resolve, reject) => {
      let settled = false;
      let forceTimer;
      const finish = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(forceTimer);
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => {
        try { server.closeAllConnections?.(); }
        catch (error) { finish(error); return; }
        forceTimer = setTimeout(() => finish(new Error(`${name} no cerró dentro de 9 segundos.`)), 1000);
      }, 8000);
      try {
        server.close(error => finish(error));
      } catch (error) { finish(error); }
    });
    for (const [field, name] of [['aiServer', 'AI mock server'], ['idpServer', 'IdP mock server'], ['apiServer', 'API server'], ['webServer', 'web server']]) {
      const server = this[field];
      if (server) steps.push({ name, run: async () => { await closeServer(server, name); this[field] = null; } });
    }
    if (this.pool) {
      steps.push({ name: 'database pool', run: async () => { await closeDbPool(); this.pool = null; } });
    }
    steps.push({ name: 'restore AI adapter', run: async () => {
      if (this.originalCreateAdapter) {
        aiService.createAdapter = this.originalCreateAdapter;
        this.originalCreateAdapter = null;
      }
    } });
    steps.push({ name: 'restore AI usage source', run: async () => {
      if (this.originalAiCallUsageSource === undefined) delete process.env.AI_CALL_USAGE_SOURCE;
      else process.env.AI_CALL_USAGE_SOURCE = this.originalAiCallUsageSource;
      this.originalAiCallUsageSource = undefined;
    } });
    const cleanupFailures = await attemptCleanupSteps(steps);
    if (cleanupFailures.length) throw createCleanupAggregate('Cleanup del harness E2E', cleanupFailures);
  }
}
