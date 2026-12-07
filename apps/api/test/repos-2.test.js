import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import {
  PgTenantRepository,
  PgUserRepository,
  PgAcademicRepository,
  PgWorkshopRepository,
  PgAssignmentRepository,
  PgSessionRepository,
  PgEvidenceRepository,
  PgEvaluationRepository,
  PgGradeRepository,
  PgKnowledgeRepository,
  PgProfileRepository,
  PgAiCallRepository
} from '../dist/infrastructure/pg/index.js';
import {
  Tenant,
  User,
  AcademicPeriod,
  Subject,
  ClassSection,
  Competency,
  Workshop,
  WorkshopAssignment,
  LearningSession,
  EvidenceRecord,
  FinalEvaluation,
  LearningProfile,
  ImmutableVersionError,
  ConcurrencyConflictError
} from '@plataforma/domain';

test('T042 - Repositorios Lote 2: Talleres, Asignaciones, Sesiones, Evidencias, Evaluaciones, Notas, RAG, Perfiles, IA', async () => {
  await withTestDb(async (pool) => {
    // Inicializar repositorios
    const tenantRepo = new PgTenantRepository(pool);
    const userRepo = new PgUserRepository(pool);
    const academicRepo = new PgAcademicRepository(pool);
    const workshopRepo = new PgWorkshopRepository(pool);
    const assignmentRepo = new PgAssignmentRepository(pool);
    const sessionRepo = new PgSessionRepository(pool);
    const evidenceRepo = new PgEvidenceRepository(pool);
    const evaluationRepo = new PgEvaluationRepository(pool);
    const gradeRepo = new PgGradeRepository(pool);
    const knowledgeRepo = new PgKnowledgeRepository(pool);
    const profileRepo = new PgProfileRepository(pool);
    const aiCallRepo = new PgAiCallRepository(pool);

    const now = Date.now();
    const tenantA = 'tnt_alpha';
    const tenantB = 'tnt_beta';

    // 0. Sembrar tenants base
    await tenantRepo.save(
      new Tenant(tenantA, 'alpha', 'Alpha High', 'alpha.edu', 'MINORS_STRICT_LEY1581', true, 'ACTIVE', {}, {}, now, now)
    );
    await tenantRepo.save(
      new Tenant(tenantB, 'beta', 'Beta High', 'beta.edu', 'MINORS_STRICT_LEY1581', true, 'ACTIVE', {}, {}, now, now)
    );

    // Sembrar usuarios (profesor y estudiante)
    const teacherA = new User('usr_prof_a', tenantA, 'prof@alpha.edu', 'Profesor A', 'docente', 'local', 'ACTIVE', now, now);
    const studentA = new User('usr_est_a', tenantA, 'est@alpha.edu', 'Estudiante A', 'estudiante', 'local', 'ACTIVE', now, now);
    await userRepo.save(teacherA);
    await userRepo.save(studentA);

    // Sembrar periodo académico, materia, sección y competencia
    const periodA = new AcademicPeriod(`per_2026_1_${now}`, tenantA, `2026-1-${now}`, true, now, now + 86400000);
    await academicRepo.savePeriod(periodA);

    await academicRepo.createFaculty({ id: 'fac_ciencias', tenantId: tenantA, code: 'BIO', name: 'Ciencias' });

    const subjectA = new Subject('subj_bio', tenantA, 'fac_ciencias', 'BIO101', 'Biología Celular', 3);
    await academicRepo.saveSubject(subjectA);

    const sectionA = new ClassSection(
      'sec_10a',
      tenantA,
      subjectA.id,
      '10A',
      periodA.id,
      { days: ['LUN', 'MIE'], startTime: '08:00', endTime: '10:00' },
      teacherA.id,
      30,
      0
    );
    await academicRepo.saveSection(sectionA);

    const compA = new Competency('comp_cel', tenantA, subjectA.id, 'C-01', 'Reconoce la célula vegetal y fotosíntesis');
    await academicRepo.saveCompetency(compA);

    // ================= 1. WorkshopRepo (borradores y versiones inmutables con hash) =================
    const workshopConfig = {
      objective: 'Aprender fotosíntesis',
      phases: [
        { name: 'EXPLORE', items: [] },
        { name: 'APPLY', items: [] }
      ],
      evalMode: 'Híbrida',
      minConfidence: 80,
      rubricCriteria: []
    };

    const workshop = new Workshop(
      'wsp_foto',
      tenantA,
      subjectA.id,
      'Taller de Fotosíntesis',
      'PUBLISHED',
      1,
      workshopConfig
    );
    await workshopRepo.save(workshop);

    // Crear y guardar borrador de taller
    const { AuthoringDraftService } = await import('../dist/application/authoring/draft-service.js');
    const createdDraft = await new AuthoringDraftService(pool).create(
      { tenantId: tenantA, userId: teacherA.id, role: 'docente' },
      { subjectId: subjectA.id, title: 'Taller de Fotosíntesis', config: workshopConfig }
    );
    await workshopRepo.saveDraft({
      id: createdDraft.id,
      tenantId: tenantA,
      teacherId: teacherA.id,
      subjectId: subjectA.id,
      title: 'Taller de Fotosíntesis',
      config: workshopConfig,
      version: createdDraft.revision,
      createdAt: now,
      updatedAt: now
    });
    const draftFound = await workshopRepo.findDraftById(tenantA, createdDraft.id);
    assert.ok(draftFound);
    assert.equal(draftFound.teacherId, teacherA.id);

    // Guardar versión 1 inmutable
    await workshopRepo.saveVersion({
      id: 'wver_1',
      workshopId: workshop.id,
      tenantId: tenantA,
      versionNumber: 1,
      createdAt: now,
      createdById: teacherA.id,
      changeNote: 'Versión inicial aprobada',
      config: workshopConfig,
      tutorPromptSpec: 'Tutor prompt spec',
      evaluatorPromptSpec: 'Evaluator prompt spec'
    });

    const vFound = await workshopRepo.findVersion(tenantA, workshop.id, 1);
    assert.ok(vFound);
    assert.ok(vFound.contentHash);
    assert.equal(vFound.versionNumber, 1);

    // Intento de reescribir versión 1 ⇒ DEBE FALLAR con ImmutableVersionError
    await assert.rejects(
      async () => {
        await workshopRepo.saveVersion({
          id: 'wver_1_bis',
          workshopId: workshop.id,
          tenantId: tenantA,
          versionNumber: 1,
          createdAt: now,
          createdById: teacherA.id,
          changeNote: 'Intento de modificar versión inmutable',
          config: { ...workshopConfig, objective: 'Hacked' },
          tutorPromptSpec: 'Tutor hacked',
          evaluatorPromptSpec: 'Evaluator hacked'
        });
      },
      (err) => err instanceof ImmutableVersionError
    );

    // ================= 2. AssignmentRepo =================
    const assignment = new WorkshopAssignment(
      'asg_foto_10a',
      tenantA,
      workshop.id,
      sectionA.id,
      1, // versión 1
      20,
      true,
      'Híbrida',
      80,
      now + 86400000,
      'PUBLISHED'
    );
    await assignmentRepo.save(assignment);

    const asgFound = await assignmentRepo.findById(tenantA, assignment.id);
    assert.ok(asgFound);
    assert.equal(asgFound.sectionId, sectionA.id);
    assert.equal(asgFound.publishedVersionNumber, 1);

    // ================= 3. SessionRepo (bloqueo optimista version) =================
    const session = new LearningSession(
      'ses_est_1',
      tenantA,
      studentA.id,
      assignment.id,
      1, // workshop version
      0,
      0,
      0,
      0,
      0,
      0,
      'ACTIVE',
      now,
      now,
      [{ role: 'ai', text: '¡Bienvenido al taller!', timestamp: now }],
      1 // session version inicial
    );
    await sessionRepo.save(session);
    assert.equal(session.version, 1);

    // Modificación secuencial válida
    session.recordAttempt();
    await sessionRepo.save(session);
    assert.equal(session.version, 2);

    // Concurrencia: dos escrituras concurrentes que parten de version=2
    // Worker 1 avanza a version 3
    session.recordAttempt();
    await sessionRepo.save(session, 2);
    assert.equal(session.version, 3);

    // Worker 2 intenta guardar con la versión vieja (esperaba version 2, pero ya es 3)
    const staleSession = new LearningSession(
      'ses_est_1',
      tenantA,
      studentA.id,
      assignment.id,
      1,
      0,
      0,
      5,
      1,
      5,
      1,
      'ACTIVE',
      now,
      now,
      [],
      2 // Versión desactualizada
    );

    await assert.rejects(
      async () => {
        await sessionRepo.save(staleSession, 2);
      },
      (err) => err instanceof ConcurrencyConflictError
    );

    // ================= 4. EvidenceRepo =================
    const evidence = new EvidenceRecord(
      'evi_foto_1',
      tenantA,
      session.id,
      studentA.id,
      assignment.id,
      compA.id,
      'EXPLORE',
      'El tilacoide realiza la fase luminosa',
      undefined,
      'Ninguna',
      'Validación socrática',
      'Correcto y autónomo',
      1,
      true,
      now
    );
    await evidenceRepo.save(evidence);

    const evis = await evidenceRepo.listBySession(tenantA, session.id);
    assert.equal(evis.length, 1);
    assert.equal(evis[0].studentResponse, 'El tilacoide realiza la fase luminosa');
    assert.equal(evis[0].isIndependent, true);

    // ================= 5. EvaluationRepo (+ evaluation_runs) =================
    const evaluation = new FinalEvaluation(
      'eval_foto_1',
      tenantA,
      assignment.id,
      studentA.id,
      session.id,
      'Híbrida',
      'PENDING_REVIEW',
      3,
      90,
      4.8,
      'Demostró dominio completo de la fase luminosa',
      null,
      null,
      undefined,
      null,
      null,
      now
    );
    await evaluationRepo.saveEvaluation(evaluation);

    const evalFound = await evaluationRepo.findEvaluationBySession(tenantA, session.id);
    assert.ok(evalFound);
    assert.equal(evalFound.aiSuggestedScore, 4.8);
    assert.equal(evalFound.status, 'PENDING_REVIEW');

    // Evaluation run
    await evaluationRepo.saveEvaluationRun({
      id: 'run_foto_1',
      tenantId: tenantA,
      assignmentId: assignment.id,
      studentId: studentA.id,
      sessionId: session.id,
      policyVersion: '1.0.0',
      decision: 'PROPOSE',
      reasons: ['HIGH_CONFIDENCE_ACHIEVED'],
      confidence: 90,
      suggestedScore: 4.8,
      proposal: { level: 3 },
      auditTrail: { quotesChecked: 1, validQuotes: 1 },
      createdAt: now
    });
    const runFound = await evaluationRepo.findEvaluationRunById(tenantA, 'run_foto_1');
    assert.ok(runFound);
    assert.equal(runFound.confidence, 90);

    // ================= 6. GradeRepo =================
    await gradeRepo.saveGrade({
      id: 'grd_foto_1',
      tenantId: tenantA,
      assignmentId: assignment.id,
      studentId: studentA.id,
      sectionId: sectionA.id,
      score: 4.8,
      scale: '0.0 - 5.0',
      isPublished: false,
      publishedAt: now
    });

    const gradeFound = await gradeRepo.findGrade(tenantA, studentA.id, assignment.id);
    assert.ok(gradeFound);
    assert.equal(gradeFound.score, 4.8);
    assert.equal(gradeFound.isPublished, false);

    // ================= 7. KnowledgeRepo (fuentes + chunks + búsqueda tsvector) =================
    // Fuente A1: Verificada en Tenant A
    await knowledgeRepo.saveSource({
      id: 'src_bio_ver',
      tenantId: tenantA,
      subjectId: subjectA.id,
      title: 'Manual Oficial de Botánica',
      type: 'PDF',
      reference: 'https://docs.alpha.edu/botanica.pdf',
      verified: true
    });
    const subjectAOther = new Subject('subj_bio_other', tenantA, 'fac_ciencias', 'BIO102', 'Biología Alternativa', 3);
    await academicRepo.saveSubject(subjectAOther);
    await assert.rejects(() => knowledgeRepo.saveSource({
      id: 'src_bio_ver', tenantId: tenantA, subjectId: subjectAOther.id,
      title: 'Documento reasignado', type: 'PDF', reference: 'otra materia', verified: true
    }), error => error.code === 'DOCUMENT_SOURCE_CONTEXT_CONFLICT');
    assert.equal((await knowledgeRepo.findSourceById(tenantA, 'src_bio_ver')).subjectId, subjectA.id,
      'reutilizar un identificador no debe mover la fuente a otra asignatura');
    await knowledgeRepo.saveChunk({
      id: 'chk_bio_1',
      tenantId: tenantA,
      sourceId: 'src_bio_ver',
      chunkIndex: 0,
      title: 'Fotosíntesis y Cloroplastos',
      content: 'La fotosíntesis es el proceso de conversión de luz solar en energía química en los cloroplastos.',
      tokenCount: 20,
      createdAt: now
    });
    await knowledgeRepo.saveSource({
      id: 'src_bio_other', tenantId: tenantA, subjectId: subjectA.id,
      title: 'Otra guía', type: 'PDF', reference: 'otra guía', verified: true
    });
    await assert.rejects(() => knowledgeRepo.saveChunk({
      id: 'chk_bio_1', tenantId: tenantA, sourceId: 'src_bio_other', chunkIndex: 0,
      title: 'Fragmento reasignado', content: 'Contenido de otra fuente.', tokenCount: 5, createdAt: now
    }), error => error.code === 'DOCUMENT_CHUNK_CONTEXT_CONFLICT');

    // Fuente A2: NO verificada en Tenant A
    await knowledgeRepo.saveSource({
      id: 'src_bio_unver',
      tenantId: tenantA,
      subjectId: subjectA.id,
      title: 'Apuntes de Blog de Botánica',
      type: 'EXTERNAL_URL',
      reference: 'https://blog.com/botanica',
      verified: false
    });
    await knowledgeRepo.saveChunk({
      id: 'chk_bio_2',
      tenantId: tenantA,
      sourceId: 'src_bio_unver',
      chunkIndex: 0,
      title: 'Fotosíntesis casera en plantas medicinales',
      content: 'Observaciones empíricas sobre fotosíntesis y luz artificial en invernaderos.',
      tokenCount: 15,
      createdAt: now
    });

    // Fuente B1: Verificada en Tenant B (aislamiento tenant)
    await academicRepo.createFaculty({ id: 'fac_ciencias_b', tenantId: tenantB, code: 'BIO', name: 'Ciencias Beta' });
    const subjectB = new Subject('subj_beta', tenantB, 'fac_ciencias_b', 'BIO201', 'Biología Marina', 3);
    await academicRepo.saveSubject(subjectB);

    await knowledgeRepo.saveSource({
      id: 'src_beta_bio',
      tenantId: tenantB,
      subjectId: 'subj_beta',
      title: 'Biología Marina Beta',
      type: 'PDF',
      reference: 'https://docs.beta.edu/algae.pdf',
      verified: true
    });
    await knowledgeRepo.saveChunk({
      id: 'chk_beta_1',
      tenantId: tenantB,
      sourceId: 'src_beta_bio',
      chunkIndex: 0,
      title: 'Fotosíntesis en algas marinas',
      content: 'La fotosíntesis marina representa más del cincuenta por ciento del oxígeno planetario.',
      tokenCount: 18,
      createdAt: now
    });

    // Búsqueda en Tenant A sin filtro de verified: encuentra ambos chunks de Tenant A, ninguno de Tenant B
    const allA = await knowledgeRepo.searchChunks(tenantA, 'fotosíntesis', { verifiedOnly: false });
    assert.equal(allA.length, 2);
    assert.ok(allA.every((c) => c.id.startsWith('chk_bio_')));

    // Búsqueda en Tenant A con verifiedOnly: true: solo encuentra el chunk verificado
    const verifiedA = await knowledgeRepo.searchChunks(tenantA, 'fotosíntesis', { verifiedOnly: true });
    assert.equal(verifiedA.length, 1);
    assert.equal(verifiedA[0].id, 'chk_bio_1');
    assert.equal(verifiedA[0].verified, true);

    // ================= 8. ProfileRepo =================
    const profile = LearningProfile.create({
      id: 'prof_est_1',
      tenantId: tenantA,
      studentId: studentA.id,
      subjectId: subjectA.id,
      sectionId: sectionA.id,
      competencies: [{ id: compA.id, code: 'C-01', name: compA.name }]
    });
    profile.recordEvidence(compA.id, true, 3, true); // Evidencia confirmada nivel 3
    await profileRepo.saveProfile(profile);

    const profFound = await profileRepo.findByStudentAndSection(tenantA, studentA.id, sectionA.id);
    assert.ok(profFound);
    assert.equal(profFound.overallMasteryPercentage, 100);
    const compProgress = profFound.getCompetencyProgress(compA.id);
    assert.ok(compProgress);
    assert.equal(compProgress.currentLevel, 3);
    assert.equal(compProgress.status, 'CONFIRMED_TEACHER');

    // ================= 9. AiCallRepo =================
    await aiCallRepo.recordCall({
      id: 'call_1',
      tenantId: tenantA,
      userId: studentA.id,
      sessionId: session.id,
      agentType: 'TUTOR',
      provider: 'OPENAI',
      model: 'gpt-4o-mini',
      inputTokens: 1000,
      outputTokens: 200,
      cachedTokens: 100,
      latencyMs: 450,
      estimatedCostUsd: 0.00025,
      createdAt: now
    });

    await aiCallRepo.recordCall({
      id: 'call_2',
      tenantId: tenantA,
      userId: teacherA.id,
      sessionId: null,
      agentType: 'EVALUATOR',
      provider: 'ANTHROPIC',
      model: 'claude-3-5-sonnet',
      inputTokens: 2000,
      outputTokens: 500,
      cachedTokens: 0,
      latencyMs: 850,
      estimatedCostUsd: 0.008,
      createdAt: now + 1000
    });

    const calls = await aiCallRepo.listRecentCalls(tenantA);
    assert.equal(calls.length, 2);

    const usage = await aiCallRepo.getTenantUsage(tenantA, now - 1000, now + 5000);
    assert.equal(usage.totalCalls, 2);
    assert.equal(usage.totalInputTokens, 3000);
    assert.equal(usage.totalOutputTokens, 700);
    assert.ok(Math.abs(usage.totalCostUsd - 0.00825) < 0.000001);
  });
});
