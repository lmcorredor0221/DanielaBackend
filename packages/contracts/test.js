import assert from 'node:assert';
import * as contracts from './dist/index.js';

console.log('[contracts:compiled] Verificando contratos de tipos y exportaciones...');

const sampleTenant = {
  id: 'inst1',
  slug: 'andina',
  name: 'Universidad Andina',
  domain: 'andina.edu',
  dataProtectionMode: 'MINORS_STRICT_LEY1581',
  zeroDataRetention: true,
  status: 'ACTIVE',
  branding: {
    name: 'Universidad Andina',
    tagline: 'Aprender con acompañamiento',
    color: '#1f6feb',
    welcomeMessage: 'Bienvenido',
    legalNotice: '© 2026',
    emailFooter: 'Andina',
    languages: ['es', 'en'],
    defaultUiLang: 'es',
    defaultTutorLang: 'es',
    defaultWorkshopLang: 'es'
  },
  regional: {
    timezone: 'America/Bogota',
    locale: 'es-CO',
    dateFormat: 'DD/MM/YYYY',
    timeFormat: '24h',
    decimalSeparator: ',',
    currency: 'COP'
  },
  createdAt: Date.now(),
  updatedAt: Date.now()
};

assert.strictEqual(sampleTenant.dataProtectionMode, 'MINORS_STRICT_LEY1581');
assert.strictEqual(sampleTenant.regional.currency, 'COP');
assert.strictEqual(contracts.PlatformLoginSchema.body.safeParse({username:'operador-local',password:'clave-local'}).success,true,
  'el administrador global puede autenticarse por usuario y contraseña sin correo ni segundo factor');
assert.strictEqual(contracts.PlatformLoginSchema.body.safeParse({username:'operador-local',password:'clave-local',tenantId:'inst1'}).success,false,
  'la identidad global no recibe tenant desde el formulario de login');
assert.equal(contracts.PlatformTenantAiConfigPatchSchema.body.safeParse({expectedVersion:1,activeProvider:'openai',
  credentials:{openai:{action:'replace',secret:'test-secret'}}}).success,true,
  'el cambio de credencial es explícito y está ligado a una revisión');
assert.equal(contracts.PlatformTenantAiConfigPatchSchema.body.safeParse({expectedVersion:1,credentials:{openai:{action:'preserve',secret:'should-not-be-sent'}}}).success,false,
  'preserve no permite enviar secretos al API');
assert.equal(contracts.PlatformTenantAiConfigPatchSchema.body.safeParse({expectedVersion:1}).success,false,
  'un PATCH vacío no se acepta como guardado');
assert.equal(contracts.PlatformTenantAiConfigPatchSchema.body.safeParse({expectedVersion:1,activeProvider:'mock'}).success,false,
  'mock queda reservado a fixtures y no se configura como proveedor institucional real');
assert.equal(contracts.PlatformTenantAiConfigPatchSchema.body.safeParse({expectedVersion:0,activeProvider:'deepseek'}).success,true,
  'la primera configuración global usa versión esperada cero');
assert.equal(contracts.PlatformTenantAiConfigPatchSchema.body.safeParse({expectedVersion:1,quotas:{purposeQuotaLimits:{AUTHORING:{monthlyTokenLimit:10000,monthlyBudgetUsd:5,dailyTokensPerUser:2000}}}}).success,true,
  'los límites por propósito conservan el contrato real anidado');
assert.equal(contracts.PlatformTenantAiConfigPatchSchema.body.safeParse({expectedVersion:1,quotas:{purposeQuotaLimits:{authoring:50000}}}).success,false,
  'no admite el formato plano incompatible con el motor de cuotas');
const safeAiConfig={tenantId:'tenant-a',version:1,configured:true,activeProvider:'deepseek',providers:{
  deepseek:{model:'deepseek-chat',credentialConfigured:true},openai:{model:'gpt-test',credentialConfigured:false},
  gemini:{model:'gemini-test',credentialConfigured:false}},temperature:0.3,maxOutputTokens:1200,forcePromptCache:true,
  quotas:{monthlyTokenLimit:1000000,monthlyBudgetUsd:10,dailyTokensPerUser:100000,tokensPerMinute:20000,
    purposeQuotaLimits:{AUTHORING:{monthlyTokenLimit:50000,monthlyBudgetUsd:5,dailyTokensPerUser:10000}},alertThresholdPct:80},updatedAt:1};
assert.equal(contracts.PlatformTenantAiConfigSchema.response.safeParse(safeAiConfig).success,true);
assert.equal(contracts.PlatformTenantAiConfigSchema.response.safeParse({...safeAiConfig,providers:{...safeAiConfig.providers,deepseek:{model:'x'.repeat(65),credentialConfigured:true}}}).success,false,
  'los modelos no exceden VARCHAR(64) del esquema institucional');
assert.equal(contracts.PlatformTenantAiConfigSchema.response.safeParse({...safeAiConfig,apiKey:'must-not-leak'}).success,false,
  'la respuesta de lectura rechaza claves y campos no declarados');
assert.equal(contracts.PlatformTenantAiProbeSchema.body.safeParse({expectedVersion:2,idempotencyKey:'probe-request-0001'}).success,true);
assert.equal(contracts.PlatformTenantAiProbeSchema.body.safeParse({expectedVersion:0,idempotencyKey:'probe-unconfigured-001'}).success,true,
  'un tenant sin configuración puede recibir un error explícito sin crear una operación');
assert.equal(contracts.PlatformTenantAiProbeSchema.body.safeParse({expectedVersion:2,idempotencyKey:'short'}).success,false);
assert.equal(contracts.PlatformTenantAuthPolicySchema.response.safeParse({tenantId:'tenant-a',version:1,mode:'LOCAL',updatedAt:1}).success,true,
  'LOCAL es un modo completo sin correo ni proveedor externo');
assert.equal(contracts.PlatformTenantAuthPolicySchema.response.safeParse({tenantId:'tenant-a',version:1,mode:'OIDC',updatedAt:1}).success,false,
  'una política OIDC leída no puede ocultar el proveedor activo');
assert.equal(contracts.PlatformTenantAuthPolicyPatchSchema.body.safeParse({expectedVersion:1,mode:'LOCAL'}).success,true);
assert.equal(contracts.PlatformTenantAuthPolicyPatchSchema.body.safeParse({expectedVersion:1,mode:'OIDC'}).success,false,
  'OIDC exige que el proveedor se elija de forma explícita');
assert.equal(contracts.PlatformTenantAuthProvidersSchema.response.safeParse([{tenantId:'tenant-a',id:'idp-a',version:1,name:'IdP local',
  type:'OIDC',clientId:'client',issuer:'http://localhost:8080',domainRestriction:'',defaultRole:'estudiante',enabled:false,
  credentialConfigured:false,validationStatus:'NOT_VALIDATED',updatedAt:1}]).success,true);
assert.equal(contracts.PlatformTenantAuthProvidersSchema.response.safeParse([{tenantId:'tenant-a',id:'idp-a',version:1,name:'IdP remoto',
  type:'OIDC',clientId:'client',issuer:'http://idp.example.org',domainRestriction:'',defaultRole:'estudiante',enabled:false,
  credentialConfigured:false,validationStatus:'NOT_VALIDATED',updatedAt:1}]).success,false,
  'HTTP se limita al proveedor loopback del fixture local');
assert.equal(contracts.PlatformTenantAuthProviderValidationSchema.response.safeParse({providerId:'idp-a',configVersion:1,status:'VALID',
  checks:[{code:'DISCOVERY',status:'PASS',message:'Metadata disponible.'}],checkedAt:1}).success,true);
assert.equal(contracts.PlatformTenantAuthProviderPatchSchema.body.safeParse({expectedVersion:0,name:'IdP',clientId:'client',
  issuer:'http://localhost:8080',domainRestriction:'',defaultRole:'estudiante',enabled:false,clientSecret:{action:'preserve'}}).success,true,
  'la primera escritura de proveedor requiere declarar si queda habilitado');
assert.equal(contracts.PlatformTenantAuthProviderPatchSchema.body.safeParse({expectedVersion:0,name:'IdP',clientId:'client',
  issuer:'http://localhost:8080',domainRestriction:'',defaultRole:'estudiante',clientSecret:{action:'preserve'}}).success,false,
  'la mutación del proveedor no omite enabled');
assert.strictEqual(contracts.PlatformTenantStatusSchema.safeParse({expectedVersion:1,status:'PROVISIONING',reason:'Alta inicial'}).success,true);
assert.strictEqual(contracts.PlatformTenantStatusSchema.safeParse({expectedVersion:1,status:'UNKNOWN',reason:'xx'}).success,false);
const responsePolicy = {version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,
  afterHelpLimit:'REVIEW_AND_CONTINUE',evidenceMode:'CUMULATIVE'};
assert.strictEqual(contracts.resolveResponsePolicy({responsePolicy}).maxAttemptsPerItem,8,
  'La política de taller conserva el límite existente');
assert.strictEqual(contracts.resolveResponsePolicy({responsePolicy},{responsePolicyOverride:{maxAttemptsPerItem:4}}).maxAttemptsPerItem,4,
  'La sobrescritura opcional del ítem debe resolver el límite efectivo');
assert.strictEqual(contracts.resolveResponsePolicy({},{}),undefined,
  'Los talleres heredados sin política permanecen en su ruta compatible');
const inferredAdaptive=contracts.resolveEffectiveResponsePolicy({}, {assessmentSpec:{version:3}});
assert.equal(inferredAdaptive.source,'ASSESSMENT_SPEC_DEFAULT');
assert.equal(inferredAdaptive.policy.maxAttemptsPerItem,8);
assert.equal(inferredAdaptive.policy.maxHelpDeliveries,3);
assert.equal(contracts.resolveEffectiveResponsePolicy({}, {assessmentSpec:{version:2}}),undefined,
  'La compatibilidad adaptativa sólo se activa cuando hay un spec estructurado V3/V4.');
assert.equal(contracts.resolveEffectiveResponsePolicy({responsePolicy},{assessmentSpec:{version:3}}).source,'CONFIGURED');
assert.throws(()=>contracts.resolveResponsePolicy({responsePolicy},{responsePolicyOverride:{maxAttemptsPerItem:21}}),
  'La sobrescritura respeta el rango soportado');
const futureEvaluationReview={code:'DEMAND_CONFLICT',concern:'FUTURE_EVALUATION_POLICY',basis:'FUTURE_EVALUATION_POLICY_ABSENT',
  deferTo:'ITEM_ASSESSMENT',path:'phasePlan[1].activities[3].responseDemand.product',quote:'Entrega la derivada.',
  evidenceRefs:[{source:'INSTRUCTION',path:'instruction',quote:'sin verificación automática'}]};
assert.deepEqual(contracts.resolveAuthoringReviewDisposition('PLAN_REVIEW',futureEvaluationReview),
  {action:'DEFER',deferTo:'ITEM_ASSESSMENT'},'la política futura se verifica en la etapa de configuración del ítem');
assert.deepEqual(contracts.resolveAuthoringReviewDisposition('PLAN_REVIEW',{...futureEvaluationReview,concern:'FUTURE_PRESENTATION',basis:'FUTURE_PRESENTATION_ABSENT'}),
  {action:'REJECT',reason:'future-presentation-stage-or-path-mismatch'},'la ubicación futura no puede citar una ruta de producto');
assert.deepEqual(contracts.resolveAuthoringReviewDisposition('PLAN_REVIEW',{severity:'BLOCKER',code:'UNPREPARED_DEMAND',concern:'PREPARATION_GAP',basis:'MISSING_PREPARATION',planPreparation:{kind:'MISSING_INTENT',supportKind:'GENERAL_RULE',relation:'BACKGROUND'},
  path:'phasePlan[0].activities[0].preparation.support',quote:'Orientación breve',evidenceRefs:[{source:'PLAN',path:'phasePlan[0].activities[0].responseDemand.product',quote:'Resolver la función'}]}),
  {action:'REPAIR'},'una brecha de preparación con evidencia de demanda permanece reparable');
assert.deepEqual(contracts.resolveAuthoringReviewDisposition('PLAN_REVIEW',{code:'DEMAND_CONFLICT',concern:'CURRENT_PLAN_CONTRADICTION',basis:'CURRENT_PLAN_CONTRADICTION',
  path:'phasePlan[0].activities[0].responseDemand.product',quote:'Producto',evidenceRefs:[]}),
  {action:'REJECT',reason:'current-contradiction-needs-corroborating-evidence'},'un blocker actual requiere corroboración independiente');
assert.match(contracts.authoringReviewPromptGuidance('PLAN_REVIEW'),/FUTURE_EVALUATION_POLICY/);
assert.match(contracts.authoringReviewPromptGuidance('QUESTIONS_PHASE'),/no copies literalmente metatexto/i);
assert.match(contracts.authoringReviewPromptGuidance('QUESTIONS_PHASE'),/primer p[aá]rrafo/i);
assert.match(contracts.authoringReviewPromptGuidance('QUESTIONS_PHASE'),/pol[ií]ticas de evaluaci[oó]n o revisi[oó]n docente en texto para el estudiante/i);
assert.match(contracts.authoringReviewPromptGuidance('WORKSHOP_REVIEW'),/PREPARATION_NOT_MATERIALIZED/);
assert.match(contracts.authoringReviewPromptGuidance('WORKSHOP_REVIEW'),/PREPARATION_REVEALS_ANSWER/);
assert.match(contracts.AUTHORING_PREPARATION_GUIDANCE,/Política de preparación v2/);
assert.match(contracts.AUTHORING_PREPARATION_GUIDANCE,/no elijas code, severity, action ni suggestedAction/i);
assert.deepEqual(contracts.resolvePreparationReviewDisposition({code:'PREPARATION_NOT_MATERIALIZED',severity:'WARN',preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'MATERIALIZE'}}),{
 kind:'EXPOSURE',code:'PREPARATION_REVEALS_ANSWER',severity:'BLOCKER',action:'REMOVE_EXPOSURE',suggestedAction:contracts.AUTHORING_PREPARATION_ACTIONS.REMOVE_EXPOSURE
},'la clasificación validada, no el código/severidad/acción emitidos por el modelo, determina el dictamen');
assert.equal(contracts.resolvePreparationReviewDisposition({preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'BACKGROUND'}}).reason,'exposure-needs-assessed-product');
assert.match(contracts.authoringReviewPromptGuidance('WORKSHOP_REVIEW'),/Conserva pol[ií]ticas de evaluaci[oó]n en sus campos estructurados/i);
assert.equal(contracts.AuthoringReviewEvidenceReferenceSchema.safeParse({source:'WORKSHOP',sourceId:'src_0123456789abcdefabcd',quote:'cita textual'}).success,true);
assert.equal(contracts.AuthoringReviewEvidenceReferenceSchema.safeParse({source:'WORKSHOP',path:'phases[0].items[0].scenario',quote:'cita textual'}).success,false,
  'WORKSHOP requires an opaque canonical source ID instead of an editable path');
assert.equal(contracts.AuthoringReviewEvidenceReferenceSchema.safeParse({source:'PLAN',path:'phasePlan[0].activities[0].purpose',quote:'propósito'}).success,true);
assert.equal(contracts.AuthoringGenerationResumeSchema.body.safeParse({expectedRevision:3,recovery:{action:'REGENERATE_MANUAL_QUESTION',
  artifactHash:'a'.repeat(64),reason:'Completa el contexto de la pregunta señalada.'}}).success,true,
  'la regeneración de pregunta recuperada requiere hash y motivo explícito');
assert.equal(contracts.AuthoringGenerationResumeSchema.body.safeParse({expectedRevision:3,recovery:{action:'REGENERATE_MANUAL_QUESTION',
  artifactHash:'bad',reason:'x'}}).success,false,'la acción rechaza hashes obsoletos/mal formados y motivos vacíos');
assert.equal(contracts.AuthoringGenerationResumeSchema.body.safeParse({expectedRevision:3,recovery:{action:'REGENERATE_MANUAL_COMPONENT',
  artifactHash:'b'.repeat(64),component:'HINTS',reason:'Añade una pista gradual.'}}).success,true,
  'la regeneración de componente requiere un destino y motivo explícitos');
assert.equal(contracts.AuthoringGenerationResumeSchema.body.safeParse({expectedRevision:3,recovery:{action:'REGENERATE_MANUAL_COMPONENT',
  artifactHash:'b'.repeat(64),component:'ASSESSMENT',reason:'Cambia el producto.'}}).success,false,
  'la API limita la acción a componentes regenerables');
assert.equal(contracts.AuthoringGenerationResumeSchema.body.safeParse({expectedRevision:3,recovery:{action:'REGENERATE_MANUAL_PHASE',
  artifactHash:'c'.repeat(64),reason:'Alinea las preguntas de esta fase con la derivada.'}}).success,true,
  'la regeneración de fase recuperada requiere hash y motivo explícitos');
assert.equal(contracts.AUTHORING_REVIEW_CONTRACT_VERSION,'10','los cambios del contrato deben invalidar dictámenes de revisión previos');
assert.equal(contracts.AUTHORING_PREPARATION_POLICY_VERSION,'2');
assert.ok(contracts);

console.log('[contracts:compiled] Contratos verificados exitosamente.');
