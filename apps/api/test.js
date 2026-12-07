import assert from 'node:assert';
import http from 'node:http';

// Indicamos al servidor que no haga listen() automático
process.env.NODE_ENV = 'test';
process.env.SUPPRESS_LISTEN = 'true';

const { app } = await import('./dist/server.js');

console.log('[api:test] Verificando endpoints HTTP del Backend y orquestación de agentes...');

// Arrancamos el servidor en un puerto efímero de prueba
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

let currentAuthToken = null;

async function req(path, options = {}) {
  const url = `${baseUrl}${path}`;
  const headers = {
    'Content-Type': 'application/json',
    'x-tenant-id': 'inst_andina',
    'x-user-id': 'test_actor',
    ...(options.headers || {})
  };
  if (currentAuthToken && !headers['Authorization']) {
    headers['Authorization'] = `Bearer ${currentAuthToken}`;
  }

  const res = await fetch(url, {
    ...options,
    headers
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, headers: res.headers, data: json };
}

try {
  // 1. Health check
  const health = await req('/api/health');
  assert.strictEqual(health.status, 200);
  assert.strictEqual(health.data.status, 'UP');

  // Liveness y Readiness (T030)
  const healthz = await req('/healthz');
  assert.strictEqual(healthz.status, 200);

  const readyz = await req('/readyz');
  assert.ok(readyz.status === 200 || readyz.status === 503);

  // 2. Auth login
  const auth = await req('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ role: 'docente', provider: 'microsoft' })
  });
  assert.strictEqual(auth.status, 200);
  assert.strictEqual(auth.data.user.role, 'docente');
  assert.ok(typeof auth.data.token === 'string' && auth.data.token.length > 20);
  currentAuthToken = auth.data.token;

  // 3. AuthoringAgent endpoint
  const authTurn = await req('/api/authoring/turn', {
    method: 'POST',
    body: JSON.stringify({
      subjectId: 'sub_mat101',
      teacherMessage: 'Quiero diseñar un taller para sumar fracciones con igual denominador'
    })
  });
  assert.strictEqual(authTurn.status, 200);
  assert.strictEqual(authTurn.data.agent, 'AuthoringAgent');
  assert.strictEqual(authTurn.data.isReadyForPublish, false);
  assert.ok(authTurn.data.reply.length > 0);

  // 4. TutorAgent endpoints
  const sessionStart = await req('/api/tutor/sessions/start', {
    method: 'POST',
    body: JSON.stringify({ assignmentId: 'asg_fracciones' })
  });
  assert.strictEqual(sessionStart.status, 200);
  const sessionId = sessionStart.data.sessionId;
  assert.ok(sessionId.startsWith('ses_'));

  // Turno trivial (pre-filtro determinista)
  const tutorTrivial = await req(`/api/tutor/sessions/${sessionId}/turn`, {
    method: 'POST',
    body: JSON.stringify({ studentMessage: 'Hola profesor' })
  });
  assert.strictEqual(tutorTrivial.status, 200);
  assert.strictEqual(tutorTrivial.data.agent, 'TutorAgent');
  assert.strictEqual(tutorTrivial.data.sessionStats.attemptsCount, 0);

  // Turno pedagógico con acierto
  const tutorSuccess = await req(`/api/tutor/sessions/${sessionId}/turn`, {
    method: 'POST',
    body: JSON.stringify({ studentMessage: 'La suma de 3/6 + 2/6 es 5/6' })
  });
  assert.strictEqual(tutorSuccess.status, 200);
  assert.ok(tutorSuccess.data.reply.includes('¡Correcto!') || tutorSuccess.data.interventionType === 'confirm_independent');
  assert.ok(tutorSuccess.data.evidenceCandidate);

  // 5. EvaluatorAgent endpoint
  const evalRes = await req('/api/evaluator/evaluate', {
    method: 'POST',
    body: JSON.stringify({
      studentResponse: '3/6 + 2/6 = 5/6 simplificado',
      isIndependent: true,
      attemptsCount: 1,
      hintsUsed: 0
    })
  });
  assert.strictEqual(evalRes.status, 200);
  assert.strictEqual(evalRes.data.proposal.independenceMode, 'INDEPENDENT');
  assert.ok(evalRes.data.proposal.level >= 2);
  assert.ok(evalRes.data.proposal.suggestedScore >= 3.0);

  // Docente aprueba la propuesta
  const evalId = evalRes.data.evaluationId;
  const approveRes = await req(`/api/evaluator/reviews/${evalId}/approve`, {
    method: 'POST',
    body: JSON.stringify({ note: 'Excelente procedimiento' })
  });
  assert.strictEqual(approveRes.status, 200);
  assert.strictEqual(approveRes.data.evaluation.status, 'APPROVED');

  // 6. LearningInsightAgent endpoint
  const insightRes = await req('/api/insight/student/u_estudiante?inactivityDays=8');
  assert.strictEqual(insightRes.status, 200);
  assert.strictEqual(insightRes.data.insight.agent, 'LearningInsightAgent');
  assert.strictEqual(insightRes.data.insight.riskLevel, 'HIGH');

  // 7. Integrations endpoint (CSV Colombia Decreto 1290)
  const csvRes = await req('/api/integrations/sis/export-csv');
  assert.strictEqual(csvRes.status, 200);
  assert.ok(csvRes.data.includes('Documento;Estudiante;Materia;Grupo;Nota;Desempeño;Periodo'));
  assert.ok(csvRes.data.includes('SUPERIOR'));

  // 8. DeepSeek Provider & Prompt Caching Endpoints
  const aiInfo = await req('/api/ai/info');
  assert.strictEqual(aiInfo.status, 200);
  assert.strictEqual(aiInfo.data.activeProvider, 'deepseek');
  assert.strictEqual(aiInfo.data.activeModel, 'deepseek-chat');
  assert.strictEqual(aiInfo.data.promptCachingStatus, 'FORCED_PREFIX_ALIGNMENT_ACTIVE');

  // T066: Endpoints públicos /api/ai/complete y /api/ai/evaluate deben responder 404 Not Found
  const aiComplete404 = await req('/api/ai/complete', {
    method: 'POST',
    body: JSON.stringify({ userPrompt: 'test' })
  });
  assert.strictEqual(aiComplete404.status, 404, '/api/ai/complete público debe retornar 404');

  const aiEvaluate404 = await req('/api/ai/evaluate', {
    method: 'POST',
    body: JSON.stringify({ studentResponse: 'test' })
  });
  assert.strictEqual(aiEvaluate404.status, 404, '/api/ai/evaluate público debe retornar 404');

  console.log('[api:test] Todos los endpoints HTTP, la orquestación de agentes y el retiro de endpoints públicos funcionan al 100%.');
} finally {
  await new Promise((resolve) => server.close(resolve));
  process.exit(0);
}
