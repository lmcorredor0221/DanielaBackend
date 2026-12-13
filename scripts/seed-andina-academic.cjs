'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const dotenv = require('dotenv');

const ROOT = path.resolve(__dirname, '..');
const DATASET_PATH = path.join(ROOT, 'db/datasets/andina/academic-baseline.json');
const CIENCIAS_BASICAS_MANIFEST_PATH = path.join(ROOT, 'db/datasets/andina/ciencias-basicas/manifest.json');
const CIENCIAS_BASICAS_DATASET_ID = 'andina-ciencias-basicas-v1';
const EXPECTED_HOST = '127.0.0.1';
const EXPECTED_PORT = '5432';
const PLATFORM_DATABASE = 'plataforma_pedagogica';
const TEST_DATABASE = 'plataforma_test_disposable';
const EXPECTED_CIENCIAS_BASICAS_PACKAGE_IDS = ['ALG', 'PRE', 'TRI', 'DIF', 'INT', 'MUL', 'LIN', 'FIS'];

function loadDataset(file = DATASET_PATH) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  validateDataset(data);
  return data;
}

function validateDataset(data) {
  if (data?.schemaVersion !== 2 || data?.tenant?.id !== 'inst_andina' || data?.tenant?.slug !== 'andina') {
    throw new Error('Manifiesto Andina inválido o tenant no autorizado.');
  }
  if (!data.faculty?.id || !data.period?.id || !data.subject?.id || !data.section?.id) {
    throw new Error('El manifiesto académico está incompleto.');
  }
  if (data.faculty.id !== data.subject.facultyId || data.subject.id !== data.section.subjectId || data.period.id !== data.section.periodId) {
    throw new Error('El manifiesto contiene relaciones académicas inconsistentes.');
  }
  if (data.students?.length !== 8 || data.enrollments?.length !== 8) {
    throw new Error('El baseline requiere exactamente ocho estudiantes y matrículas.');
  }
  const studentIds = new Set(data.students.map((student) => student.id));
  if (studentIds.size !== 8 || data.enrollments.some((enrollment) => !studentIds.has(enrollment.studentId))) {
    throw new Error('El mapa estable de estudiantes/matrículas está duplicado o incompleto.');
  }
  if (data.enrollments.some((enrollment) => enrollment.sectionId !== data.section.id)) {
    throw new Error('Cada matrícula del baseline debe apuntar al grupo A.');
  }
  if (data.students.some((student) => !student.existingAccount && !String(student.email || '').endsWith('.invalid'))) {
    throw new Error('Las cuentas sintéticas deben usar un dominio no enrutable .invalid.');
  }
  return true;
}

function validateCienciasBasicasManifest(manifest) {
  if (manifest?.schemaVersion !== 2 || manifest?.datasetId !== CIENCIAS_BASICAS_DATASET_ID
      || manifest?.tenantId !== 'inst_andina' || manifest?.baseDatasetId !== 'andina-academic-baseline'
      || manifest?.academicReview !== 'pending-human-review-before-workshop-publication'
      || manifest?.dataClassification !== 'synthetic-demo-data'
      || !manifest.period?.id || !manifest.period?.name || manifest.period.current !== true
      || !Number.isFinite(Date.parse(manifest.period.startDate)) || !Number.isFinite(Date.parse(manifest.period.endDate))
      || Date.parse(manifest.period.startDate) >= Date.parse(manifest.period.endDate)
      || !manifest.faculty?.id || !manifest.faculty?.code || !manifest.faculty?.name
      || !Array.isArray(manifest.packages) || manifest.packages.length !== EXPECTED_CIENCIAS_BASICAS_PACKAGE_IDS.length) {
    throw new Error('Manifiesto Ciencias Básicas inválido o tenant no autorizado.');
  }
  const packageIdsAvailable = manifest.packages.map((pkg) => pkg.id);
  if (new Set(packageIdsAvailable).size !== packageIdsAvailable.length) throw new Error('El manifiesto contiene paquetes duplicados.');
  if (EXPECTED_CIENCIAS_BASICAS_PACKAGE_IDS.some((id) => !packageIdsAvailable.includes(id))) {
    throw new Error('El manifiesto no contiene las ocho asignaturas esperadas.');
  }
  for (const pkg of manifest.packages) {
    const label = `Paquete ${pkg?.id || '(sin ID)'}`;
    if (!pkg?.subject?.id || !pkg.subject.code || !pkg.subject.name
        || !Number.isInteger(pkg.subject.credits) || pkg.subject.credits < 1 || !pkg.subject.gradeLevel) {
      throw new Error(`${label}: materia incompleta.`);
    }
    if (!pkg.section?.id || !pkg.section.groupName || !Number.isInteger(pkg.section.capacity)
        || pkg.section.capacity < 8 || !Array.isArray(pkg.section.schedule?.days)
        || pkg.section.schedule.days.length === 0 || !pkg.section.schedule.startTime
        || !pkg.section.schedule.endTime || !pkg.section.schedule.room
        || pkg.section.schedule.provisional !== true
        || pkg.section.schedule.dataClassification !== 'synthetic-demo-data') {
      throw new Error(`${label}: sección/horario incompleto o no marcado provisional.`);
    }
  }
  return true;
}

function loadCienciasBasicasPackages(packageIds = []) {
  const manifest = JSON.parse(fs.readFileSync(CIENCIAS_BASICAS_MANIFEST_PATH, 'utf8'));
  validateCienciasBasicasManifest(manifest);
  if (!Array.isArray(packageIds) || packageIds.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new Error('La selección de paquetes debe ser una lista de IDs no vacíos.');
  }
  const packageIdsAvailable = manifest.packages.map((pkg) => pkg.id);
  const selectedIds = packageIds.length ? packageIds : packageIdsAvailable;
  if (new Set(selectedIds).size !== selectedIds.length) throw new Error('La selección contiene paquetes duplicados.');
  const unknown = selectedIds.filter((id) => !packageIdsAvailable.includes(id));
  if (unknown.length) throw new Error(`Paquetes Ciencias Básicas desconocidos: ${unknown.join(', ')}.`);
  const selected = selectedIds.map((id) => manifest.packages.find((pkg) => pkg.id === id));
  const base = loadDataset();
  const subjectIds = new Set();
  const subjectCodes = new Set();
  const sectionIds = new Set();
  const datasets = selected.map((pkg) => {
    const dataset = {
      ...base,
      datasetId: `${manifest.datasetId}-${pkg.id.toLowerCase()}`,
      academicReview: manifest.academicReview,
      dataClassification: manifest.dataClassification,
      period: { ...manifest.period },
      faculty: manifest.faculty,
      subject: { ...pkg.subject, facultyId: manifest.faculty.id },
      section: {
        ...pkg.section,
        subjectId: pkg.subject.id,
        periodId: manifest.period.id,
        teacherId: base.section.teacherId
      },
      enrollments: base.students.map((student) => ({
        id: `enr_cb_${pkg.id.toLowerCase()}_${student.profileKey.toLowerCase()}`,
        studentId: student.id,
        sectionId: pkg.section.id
      }))
    };
    validateDataset(dataset);
    if (subjectIds.has(dataset.subject.id) || subjectCodes.has(dataset.subject.code) || sectionIds.has(dataset.section.id)) {
      throw new Error(`El paquete ${pkg.id} reutiliza un ID o código de otra asignatura del manifiesto.`);
    }
    subjectIds.add(dataset.subject.id);
    subjectCodes.add(dataset.subject.code);
    sectionIds.add(dataset.section.id);
    if (dataset.assessmentPolicy?.status !== 'not-configured') {
      throw new Error(`El paquete ${pkg.id} no puede asignar una política de evaluación sin revisión docente.`);
    }
    return { packageId: pkg.id, dataset };
  });
  return { manifest, datasets };
}

function validateTarget(connectionString, { confirmTenant = '', expectedTestUrl = '', localMode = false } = {}) {
  let target;
  try { target = new URL(connectionString || ''); } catch { throw new Error('Configura una URL PostgreSQL válida de forma explícita.'); }
  const database = decodeURIComponent(target.pathname.replace(/^\//, ''));
  const port = target.port || EXPECTED_PORT;
  if (!['postgres:', 'postgresql:'].includes(target.protocol)
      || target.hostname !== EXPECTED_HOST
      || !target.username
      || !target.password
      || target.search
      || target.hash) {
    throw new Error('Destino rechazado: se admite solo PostgreSQL local en 127.0.0.1 sin opciones adicionales.');
  }
  if (database === PLATFORM_DATABASE) {
    if (confirmTenant !== 'inst_andina') throw new Error('La escritura en plataforma_pedagogica requiere confirmar ANDINA_ACADEMIC_CONFIRM=inst_andina.');
    if (port !== EXPECTED_PORT && !(localMode && port === '5433')) {
      throw new Error('Destino rechazado: plataforma_pedagogica acepta :5432 o la instancia local aislada :5433 mediante --local.');
    }
  } else if (database === TEST_DATABASE) {
    if (port !== EXPECTED_PORT) throw new Error('Destino rechazado: plataforma_test_disposable debe usar :5432.');
    if (!expectedTestUrl || expectedTestUrl !== connectionString) throw new Error('La DB desechable debe coincidir exactamente con TEST_DATABASE_URL.');
  } else {
    throw new Error(`Destino rechazado: la base debe ser ${PLATFORM_DATABASE} o ${TEST_DATABASE}.`);
  }
  return { host: EXPECTED_HOST, port: Number(port), database };
}

function referenceError(message, code = 'ACADEMIC_REFERENCE_INVALID', status = 422) {
  return Object.assign(new Error(message), { code, status });
}

async function insertOnly(client, table, id, sql, values, tenantId, counts) {
  const existing = await client.query(`SELECT tenant_id FROM ${table} WHERE id = $1;`, [id]);
  if (existing.rows.length) {
    if (existing.rows[0].tenant_id !== tenantId) {
      throw referenceError(`El ID estable ${id} ya pertenece a otra institución.`, 'ACADEMIC_ID_TENANT_CONFLICT', 409);
    }
    counts.skipped[table] = (counts.skipped[table] || 0) + 1;
    return false;
  }
  await client.query(sql, values);
  counts.inserted[table] = (counts.inserted[table] || 0) + 1;
  return true;
}

const CURRICULUM_SCOPE_KEY = 'NULL:LEGACY_TEMPLATE';
const RELATION_SEEDS = [
  ['concepts', 'competencyIds', 'competency_concepts', 'concept_id', 'competency_id'],
  ['learningObjectives', 'competencyIds', 'objective_competencies', 'objective_id', 'competency_id'],
  ['learningObjectives', 'conceptIds', 'objective_concepts', 'objective_id', 'concept_id'],
  ['curriculumCriteria', 'competencyIds', 'criterion_competencies', 'criterion_id', 'competency_id'],
  ['curriculumCriteria', 'objectiveIds', 'criterion_objectives', 'criterion_id', 'objective_id'],
  ['curriculumCriteria', 'conceptIds', 'criterion_concepts', 'criterion_id', 'concept_id', 'LEARNING_ASSESSMENT'],
  ['curriculumCriteria', 'contextConceptIds', 'criterion_concepts', 'criterion_id', 'concept_id', 'CONTEXT']
];

async function seedPedagogicalCurriculum(client, tenantId, subjectId, dataset, counts) {
  const links = value => (value || []).map(link => typeof link === 'string' ? { id: link, origin: 'EXPLICIT' } : link);
  for (const competency of dataset.competencies) {
    await insertOnly(client, 'competencies', competency.id,
      'INSERT INTO competencies (id,tenant_id,subject_id,name,description) VALUES ($1,$2,$3,$4,$5);',
      [competency.id, tenantId, subjectId, competency.name, competency.description || null], tenantId, counts);
  }
  for (const concept of dataset.concepts) {
    await insertOnly(client, 'concepts', concept.id,
      'INSERT INTO concepts (id,tenant_id,subject_id,name,description) VALUES ($1,$2,$3,$4,$5);',
      [concept.id, tenantId, subjectId, concept.name, concept.description || ''], tenantId, counts);
  }
  for (const objective of dataset.learningObjectives) {
    await insertOnly(client, 'learning_objectives', objective.id,
      'INSERT INTO learning_objectives (id,tenant_id,subject_id,text) VALUES ($1,$2,$3,$4);',
      [objective.id, tenantId, subjectId, objective.text], tenantId, counts);
  }
  for (const criterion of dataset.curriculumCriteria) {
    await insertOnly(client, 'curriculum_criteria', criterion.id,
      'INSERT INTO curriculum_criteria (id,tenant_id,subject_id,text) VALUES ($1,$2,$3,$4);',
      [criterion.id, tenantId, subjectId, criterion.text], tenantId, counts);
  }

  for (const [collection, sourceKey, table, sourceColumn, targetColumn, role] of RELATION_SEEDS) {
    for (const source of dataset[collection] || []) {
      for (const link of links(source[sourceKey])) {
        const targetId = link.id;
        if (typeof targetId !== 'string' || !targetId || !['EXPLICIT','INFERRED'].includes(link.origin || 'EXPLICIT')
            || (link.origin === 'INFERRED' && !String(link.evidence || '').trim())) {
          throw referenceError(`Metadatos de relación inválidos en ${source.id}.`, 'PEDAGOGICAL_SEED_RELATION_INVALID');
        }
        const roleColumn = table === 'criterion_concepts' ? ',relation_role' : '';
        const roleValue = table === 'criterion_concepts' ? `,'${role}'` : '';
        const conflictColumns = `tenant_id,subject_id,offering_scope_key,${sourceColumn},${targetColumn}${table === 'criterion_concepts' ? ',relation_role' : ''}`;
        const result = await client.query(`INSERT INTO ${table}
          (tenant_id,subject_id,offering_scope_key,${sourceColumn},${targetColumn}${roleColumn},origin,evidence,confidence,status,revision,approved_by_id,created_at)
          VALUES($1,$2,$3,$4,$5${roleValue},$6,$7,$8,'ACTIVE',1,$9,$10)
          ON CONFLICT(${conflictColumns}) DO NOTHING`,
        [tenantId, subjectId, CURRICULUM_SCOPE_KEY, source.id, targetId, link.origin || 'EXPLICIT', link.evidence || null,
          link.confidence ?? null, link.approvedById || null, Date.now()]);
        const bucket=result.rowCount?'inserted':'skipped';
        counts[bucket][table]=(counts[bucket][table]||0)+(result.rowCount||1);
      }
    }
  }
  await client.query(`INSERT INTO curriculum_revisions(tenant_id,subject_id,offering_scope_key,revision,updated_at)
    VALUES($1,$2,$3,1,$4) ON CONFLICT(tenant_id,subject_id,offering_scope_key) DO NOTHING`,
  [tenantId, subjectId, CURRICULUM_SCOPE_KEY, Date.now()]);
}

async function requireStableUser(client, tenantId, id, role) {
  const { rows } = await client.query('SELECT tenant_id, role, status FROM users WHERE id=$1;', [id]);
  if (!rows.length || rows[0].tenant_id !== tenantId || rows[0].role !== role || rows[0].status !== 'ACTIVE') {
    throw referenceError(`La cuenta estable requerida ${id} no existe, está inactiva o tiene un rol/tenant distinto.`, 'ACADEMIC_ACCOUNT_MISMATCH', 409);
  }
}

async function applyAndinaAcademicBaseline(pool, dataset = loadDataset()) {
  validateDataset(dataset);
  const tenantId = dataset.tenant.id;
  const client = await pool.connect();
  const counts = { inserted: {}, skipped: {} };
  try {
    await client.query('BEGIN;');
    await client.query("SELECT set_config('app.tenant_id',$1,true);", [tenantId]);
    await client.query("SELECT set_config('app.current_tenant_id',$1,true);", [tenantId]);
    await client.query('SET LOCAL ROLE app_rw;');

    const tenant = await client.query('SELECT id,slug,status,regional FROM tenants WHERE id=$1 FOR SHARE;', [tenantId]);
    if (!tenant.rows.length || tenant.rows[0].slug !== dataset.tenant.slug || tenant.rows[0].status !== 'ACTIVE') {
      throw referenceError('Universidad Andina no existe o no está activa en la base objetivo.', 'ANDINA_TENANT_NOT_READY', 409);
    }
    if (tenant.rows[0].regional?.timezone !== 'America/Bogota' || tenant.rows[0].regional?.locale !== 'es-CO') {
      throw referenceError('La configuración regional de Andina no coincide con Bogotá/es-CO.', 'ANDINA_REGIONAL_MISMATCH', 409);
    }

    await requireStableUser(client, tenantId, dataset.responsibleAdministratorUserId, 'admin');
    await requireStableUser(client, tenantId, dataset.section.teacherId, 'docente');

    const existingFaculty = await client.query('SELECT tenant_id FROM faculties WHERE id=$1;', [dataset.faculty.id]);
    if (existingFaculty.rows.length && existingFaculty.rows[0].tenant_id !== tenantId) {
      throw referenceError('El ID de facultad ya pertenece a otro tenant.', 'ACADEMIC_ID_TENANT_CONFLICT', 409);
    }
    await insertOnly(client, 'faculties', dataset.faculty.id,
      'INSERT INTO faculties (id,tenant_id,code,name) VALUES ($1,$2,$3,$4);',
      [dataset.faculty.id, tenantId, dataset.faculty.code, dataset.faculty.name], tenantId, counts);

    const periodStart = Date.parse(dataset.period.startDate);
    const periodEnd = Date.parse(dataset.period.endDate);
    if (!Number.isFinite(periodStart) || !Number.isFinite(periodEnd) || periodStart >= periodEnd) {
      throw new Error('Las fechas del período académico no son válidas.');
    }
    const existingPeriod = await client.query('SELECT tenant_id,name,current,start_date,end_date FROM academic_periods WHERE id=$1;', [dataset.period.id]);
    if (existingPeriod.rows.length) {
      const row = existingPeriod.rows[0];
      if (row.tenant_id !== tenantId) {
        throw referenceError('El período estable ya pertenece a otra institución.', 'ACADEMIC_ID_TENANT_CONFLICT', 409);
      }
      if (row.name !== dataset.period.name || row.current !== dataset.period.current
          || Number(row.start_date) !== periodStart || Number(row.end_date) !== periodEnd) {
        throw referenceError(`El período ${dataset.period.id} no coincide con el manifiesto; no se modificó.`, 'ACADEMIC_PERIOD_CONFLICT', 409);
      }
    }
    await insertOnly(client, 'academic_periods', dataset.period.id,
      'INSERT INTO academic_periods (id,tenant_id,name,current,start_date,end_date) VALUES ($1,$2,$3,$4,$5,$6);',
      [dataset.period.id, tenantId, dataset.period.name, dataset.period.current, periodStart, periodEnd], tenantId, counts);

    const subjectCodeConflict = await client.query(
      'SELECT id FROM subjects WHERE tenant_id=$1 AND code=$2 AND id<>$3;',
      [tenantId, dataset.subject.code, dataset.subject.id]
    );
    if (subjectCodeConflict.rows.length) {
      throw referenceError(
        `El código de materia ${dataset.subject.code} ya pertenece a ${subjectCodeConflict.rows[0].id}; no se sobrescribió.`,
        'ACADEMIC_SUBJECT_CODE_CONFLICT', 409
      );
    }
    await insertOnly(client, 'subjects', dataset.subject.id,
      'INSERT INTO subjects (id,tenant_id,faculty_id,code,name,credits,grade_level) VALUES ($1,$2,$3,$4,$5,$6,$7);',
      [dataset.subject.id, tenantId, dataset.subject.facultyId, dataset.subject.code, dataset.subject.name, dataset.subject.credits, dataset.subject.gradeLevel], tenantId, counts);

    const studentsById = new Map(dataset.students.map((student) => [student.id, student]));
    for (const student of dataset.students) {
      if (student.existingAccount) {
        await requireStableUser(client, tenantId, student.id, 'estudiante');
        counts.skipped.users = (counts.skipped.users || 0) + 1;
      } else {
        await insertOnly(client, 'users', student.id,
          "INSERT INTO users (id,tenant_id,email,name,role,provider,status,created_at) VALUES ($1,$2,$3,$4,'estudiante','local','ACTIVE',$5);",
          [student.id, tenantId, student.email, student.name, periodStart], tenantId, counts);
      }
    }

    const initialEnrolledCount = dataset.enrollments.filter((enrollment) => enrollment.sectionId === dataset.section.id).length;
    if (initialEnrolledCount > dataset.section.capacity) throw new Error('El baseline excede el cupo del grupo.');
    await insertOnly(client, 'class_sections', dataset.section.id,
      'INSERT INTO class_sections (id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);',
      [dataset.section.id, tenantId, dataset.section.subjectId, dataset.section.groupName, dataset.section.periodId, JSON.stringify(dataset.section.schedule), dataset.section.teacherId, dataset.section.capacity, initialEnrolledCount], tenantId, counts);

    for (const enrollment of dataset.enrollments) {
      if (!studentsById.has(enrollment.studentId)) throw new Error(`Estudiante no presente en el manifiesto: ${enrollment.studentId}`);
      await insertOnly(client, 'enrollments', enrollment.id,
        'INSERT INTO enrollments (id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES ($1,$2,$3,$4,$5,$6,$7);',
        [enrollment.id, tenantId, enrollment.studentId, dataset.subject.id, enrollment.sectionId, 'ACTIVE', periodStart], tenantId, counts);
    }


    const integrity = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM faculties WHERE tenant_id=$1 AND id=$2) AS faculties,
        (SELECT COUNT(*)::int FROM academic_periods WHERE tenant_id=$1 AND id=$3) AS periods,
        (SELECT COUNT(*)::int FROM subjects WHERE tenant_id=$1 AND id=$4 AND faculty_id=$2) AS subjects,
        (SELECT COUNT(*)::int FROM class_sections s WHERE s.tenant_id=$1 AND s.id=$5 AND s.subject_id=$4 AND s.period_id=$3 AND s.teacher_id=$6) AS sections,
        (SELECT COUNT(*)::int FROM enrollments e JOIN users u ON u.tenant_id=e.tenant_id AND u.id=e.student_id JOIN class_sections s ON s.tenant_id=e.tenant_id AND s.id=e.section_id WHERE e.tenant_id=$1 AND e.subject_id=$4 AND e.status='ACTIVE' AND u.role='estudiante' AND s.subject_id=e.subject_id) AS validEnrollments,
        (SELECT COUNT(*)::int FROM auth_identities WHERE tenant_id=$1 AND user_id=ANY($7::varchar[])) AS newStudentIdentities,
        (SELECT COUNT(*)::int FROM class_sections WHERE tenant_id=$1 AND id=$5 AND enrolled_count=(SELECT COUNT(*) FROM enrollments WHERE tenant_id=$1 AND section_id=$5 AND status='ACTIVE') AND capacity>=enrolled_count) AS capacityConsistent
    `, [tenantId, dataset.faculty.id, dataset.period.id, dataset.subject.id, dataset.section.id, dataset.section.teacherId, dataset.students.filter((student) => !student.existingAccount).map((student) => student.id)]);
    const row = integrity.rows[0];
    if (row.faculties !== 1 || row.periods !== 1 || row.subjects !== 1 || row.sections !== 1
        || row.validenrollments !== 8 || row.newstudentidentities !== 0
        || row.capacityconsistent !== 1) {
      throw referenceError('La verificación de integridad del baseline Andina falló; se revierte la carga.', 'ACADEMIC_BASELINE_INTEGRITY_FAILED', 409);
    }

    await client.query('COMMIT;');
    return {
      success: true,
      tenantId,
      counts,
      integrity: {
        faculty: row.faculties,
        period: row.periods,
        subject: row.subjects,
        section: row.sections,
        activeEnrollments: row.validenrollments,
        newStudentAuthIdentities: row.newstudentidentities,
        capacityConsistent: row.capacityconsistent === 1
      }
    };
  } catch (error) {
    await client.query('ROLLBACK;').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function applyAndinaAcademicPackages(pool, packageIds = []) {
  // Validate every selected package before opening the first transaction so a malformed later
  // package cannot leave a partially applied batch. Each subject remains its own atomic,
  // insert-only transaction and can be safely replayed after interruption.
  const { manifest, datasets } = loadCienciasBasicasPackages(packageIds);
  const completedPackages = [];
  for (const item of datasets) {
    try {
      const result = await applyAndinaAcademicBaseline(pool, item.dataset);
      completedPackages.push({ packageId: item.packageId, ...result });
    } catch (error) {
      error.completedPackages = completedPackages.map(({ packageId }) => packageId);
      error.failedPackageId = item.packageId;
      throw error;
    }
  }
  return { success: true, datasetId: manifest.datasetId, packageIds: completedPackages.map(({ packageId }) => packageId), completedPackages };
}

async function runCli(argv = process.argv.slice(2), env = process.env) {
  const isDryRun = argv.includes('--dry-run');
  const isApply = argv.includes('--apply');
  const localMode = argv.includes('--local');
  const cienciasBasicas = argv.includes('--ciencias-basicas');
  const packageFlagIndex = argv.indexOf('--packages');
  const packageIds = packageFlagIndex >= 0 ? String(argv[packageFlagIndex + 1] || '').split(',').map((id) => id.trim()).filter(Boolean) : [];
  const allowedFlags = new Set(['--dry-run', '--apply', '--local', '--ciencias-basicas', '--packages']);
  if (isDryRun === isApply || argv.some((arg, index) => !allowedFlags.has(arg)
      && !(index > 0 && argv[index - 1] === '--packages'))
      || (packageFlagIndex >= 0 && (!argv[packageFlagIndex + 1] || packageIds.length === 0))
      || (!cienciasBasicas && packageFlagIndex >= 0)) {
    throw new Error('Uso: node scripts/seed-andina-academic.cjs --dry-run --local [--ciencias-basicas --packages ALG,PRE] | --apply --local [--ciencias-basicas --packages ALG,PRE] con ANDINA_ACADEMIC_CONFIRM=inst_andina.');
  }
  const localEnvPath = path.join(ROOT, '.env');
  const localEnv = fs.existsSync(localEnvPath) ? dotenv.parse(fs.readFileSync(localEnvPath)) : {};
  const connectionString = localMode ? localEnv.DATABASE_URL : env.ANDINA_ACADEMIC_DATABASE_URL;
  const target = validateTarget(connectionString, {
    confirmTenant: isApply ? env.ANDINA_ACADEMIC_CONFIRM : 'inst_andina',
    expectedTestUrl: env.TEST_DATABASE_URL || '',
    localMode
  });
  if (target.database === PLATFORM_DATABASE && !localMode) throw new Error('Para la base de plataforma usa --local; no se acepta una URL de plataforma suministrada por variable.');
  const selectedPackages = cienciasBasicas ? loadCienciasBasicasPackages(packageIds) : null;
  if (isDryRun) {
    process.stdout.write(`${JSON.stringify({
      dryRun: true,
      target,
      datasetId: selectedPackages?.manifest.datasetId || loadDataset().datasetId,
      packageIds: selectedPackages?.datasets.map(({ packageId }) => packageId)
    })}\n`);
    return;
  }
  if (target.database === TEST_DATABASE && !env.TEST_DATABASE_URL) throw new Error('La DB de prueba requiere TEST_DATABASE_URL exacta.');
  const pool = new Pool({ connectionString, max: 1 });
  try {
    const result = selectedPackages
      ? await applyAndinaAcademicPackages(pool, packageIds)
      : await applyAndinaAcademicBaseline(pool);
    process.stdout.write(`${JSON.stringify({ target, ...result })}\n`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  runCli().catch((error) => {
    const progress = Array.isArray(error.completedPackages) ? `; completed=${error.completedPackages.join(',')}; failed=${error.failedPackageId}` : '';
    console.error(`[andina-academic] ${error.code || 'ERROR'}: ${error.message}${progress}`);
    process.exitCode = 1;
  });
}

module.exports = { loadDataset, validateDataset, validateTarget, validateCienciasBasicasManifest, loadCienciasBasicasPackages, applyAndinaAcademicBaseline, applyAndinaAcademicPackages, seedPedagogicalCurriculum, runCli };
