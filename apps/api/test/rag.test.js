import test from 'node:test';
import assert from 'node:assert/strict';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { PgKnowledgeRepository } from '../dist/infrastructure/pg/knowledge.repo.js';
import { RagService } from '../dist/application/rag.js';
import { STRICT_DOCS_REFUSAL } from '@plataforma/agents';

test('T056 - RAG en servidor: aislamiento multi-tenant, FTS en español, fuentes verificadas y STRICT_DOCS', async () => {
  const pool = getDbPool();
  const knowledgeRepo = new PgKnowledgeRepository(pool);
  const ragService = new RagService(pool);

  const tenantA = 'inst_andina';
  const tenantB = 'inst_rival';
  const now = Date.now();

  const subjectA = `sbj_rag_a_${now}`;
  const subjectB = `sbj_rag_b_${now}`;

  // 0. Asegurar existencia de tenants en la base de datos
  await pool.query(
    `INSERT INTO tenants (id, slug, name, domain, status, created_at, updated_at)
     VALUES ($1, $2, 'Institución Andina', 'andina.edu', 'ACTIVE', $3, $3)
     ON CONFLICT (id) DO NOTHING;`,
    [tenantA, 'inst-andina', now]
  );
  await pool.query(
    `INSERT INTO tenants (id, slug, name, domain, status, created_at, updated_at)
     VALUES ($1, $2, 'Institución Rival', 'rival.edu', 'ACTIVE', $3, $3)
     ON CONFLICT (id) DO NOTHING;`,
    [tenantB, 'inst-rival', now]
  );

  // 1. Sembrar Materias para ambos tenants
  const facultyA = `fac_rag_a_${now}`;
  const facultyB = `fac_rag_b_${now}`;

  await pool.query(
    `INSERT INTO faculties (id, tenant_id, name, code)
     VALUES ($1, $2, 'Facultad RAG A', $3)
     ON CONFLICT (tenant_id, code) DO NOTHING;`,
    [facultyA, tenantA, `FA_${now}`]
  );
  await pool.query(
    `INSERT INTO faculties (id, tenant_id, name, code)
     VALUES ($1, $2, 'Facultad RAG B', $3)
     ON CONFLICT (tenant_id, code) DO NOTHING;`,
    [facultyB, tenantB, `FB_${now}`]
  );

  await pool.query(
    `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
     VALUES ($1, $2, $3, $4, 'Química RAG A', 3)
     ON CONFLICT (id) DO NOTHING;`,
    [subjectA, tenantA, facultyA, `QA_${now}`]
  );
  await pool.query(
    `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
     VALUES ($1, $2, $3, $4, 'Química RAG B', 3)
     ON CONFLICT (id) DO NOTHING;`,
    [subjectB, tenantB, facultyB, `QB_${now}`]
  );

  // 2. Sembrar Fuentes:
  // - Fuente 1 en Tenant A: VERIFICADA (verified = true)
  // - Fuente 2 en Tenant A: NO VERIFICADA (verified = false)
  // - Fuente 3 en Tenant B: VERIFICADA (verified = true) en inquilino ajeno
  const sourceVerifiedA = {
    id: `src_ver_a_${now}`,
    tenantId: tenantA,
    subjectId: subjectA,
    title: 'Guía Oficial de Reacciones Químicas',
    type: 'curriculum',
    reference: 'Capítulo 4 - Reacciones Exotérmicas y Endotérmicas',
    verified: true
  };

  const sourceUnverifiedA = {
    id: `src_unver_a_${now}`,
    tenantId: tenantA,
    subjectId: subjectA,
    title: 'Apuntes de blog no oficial',
    type: 'external',
    reference: 'Reacciones de combustión no autorizadas',
    verified: false
  };

  const sourceVerifiedB = {
    id: `src_ver_b_${now}`,
    tenantId: tenantB,
    subjectId: subjectB,
    title: 'Manual Confidencial Tenant Rival',
    type: 'curriculum',
    reference: 'Secretos de Química Rival',
    verified: true
  };

  await knowledgeRepo.saveSource(sourceVerifiedA);
  await knowledgeRepo.saveSource(sourceUnverifiedA);
  await knowledgeRepo.saveSource(sourceVerifiedB);

  // 3. Sembrar Chunks
  // Chunk de Fuente Verificada A: sobre entalpía y calor de reacción
  await knowledgeRepo.saveChunk({
    id: `chk_ver_a_${now}`,
    tenantId: tenantA,
    sourceId: sourceVerifiedA.id,
    chunkIndex: 0,
    title: 'Entalpía de Reacción',
    content: 'Una reacción exotérmica libera calor al entorno provocando un aumento térmico medible. El cambio de entalpía es negativo.',
    tokenCount: 22,
    createdAt: now
  });

  // Chunk de Fuente NO Verificada A: contiene información sobre catalizadores
  await knowledgeRepo.saveChunk({
    id: `chk_unver_a_${now}`,
    tenantId: tenantA,
    sourceId: sourceUnverifiedA.id,
    chunkIndex: 0,
    title: 'Catalizadores no oficiales',
    content: 'Los catalizadores modifican la velocidad de reacción química reduciendo la energía de activación.',
    tokenCount: 16,
    createdAt: now
  });

  // Chunk de Tenant B (Rival): contiene término exclusivo
  await knowledgeRepo.saveChunk({
    id: `chk_ver_b_${now}`,
    tenantId: tenantB,
    sourceId: sourceVerifiedB.id,
    chunkIndex: 0,
    title: 'Fórmula Secreta Tenant B',
    content: 'La fórmula ultra secreta del tenant B combina reactivos sintéticos bajo presión criogénica exotérmica.',
    tokenCount: 18,
    createdAt: now
  });

  try {
    // -------------------------------------------------------------
    // Caso 1: Recuperación en Tenant A de fuente verificada
    // Debe encontrar el chunk de la fuente verificada
    // -------------------------------------------------------------
    const resVer = await ragService.retrieve({
      tenantId: tenantA,
      workshopVersion: {
        subjectId: subjectA,
        config: { knowledgeMode: 'HYBRID', knowledgeSourceIds:[sourceVerifiedA.id] }
      },
      query: 'reacción exotérmica calor',
      k: 3
    });

    assert.strictEqual(resVer.knowledgeMode, 'HYBRID');
    assert.ok(resVer.retrieved.length >= 1, 'Debe recuperar al menos 1 chunk verificado');
    assert.ok(resVer.retrieved.every(r => r.verified === true), 'Todos los chunks recuperados deben ser verificados');
    assert.ok(resVer.coverage > 0, 'La cobertura léxica debe ser mayor a 0');
    assert.strictEqual(resVer.isBlockedByStrictDocs, false);

    // -------------------------------------------------------------
    // Caso 2: Fuente NO verificada es excluida de los resultados
    // Al buscar 'catalizadores velocidad', solo existe en la fuente no verificada => debe ser 0 resultados
    // -------------------------------------------------------------
    const resUnver = await ragService.retrieve({
      tenantId: tenantA,
      workshopVersion: {
        subjectId: subjectA,
        config: { knowledgeMode: 'HYBRID', knowledgeSourceIds:[sourceUnverifiedA.id] }
      },
      query: 'catalizadores velocidad energía de activación',
      k: 3
    });

    assert.strictEqual(resUnver.retrieved.length, 0, 'Chunks de fuentes con verified=false deben ser excluidos');

    // -------------------------------------------------------------
    // Caso 3: Aislamiento estricto multi-tenant (Tenant A no ve Tenant B)
    // Al consultar por la 'fórmula ultra secreta criogénica' desde Tenant A => 0 resultados
    // -------------------------------------------------------------
    const resCrossTenant = await ragService.retrieve({
      tenantId: tenantA,
      workshopVersion: {
        subjectId: subjectA,
        config: { knowledgeMode: 'HYBRID', knowledgeSourceIds:[sourceVerifiedA.id] }
      },
      query: 'fórmula ultra secreta reactivos sintéticos criogénica',
      k: 3
    });

    assert.strictEqual(resCrossTenant.retrieved.length, 0, 'Tenant A no puede acceder a chunks de Tenant B (aislamiento total)');

    // Tenant B sí puede ver su propio chunk
    const resTenantB = await ragService.retrieve({
      tenantId: tenantB,
      workshopVersion: {
        subjectId: subjectB,
        config: { knowledgeMode: 'HYBRID', knowledgeSourceIds:[sourceVerifiedB.id] }
      },
      query: 'fórmula ultra secreta reactivos sintéticos criogénica',
      k: 3
    });
    assert.ok(resTenantB.retrieved.length >= 1, 'Tenant B debe encontrar al menos su propio chunk');
    assert.ok(resTenantB.retrieved.some(r => r.id.startsWith('chk_ver_b_')));
    assert.ok(resTenantB.retrieved.every(r => r.verified === true));

    // -------------------------------------------------------------
    // Caso 4: STRICT_DOCS sin cobertura => rechazo fundamentado determinista sin llamar al LLM
    // Consulta fuera del material oficial ("paleontología y fósiles de dinosaurios")
    // Debe marcar isBlockedByStrictDocs: true y retornar STRICT_DOCS_REFUSAL
    // -------------------------------------------------------------
    const resStrictBlocked = await ragService.retrieve({
      tenantId: tenantA,
      workshopVersion: {
        subjectId: subjectA,
        config: { knowledgeMode: 'STRICT_DOCS', knowledgeSourceIds:[sourceVerifiedA.id] }
      },
      query: 'paleontología y fósiles de dinosaurios jurásicos',
      k: 3
    });

    assert.strictEqual(resStrictBlocked.knowledgeMode, 'STRICT_DOCS');
    assert.strictEqual(resStrictBlocked.isBlockedByStrictDocs, true, 'STRICT_DOCS sin cobertura debe bloquear la llamada');
    assert.strictEqual(resStrictBlocked.refusalMessage, STRICT_DOCS_REFUSAL, 'Debe devolver la frase institucional de rechazo');
    assert.ok(resStrictBlocked.ragContextBlock.includes(STRICT_DOCS_REFUSAL));

    // -------------------------------------------------------------
    // Caso 5: STRICT_DOCS con cobertura suficiente => no bloquea
    // -------------------------------------------------------------
    const resStrictAllowed = await ragService.retrieve({
      tenantId: tenantA,
      workshopVersion: {
        subjectId: subjectA,
        config: { knowledgeMode: 'STRICT_DOCS', knowledgeSourceIds:[sourceVerifiedA.id] }
      },
      query: 'reacción exotérmica libera calor al entorno',
      k: 3
    });

    assert.strictEqual(resStrictAllowed.knowledgeMode, 'STRICT_DOCS');
    assert.strictEqual(resStrictAllowed.isBlockedByStrictDocs, false, 'STRICT_DOCS con cobertura suficiente debe permitir el avance');
    assert.ok(resStrictAllowed.retrieved.length >= 1);
    assert.ok(resStrictAllowed.coverage >= 0.5, 'Debe tener alta cobertura');

    const privateReference = await ragService.retrieve({
      tenantId: tenantA,
      workshopVersion: {
        subjectId:subjectA,
        config:{knowledgeMode:'HYBRID',knowledgeSourceIds:[sourceVerifiedA.id],knowledgeSourceRoles:{[sourceVerifiedA.id]:'PRIVATE_REFERENCE'}}
      },
      query:'reacción exotérmica calor',k:3
    });
    assert.equal(privateReference.retrieved.length,0,'Las fuentes marcadas como referencia privada no se envían al contexto del estudiante.');

  } finally {
    await closeDbPool();
  }
});
