import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderResponseTruncatedError } from '@plataforma/ai-gateway';
import { AuthoringImportService } from '../dist/application/authoring/import.service.js';
import { AiRuntime } from '../dist/services/ai-runtime.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { withTenant } from '../dist/db/tenant-context.js';

const evidence = { origin: 'EXPLICIT', evidence: 'Evidencia del programa.', confidence: 0.9 };
const proposal = (name = 'Analizar evidencia') => ({
  summary: 'Propuesta para revisión docente.',
  competencies: [{ name, description: 'Analizar evidencia.', ...evidence }],
  concepts: [{ name: 'Observación', competencyNames: [name], ...evidence }],
  objectives: [{ text: 'Distinguir hechos de inferencias.', competencyNames: [name], conceptNames: ['Observación'], ...evidence }],
  criteria: [{ text: 'Sustenta la conclusión.', competencyNames: [name], objectiveTexts: ['Distinguir hechos de inferencias.'], conceptNames: ['Observación'], contextConceptNames: [], ...evidence }],
  additionalInformation: [{ label: 'Metodología', text: 'Aprendizaje con evidencia.', ...evidence }]
});
const usage = { inputTokens: 100, outputTokens: 80, cachedTokens: 10, latencyMs: 5, estimatedCostUsd: 0.001 };
const response = (data = proposal(), metrics = usage) => ({
  status: 'COMPLETED', output: { reply: JSON.stringify(data) }, usage: metrics,
  modelMetadata: { model: 'fixture-curriculum', usageSource: 'FIXTURE' }
});
const partOf = request => request.input.prompt.match(/<programa_markdown>\n([\s\S]*)\n<\/programa_markdown>/)[1];

test('curriculum imports preserve content, bound recovery and isolate tenants', async t => {
  const pool = getDbPool();
  const originalRuntime = AiRuntime.forTenant;
  t.after(async () => { AiRuntime.forTenant = originalRuntime; await closeDbPool(); });
  const now = Date.now();
  const tenants = ['a', 'b'].map(suffix => `curr_import_${suffix}_${now}`);
  const actors = tenants.map(tenantId => ({ tenantId, userId: `admin_${tenantId}`, role: 'admin' }));
  for (const tenantId of tenants) {
    await pool.query(`INSERT INTO tenants (id,slug,name,domain,status,created_at,updated_at)
      VALUES ($1,$1,$1,$2,'ACTIVE',$3,$3)`, [tenantId, `${tenantId}.test`, now]);
    await withTenant(pool, tenantId, async client => {
      await client.query('INSERT INTO faculties (id,tenant_id,code,name) VALUES ($1,$2,\'SCI\',\'Ciencias\')', [`fac_${tenantId}`, tenantId]);
      await client.query(`INSERT INTO subjects (id,tenant_id,faculty_id,code,name,credits)
        VALUES ($1,$2,$3,'CURR',$4,3)`, [`sub_${tenantId}`, tenantId, `fac_${tenantId}`, `Materia ${tenantId}`]);
    });
  }
  const service = new AuthoringImportService(pool);
  let execute;
  let requests;
  let runtimeTenants;
  const reset = (handler = async () => response()) => {
    execute = handler; requests = []; runtimeTenants = [];
    AiRuntime.forTenant = async tenantId => {
      runtimeTenants.push(tenantId);
      return { config: { activeProvider: 'fixture-provider' }, gateway: { execute: async request => {
        requests.push(request);
        return execute(request, requests.length);
      } } };
    };
  };
  const run = (text, actor = actors[0], subjectId = `sub_${actor.tenantId}`, extra = {}) => service.importDocument(actor, {
    purpose: 'course_curriculum_catalog', subjectId, fileName: 'programa.md',
    documentBase64: Buffer.from(text).toString('base64'),...extra
  });
  const shortDocument = '# Programa\n\nAnalizar evidencia para distinguir hechos de inferencias en un contexto académico.';
  const multiChunkDocument = '# Programa\n\n' + Array.from({ length: 600 }, (_, index) => `Dato curricular ${index}: describir un contenido y su relación con los objetivos formativos.`).join(' ');

  await t.test('small import keeps the proposal contract and does not persist unreviewed curriculum', async () => {
    reset();
    const result = await run(shortDocument);
    assert.equal(requests.length, 1);
    assert.equal(result.proposal.competencies[0].name, 'Analizar evidencia');
    assert.equal(result.extractionMethod, 'LLM');
    assert.equal(result.model, 'fixture-curriculum');
    assert.deepEqual(result.usage, usage);
    assert.ok(result.proposal.sources.some(source=>source.kind==='COURSE_DOCUMENT'&&source.citation==='programa.md'));
    assert.equal(requests[0].constraints.reasoningEffort,'none');
    assert.equal(requests[0].constraints.responseFormat,'json_object');
    assert.equal(requests[0].tenantId, actors[0].tenantId);
    assert.equal(requests[0].userId, actors[0].userId);
    const count = await withTenant(pool, tenants[0], client => client.query('SELECT count(*)::int AS total FROM competencies WHERE tenant_id=$1', [tenants[0]]));
    assert.equal(count.rows[0].total, 0, 'an extraction must still require teacher approval');
  });

  await t.test('complete syllabus fits one request and confirmed sections can be reused after worker restart', async () => {
    const checkpoints=new Map();
    const checkpoint={
      load:async(key,inputHash)=>{const value=checkpoints.get(key);return value?.inputHash===inputHash?value:null},
      save:async(key,inputHash,proposalValue,usageValue,model)=>checkpoints.set(key,{inputHash,proposal:proposalValue,usage:usageValue,model})
    };
    reset(async()=>response({...proposal(),sources:[{citation:'Stewart, Cálculo, edición indicada en el programa.',kind:'BIBLIOGRAPHY',origin:'EXPLICIT',evidence:'Bibliografía, p. 5',confidence:0.98}]}));
    const document='# Programa de asignatura\n\n'+('Objetivo, contenidos, criterios y bibliografía del curso. '.repeat(150));
    assert.ok(document.length>8000);
    const first=await run(document,actors[0],`sub_${tenants[0]}`,{curriculumCheckpoint:checkpoint});
    assert.equal(requests.length,1,'a syllabus smaller than the 12k block should be analyzed as a whole');
    assert.ok(partOf(requests[0]).includes('bibliografía del curso'));
    assert.equal(first.proposal.sources.some(source=>source.kind==='BIBLIOGRAPHY'),true);
    reset();
    const resumed=await run(document,actors[0],`sub_${tenants[0]}`,{curriculumCheckpoint:checkpoint});
    assert.equal(requests.length,0,'completed extraction parts must be reused after a worker restart');
    assert.equal(resumed.proposal.sources.some(source=>source.kind==='BIBLIOGRAPHY'),true);
  });

  await t.test('long document includes every marker beyond 30000 characters, deduplicates and runs sequentially', async () => {
    let active = 0;
    let peak = 0;
    reset(async (_request, index) => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return response(proposal(index % 2 ? 'Analizar evidencia' : 'ANALIZAR  EVIDENCIA'));
    });
    const paragraphs = Array.from({ length: 80 }, (_, i) => `MARCADOR_${String(i).padStart(3, '0')} ${'Contenido académico verificable. '.repeat(16)}`);
    const text = '# Programa largo\n\n' + paragraphs.join('\n\n');
    assert.ok(text.length > 30_000);
    const result = await run(text);
    const sent = requests.map(partOf);
    for (let i = 0; i < paragraphs.length; i++) assert.ok(sent.some(part => part.includes(`MARCADOR_${String(i).padStart(3, '0')}`)));
    assert.ok(sent.every(part => part.length <= 12_000));
    for (const key of ['competencies', 'concepts', 'objectives', 'criteria', 'additionalInformation']) assert.equal(result.proposal[key].length, 1, key);
    assert.equal(peak, 1);
    assert.equal(result.usage.inputTokens, usage.inputTokens * requests.length);
    assert.equal(new Set(requests.map(request => request.requestId)).size, requests.length);
    assert.equal(new Set(requests.map(request => request.correlationId)).size, 1);
  });

  await t.test('truncation subdivides only the failed part and accounts for its usage', async () => {
    reset(async (_request, index) => {
      if (index === 1) throw new ProviderResponseTruncatedError('{', 'length', 'fixture', 'fixture-curriculum', usage);
      return response();
    });
    const result = await run('# Programa\n\n' + 'Contenido curricular fundamentado. '.repeat(40));
    assert.ok(requests.length >= 3);
    assert.equal(result.usage.outputTokens, usage.outputTokens * requests.length);
    assert.ok(result.warnings.some(warning => warning.includes('subdividió')));
    assert.equal(result.proposal.competencies.length, 1);
  });

  await t.test('long headings cannot prevent fragments from shrinking during recovery', async () => {
    reset(async request => {
      if (partOf(request).length > 300) throw new ProviderResponseTruncatedError('{', 'length', 'fixture', 'fixture-curriculum', usage);
      return response();
    });
    const result = await run('# ' + 'Encabezado académico '.repeat(23) + '\n\n' + 'Contenido verificable. '.repeat(23));
    assert.equal(result.proposal.competencies.length, 1);
    assert.ok(requests.length < 50, 'headings must not amplify recovery into hundreds of calls');
  });

  await t.test('permanent truncation stops without returning an incomplete proposal', async () => {
    reset(async () => { throw new ProviderResponseTruncatedError('{', 'length', 'fixture', 'fixture-curriculum', usage); });
    await assert.rejects(run(shortDocument), { code: 'CURRICULUM_SEGMENT_TRUNCATED' });
    assert.equal(requests.length, 1);
  });

  await t.test('oversized document is rejected before any provider call', async () => {
    reset();
    await assert.rejects(run('# Programa\n\n' + 'Contenido verificable. '.repeat(6000)), { status: 413, code: 'CURRICULUM_DOCUMENT_TOO_LONG' });
    assert.equal(requests.length, 0);
  });

  await t.test('malformed JSON and invalid schema are terminal, not recursive retries', async () => {
    for (const output of ['no es JSON', '{"summary":', JSON.stringify({ ...proposal(), competencies: [{ name: 'Sin evidencia' }] })]) {
      reset(async () => ({ ...response(), output: { reply: output } }));
      await assert.rejects(run(shortDocument), { code: 'CURRICULUM_PROPOSAL_INVALID' });
      assert.equal(requests.length, 1);
    }
  });

  await t.test('provider failure stops the import and disables hidden nested retries', async () => {
    reset(async () => { throw Object.assign(new Error('Provider unavailable'), { code: 'TIMEOUT' }); });
    await assert.rejects(run(shortDocument), { code: 'TIMEOUT' });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].constraints.maxAttempts, 1, 'each counted call must be one provider attempt');
  });

  await t.test('operation budget stops subsequent calls and includes truncated usage', async () => {
    reset(async () => response(proposal(), { ...usage, inputTokens: 999_000 }));
    await assert.rejects(run(multiChunkDocument), { code: 'CURRICULUM_OPERATION_TOKEN_BUDGET' });
    assert.equal(requests.length, 1);
    reset(async () => { throw new ProviderResponseTruncatedError('{', 'length', 'fixture', 'fixture-curriculum', { ...usage, inputTokens: 999_000 }); });
    await assert.rejects(run(multiChunkDocument), { code: 'CURRICULUM_OPERATION_TOKEN_BUDGET' });
    assert.equal(requests.length, 1);
  });

  await t.test('merged collection overflow is explicit instead of silently dropping items', async () => {
    reset(async (_request, index) => response({ ...proposal(), competencies: Array.from({ length: 25 }, (_, i) => ({ name: `Competencia ${index}-${i}`, ...evidence })) }));
    await assert.rejects(run(multiChunkDocument), { code: 'CURRICULUM_PROPOSAL_LIMIT_EXCEEDED' });
    assert.ok(requests.length > 1, 'the fixture must cross the semantic chunk boundary');
  });

  await t.test('parallel tenants keep provider context and results separate; foreign subjects are denied', async () => {
    reset(async request => response(proposal(`Competencia ${request.tenantId}`)));
    const results = await Promise.all(actors.map(actor => run(shortDocument, actor)));
    results.forEach((result, i) => assert.equal(result.proposal.competencies[0].name, `Competencia ${tenants[i]}`));
    assert.deepEqual(new Set(runtimeTenants), new Set(tenants));
    assert.equal(new Set(requests.map(request => request.correlationId)).size, 2);
    reset();
    await assert.rejects(run(shortDocument, actors[0], `sub_${tenants[1]}`), { status: 403, code: 'AUTHORING_CONTEXT_NOT_AUTHORIZED' });
    assert.equal(requests.length, 0);
  });
});
