import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import crypto from 'node:crypto';

test.describe('HA09b: contexto del estudiante por matrícula y período', () => {
  let harness, studentId, studentToken;
  const tenantId = 'inst_andina';
  const subjectId = 'ha09b-ui-subject';
  const sectionA = 'ha09b-ui-section-a', sectionB = 'ha09b-ui-section-b';
  const enrollmentA = 'ha09b-ui-enrollment-a', enrollmentB = 'ha09b-ui-enrollment-b';
  const offeringA = 'ha09b-ui-offering-a', offeringB = 'ha09b-ui-offering-b';
  const profileSections = [], gradeSections = [], pathwaySections = [], historyOfferings = [];

  test.beforeAll(async () => {
    process.env.AI_MODE = 'simulated';
    harness = new E2EHarness();
    await harness.start();
    studentId = `ha09b_ui_${crypto.randomBytes(6).toString('hex')}`;
    studentToken = await harness.createSessionToken({ tenantId, userId: studentId,
      email: `${studentId}@andina.edu`, role: 'estudiante', name: 'Estudiante HA09b' });
  });

  test.afterAll(async () => {
    if (!harness) return;
    if (studentId) {
      await harness.pool.query('DELETE FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2', [tenantId, studentId]);
      await harness.pool.query('DELETE FROM users WHERE tenant_id=$1 AND id=$2', [tenantId, studentId]);
      const residuals = await harness.pool.query(`
        SELECT
          (SELECT count(*)::int FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2) AS auth_sessions,
          (SELECT count(*)::int FROM users WHERE tenant_id=$1 AND id=$2) AS users
      `, [tenantId, studentId]);
      if (residuals.rows[0].auth_sessions !== 0 || residuals.rows[0].users !== 0) {
        throw new Error(`HA09b E2E cleanup left records: ${JSON.stringify(residuals.rows[0])}`);
      }
    }
    await harness.stop();
  });

  test('HA09b-T02: selector mantiene ediciones, perfil y ruta por sección y tutor histórico read-only', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await context.addCookies([{ name: 'at', value: studentToken, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' }]);
    const enrollments = [
      { enrollment_id: enrollmentA, subject_id: subjectId, subject_name: 'Álgebra HA09b', subject_code: 'ALG', section_id: sectionA,
        group_name: 'A', period_id: 'ha09b-ui-period-a', period_name: '2026-1', offering_id: offeringA,
        enrollment_status: 'INACTIVE', offering_status: 'CLOSED', period_status: 'CLOSED', is_current: false },
      { enrollment_id: enrollmentB, subject_id: subjectId, subject_name: 'Álgebra HA09b', subject_code: 'ALG', section_id: sectionB,
        group_name: 'B', period_id: 'ha09b-ui-period-b', period_name: '2026-2', offering_id: offeringB,
        enrollment_status: 'ACTIVE', offering_status: 'ACTIVE', period_status: 'ACTIVE', is_current: true }
    ];

    await page.route('**/api/v1/student/enrollments', route => route.fulfill({ json: { success: true, enrollments } }));
    await page.route('**/api/v1/insight/student/**', async route => {
      const sectionId = new URL(route.request().url()).searchParams.get('sectionId');
      profileSections.push(sectionId);
      await route.fulfill({ json: { success: true, profile: { sectionId, competencies: [], remediationPlans: [] },
        insight: {}, pathway: [], remediationPlans: [] } });
    });
    await page.route('**/api/v1/evaluator/my-grades**', async route => {
      const sectionId = new URL(route.request().url()).searchParams.get('sectionId');
      gradeSections.push(sectionId);
      const score = sectionId === sectionA ? '4.1' : '3.2';
      await route.fulfill({ json: { success: true, grades: [{ id: `grade-${sectionId}`, assignmentId: `assignment-${sectionId}`,
        workshopTitle: `Taller ${sectionId}`, subjectName: 'Álgebra HA09b', finalScore: Number(score), finalScoreExact: score,
        baseScore: Number(score), baseScoreExact: score, gradeRevision: 1, revisionPending: false, recoveryCredits: [] }] } });
    });
    await page.route('**/api/v1/student/assignments', route => route.fulfill({ json: { success: true, assignments: [] } }));
    await page.route('**/api/v1/evaluator/sections/*/students/*/course-grade', route => route.fulfill({
      json: { success: true, status: 'PENDING_CONFIGURATION', exactScore: null, score: null }
    }));
    await page.route('**/api/v1/insight/pathway/**', async route => {
      const sectionId = new URL(route.request().url()).searchParams.get('sectionId');
      pathwaySections.push(sectionId);
      await route.fulfill({ json: { success: true, studentId, pathway: [{ assignmentId: `assignment-${sectionId}`,
        workshopId: `workshop-${sectionId}`, title: `Ruta ${sectionId}`, type: 'CORE', status: 'AVAILABLE',
        competencyId: '', masteryLevelDemonstrated: null, prerequisitesMet: true, unlockReason: 'Disponible' }] } });
    });
    await page.route('**/api/v1/tutor/subjects', route => route.fulfill({ json: { success: true, subjects: [
      { id: subjectId, name: 'Álgebra HA09b', code: 'ALG', enrollmentId: enrollmentA, sectionId: sectionA, groupName: 'A',
        periodId: 'ha09b-ui-period-a', periodName: '2026-1', offeringId: offeringA, enrollmentStatus: 'INACTIVE',
        canInteract: false, isCurrent: false, conversationId: 'ha09b-ui-conversation-a', tutorId: 'ha09b-ui-tutor-a', hasHistory: true },
      { id: subjectId, name: 'Álgebra HA09b', code: 'ALG', enrollmentId: enrollmentB, sectionId: sectionB, groupName: 'B',
        periodId: 'ha09b-ui-period-b', periodName: '2026-2', offeringId: offeringB, enrollmentStatus: 'ACTIVE',
        canInteract: true, isCurrent: true, conversationId: null, tutorId: null, hasHistory: false }
    ] } }));
    await page.route('**/api/v1/tutor/subjects/*/messages**', async route => {
      const url = new URL(route.request().url());
      historyOfferings.push(url.searchParams.get('offeringId'));
      await route.fulfill({ json: { success: true, subject: { id: subjectId, name: 'Álgebra HA09b', code: 'ALG' },
        tutor: { id: 'ha09b-ui-tutor-a', name: 'Daniela' }, conversationId: 'ha09b-ui-conversation-a',
        offeringId: offeringA, knowledgeMode: 'AI_ONLY', sources: [], messages: [{ role: 'assistant', content: 'Historial del período 2026-1', created_at: Date.now() }] } });
    });

    try {
      await page.goto(`${harness.webUrl}/#/estudiante/profile`);
      const selector = page.locator('#student-academic-context');
      await expect(selector).toBeVisible();
      await selector.selectOption(enrollmentB);
      await expect.poll(() => profileSections.includes(sectionB)).toBeTruthy();
      await expect.poll(() => gradeSections.includes(sectionB)).toBeTruthy();
      await expect(page.locator('[data-profile-grades]')).toContainText('3.2/5.0');
      await expect(page.locator('[data-profile-grades]')).not.toContainText('4.1/5.0');

      await selector.selectOption(enrollmentA);
      await expect.poll(() => profileSections.includes(sectionA)).toBeTruthy();
      await expect.poll(() => gradeSections.includes(sectionA)).toBeTruthy();
      await expect(page.locator('[data-profile-grades]')).toContainText('4.1/5.0');
      await expect(page.locator('[data-profile-grades]')).not.toContainText('3.2/5.0');

      await page.goto(`${harness.webUrl}/#/estudiante/pathway`);
      await expect.poll(() => pathwaySections.includes(sectionA)).toBeTruthy();
      await expect(page.getByRole('heading', { name: `Ruta ${sectionA}` })).toBeVisible();
      await expect(page.getByRole('heading', { name: `Ruta ${sectionB}` })).toHaveCount(0);

      await page.goto(`${harness.webUrl}/#/estudiante/tutor`);
      await expect(page.getByTestId('student-tutor-enrollments')).toContainText('2026-1');
      await expect(page.getByTestId('student-tutor-enrollments')).toContainText('2026-2');
      await page.getByRole('button', { name: 'Consultar historial' }).click();
      await expect(page.getByTestId('tutor-readonly')).toBeVisible();
      await expect(page.locator('#sub-chat-inp')).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Preguntar a Daniela' })).toBeDisabled();
      expect(historyOfferings).toContain(offeringA);
      expect(historyOfferings).not.toContain(offeringB);
      expect(profileSections).toContain(sectionA);
      expect(profileSections).toContain(sectionB);
      expect(gradeSections).toContain(sectionA);
      expect(gradeSections).toContain(sectionB);
    } finally {
      await context.close();
    }
  });

  test('HA09b-T03: perfil y ruta estabilizan el selector con cero, una o varias matrículas', async ({ browser }) => {
    const scenarios = [
      { name: 'sin matrículas', enrollments: [], selected: null },
      { name: 'una matrícula', enrollments: [{ enrollment_id: 'selector-one', subject_id: subjectId,
        subject_name: 'Álgebra HA09b', section_id: sectionA, group_name: 'A', period_id: 'selector-period-a',
        period_name: '2026-1', is_current: true }], selected: 'selector-one' },
      { name: 'varias matrículas', enrollments: ['selector-a', 'selector-b'].map((id, index) => ({
        enrollment_id: id, subject_id: subjectId, subject_name: 'Álgebra HA09b', section_id: index ? sectionB : sectionA,
        group_name: index ? 'B' : 'A', period_id: `selector-period-${index ? 'b' : 'a'}`,
        period_name: index ? '2026-2' : '2026-1', is_current: true
      })), selected: null }
    ];

    for (const routeName of ['profile', 'pathway']) {
      for (const scenario of scenarios) {
        const context = await browser.newContext();
        const page = await context.newPage();
        await context.addCookies([{ name: 'at', value: studentToken, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' }]);
        let enrollmentRequests = 0;
        const profileSectionsSeen = [], pathwaySectionsSeen = [];
        await page.route('**/api/v1/student/enrollments', route => {
          enrollmentRequests++;
          return route.fulfill({ json: { success: true, enrollments: scenario.enrollments } });
        });
        await page.route('**/api/v1/insight/student/**', async route => {
          profileSectionsSeen.push(new URL(route.request().url()).searchParams.get('sectionId'));
          await route.fulfill({ json: { success: true, profile: { competencies: [] }, insight: {}, pathway: [], remediationPlans: [] } });
        });
        await page.route('**/api/v1/insight/pathway/**', async route => {
          const sectionId = new URL(route.request().url()).searchParams.get('sectionId');
          pathwaySectionsSeen.push(sectionId);
          await route.fulfill({ json: { success: true, studentId, pathway: [{ assignmentId: `assignment-${sectionId}`,
            workshopId: `workshop-${sectionId}`, title: `Ruta ${sectionId}`, type: 'CORE', status: 'AVAILABLE',
            competencyId: '', masteryLevelDemonstrated: null, prerequisitesMet: true, unlockReason: 'Disponible' }] } });
        });
        await page.route('**/api/v1/evaluator/my-grades**', route => route.fulfill({ json: { success: true, grades: [] } }));
        await page.route('**/api/v1/student/assignments', route => route.fulfill({ json: { success: true, assignments: [] } }));
        await page.route('**/api/v1/evaluator/sections/*/students/*/course-grade', route => route.fulfill({
          json: { success: true, status: 'PENDING_CONFIGURATION', exactScore: null, score: null }
        }));

        try {
          await page.goto(`${harness.webUrl}/#/estudiante/${routeName}`);
          const selector = page.locator('#student-academic-context');
          if (!scenario.enrollments.length) {
            await expect(page.getByText('No hay matrículas disponibles para esta cuenta.')).toBeVisible();
            await expect(selector).toHaveCount(0);
          } else {
            await expect(selector).toBeVisible();
            if (scenario.selected) {
              await expect(selector).toHaveValue(scenario.selected);
              if (routeName === 'profile') await expect.poll(() => profileSectionsSeen).toContain(sectionA);
              else await expect.poll(() => pathwaySectionsSeen).toContain(sectionA);
            } else {
              await expect(selector).toHaveValue('');
              await page.waitForTimeout(150);
              expect(profileSectionsSeen).toEqual([]);
              expect(pathwaySectionsSeen).toEqual([]);
              await selector.selectOption('selector-b');
              if (routeName === 'profile') await expect.poll(() => profileSectionsSeen).toContain(sectionB);
              else await expect.poll(() => pathwaySectionsSeen).toContain(sectionB);
            }
          }

          await page.waitForTimeout(150);
          const mutations = await page.evaluate(() => new Promise(resolve => {
            const root = document.querySelector('#root'); let count = 0;
            const observer = new MutationObserver(records => { count += records.length; });
            observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
            setTimeout(() => { observer.disconnect(); resolve(count); }, 300);
          }));
          expect(enrollmentRequests, `${routeName}: una consulta de matrículas en ${scenario.name}`).toBe(1);
          expect(mutations, `${routeName}: el DOM debe quedar estable en ${scenario.name}`).toBeLessThan(12);
        } finally {
          await context.close();
        }
      }
    }
  });

  test('HA10b-T03: administrador concede acceso histórico; el docente consulta sólo ese intervalo y la revocación lo cierra', async () => {
    const suffix = crypto.randomBytes(6).toString('hex');
    const now = Date.now();
    const adminId = `ha10b_e2e_admin_${suffix}`;
    const formerId = `ha10b_e2e_former_${suffix}`;
    const currentId = `ha10b_e2e_current_${suffix}`;
    const student = `ha10b_e2e_student_${suffix}`;
    const faculty = `ha10b_e2e_fac_${suffix}`;
    const period = `ha10b_e2e_period_${suffix}`;
    const subject = `ha10b_e2e_subject_${suffix}`;
    const section = `ha10b_e2e_section_${suffix}`;
    const workshop = `ha10b_e2e_workshop_${suffix}`;
    const assignment = `ha10b_e2e_assignment_${suffix}`;
    const session = `ha10b_e2e_session_${suffix}`;
    const start = now - 60_000, end = now - 30_000, occurredAt = now - 45_000;
    const tokens = await Promise.all([
      harness.createSessionToken({ tenantId, userId: adminId, email: `${adminId}@andina.edu`, role: 'admin' }),
      harness.createSessionToken({ tenantId, userId: formerId, email: `${formerId}@andina.edu`, role: 'docente' }),
      harness.createSessionToken({ tenantId, userId: currentId, email: `${currentId}@andina.edu`, role: 'docente' }),
      harness.createSessionToken({ tenantId, userId: student, email: `${student}@andina.edu`, role: 'estudiante' })
    ]);
    const [adminToken, formerToken, _currentToken, studentTokenE2e] = tokens;
    let grantId = null;
    try {
      const { withTenant } = await import('../apps/api/dist/db/tenant-context.js');
      await withTenant(harness.pool, tenantId, async client => {
        await client.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$3,$4)', [faculty, tenantId, `H10B${suffix.slice(0, 6)}`, 'HA10b E2E']);
        await client.query('INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$3,FALSE,$4,$5)',
          [period, tenantId, period, now - 90_000, now + 90_000]);
        await client.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name) VALUES($1,$2,$3,$4,$5)',
          [subject, tenantId, faculty, `H10B${suffix.slice(0, 6)}`, 'HA10b E2E']);
        await client.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id)
          VALUES($1,$2,$3,'HA10b',$4,'[]',$5)`, [section, tenantId, subject, period, currentId]);
        await client.query(`INSERT INTO section_teacher_assignments
          (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at)
          VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5)`,
        [tenantId, `ha10b_e2e_current_assignment_${suffix}`, section, currentId, now - 10_000]);
        await client.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at)
          VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)`, [`ha10b_e2e_enrollment_${suffix}`, tenantId, student, subject, section, now]);
        await client.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
          VALUES($1,$2,$3,'HA10b E2E','PUBLISHED',1,'{}')`, [workshop, tenantId, subject]);
        await client.query(`INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,
          weight,is_graded,eval_mode,min_confidence,due_date,status)
          VALUES($1,$2,$3,$4,1,100,TRUE,'Híbrida',75,$5,'PUBLISHED')`,
        [assignment, tenantId, workshop, section, now + 60_000]);
        await client.query(`INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,
          current_phase_index,current_item_index,attempts_count,hints_count,total_attempts,total_hints,status,started_at,last_activity_at,log)
          VALUES($1,$2,$3,$4,1,0,0,0,0,0,0,'COMPLETED',$5,$5,'[]')`, [session, tenantId, student, assignment, occurredAt]);
      });

      const grantResponse = await fetch(`${harness.apiUrl}/api/v1/academic/sections/${section}/historical-access`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ teacherId: formerId, validFrom: start, validTo: end,
          reason: 'Revisar actividad del período cerrado', expectedRevision: 0 })
      });
      expect(grantResponse.status).toBe(201);
      grantId = (await grantResponse.json()).grant.id;
      const visible = await fetch(`${harness.apiUrl}/api/v1/evaluator/sections/${section}/results`, {
        headers: { Authorization: `Bearer ${formerToken}` }
      });
      expect(visible.status).toBe(200);
      const body = await visible.json();
      expect(body.students).toHaveLength(1);
      expect(body.students[0].assignments[0].sessionId).toBe(session);

      const ownEnrollmentGrades = await fetch(`${harness.apiUrl}/api/v1/evaluator/my-grades?sectionId=${section}`, {
        headers: { Authorization: `Bearer ${studentTokenE2e}` }
      });
      expect(ownEnrollmentGrades.status).toBe(200);
      expect(await ownEnrollmentGrades.json()).toMatchObject({ success: true, grades: [] });

      const revokeResponse = await fetch(`${harness.apiUrl}/api/v1/academic/sections/${section}/historical-access/${grantId}`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ reason: 'Se terminó la revisión histórica', expectedRevision: 1 })
      });
      expect(revokeResponse.status).toBe(200);
      const denied = await fetch(`${harness.apiUrl}/api/v1/evaluator/sections/${section}/results`, {
        headers: { Authorization: `Bearer ${formerToken}` }
      });
      expect(denied.status).toBe(404);
    } finally {
      const { withTenant } = await import('../apps/api/dist/db/tenant-context.js');
      await withTenant(harness.pool, tenantId, async client => {
        if (grantId) await client.query('DELETE FROM audit_events WHERE tenant_id=$1 AND entity_id=$2', [tenantId, grantId]);
        await client.query('DELETE FROM section_teacher_assignments WHERE tenant_id=$1 AND section_id=$2', [tenantId, section]);
        await client.query('DELETE FROM learning_sessions WHERE tenant_id=$1 AND id=$2', [tenantId, session]);
        await client.query('DELETE FROM workshop_assignments WHERE tenant_id=$1 AND id=$2', [tenantId, assignment]);
        await client.query('DELETE FROM enrollments WHERE tenant_id=$1 AND section_id=$2', [tenantId, section]);
        await client.query('DELETE FROM class_sections WHERE tenant_id=$1 AND id=$2', [tenantId, section]);
        await client.query('DELETE FROM workshops WHERE tenant_id=$1 AND id=$2', [tenantId, workshop]);
        await client.query('DELETE FROM subjects WHERE tenant_id=$1 AND id=$2', [tenantId, subject]);
        await client.query('DELETE FROM academic_periods WHERE tenant_id=$1 AND id=$2', [tenantId, period]);
        await client.query('DELETE FROM faculties WHERE tenant_id=$1 AND id=$2', [tenantId, faculty]);
        for (const id of [adminId, formerId, currentId, student]) {
          await client.query('DELETE FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2', [tenantId, id]);
          await client.query('DELETE FROM users WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
        }
        const residuals = await client.query(`SELECT
          (SELECT count(*)::int FROM section_teacher_assignments WHERE tenant_id=$1 AND section_id=$2) AS grants,
          (SELECT count(*)::int FROM learning_sessions WHERE tenant_id=$1 AND id=$3) AS sessions,
          (SELECT count(*)::int FROM class_sections WHERE tenant_id=$1 AND id=$2) AS sections`, [tenantId, section, session]);
        expect(residuals.rows[0]).toEqual({ grants: 0, sessions: 0, sections: 0 });
      }, { setRole: false });
    }
  });
});
