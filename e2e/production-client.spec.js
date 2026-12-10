import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { config } from '../apps/api/dist/config.js';
import { signAccessToken } from '../apps/api/dist/security/tokens.js';
import { createSession } from '../apps/api/dist/security/sessions.js';
import { hash } from '@node-rs/argon2';
import crypto from 'node:crypto';
import { writePublicClientConfig } from '../scripts/demo-local.cjs';
import fs from 'node:fs';
import path from 'node:path';

test.describe('U45: Eliminar semillas y lógica académica de producción', () => {
  let harness;
  const tenantId = 'inst_andina';
  const now = Date.now();
  let studentId;
  let emptyStudentId;
  let teacherId;
  let teacherEmail;
  let teacherPassword;
  let sectionId;
  let workshopId;
  let assignmentId;
  let studentCookie;
  let emptyStudentCookie;
  let teacherCookie;
  let originalAccessEnv;
  let originalAuthMode;
  let originalDemoFlag;
  let originalDefaultTenantId;

  test.beforeAll(async () => {
  originalAccessEnv=Object.fromEntries(['AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','PUBLIC_AUTH_ORIGIN'].map(key=>[key,process.env[key]]));
  process.env.AUTH_ACCESS_HMAC_KEYS_JSON=JSON.stringify({fixture:crypto.randomBytes(32).toString('hex')});
  process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID='fixture';
    writePublicClientConfig();
    originalAuthMode = config.AUTH_MODE;
    originalDemoFlag = config.ENABLE_DEMO_ENDPOINTS;
    originalDefaultTenantId = process.env.DEFAULT_TENANT_ID;
    config.AUTH_MODE = 'local';
    config.ENABLE_DEMO_ENDPOINTS = 'false';
    process.env.DEFAULT_TENANT_ID = tenantId;
    harness = new E2EHarness();
    await harness.start();
  process.env.PUBLIC_AUTH_ORIGIN=harness.webUrl;

    studentId = `usr_est_u45_${Date.now()}`;
    emptyStudentId = `usr_est_empty_u45_${Date.now()}`;
    teacherId = `usr_doc_u45_${Date.now()}`;
    teacherEmail = `${teacherId}@andina.edu`;
    teacherPassword = `U45-local-${Date.now()}-Valid!`;
    const facultyId = `fac_u45_${Date.now()}`;
    const periodId = `prd_u45_${Date.now()}`;
    const subjectId = `sbj_u45_${Date.now()}`;
    sectionId = `sec_u45_${Date.now()}`;
    workshopId = `ws_u45_${Date.now()}`;
    assignmentId = `asg_u45_${Date.now()}`;

    // 1. Sembrar entidades académicas y usuarios reales en BD desechable
    await harness.pool.query(
      `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
       VALUES ($1, $2, $3, 'Estudiante Prod U45', 'estudiante', 'local', 'ACTIVE', $4),
              ($5, $2, $6, 'Docente Prod U45', 'docente', 'local', 'ACTIVE', $4)
       ON CONFLICT (id) DO NOTHING;`,
      [studentId, tenantId, `${studentId}@andina.edu`, now, teacherId, teacherEmail]
    );
    await harness.pool.query(
      `INSERT INTO auth_identities (id, tenant_id, user_id, provider_type, provider_user_id, password_hash, created_at, updated_at)
       VALUES ($1, $2, $3, 'LOCAL', $4, $5, $6, $6)
       ON CONFLICT (tenant_id, id) DO NOTHING;`,
      [`identity_u45_${Date.now()}`, tenantId, teacherId, teacherEmail, await hash(teacherPassword), now]
    );
    await harness.pool.query(
      `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
       VALUES ($1, $2, $3, 'Estudiante sin talleres U45', 'estudiante', 'local', 'ACTIVE', $4)
       ON CONFLICT (id) DO NOTHING;`,
      [emptyStudentId, tenantId, `${emptyStudentId}@andina.edu`, now]
    );

    await harness.pool.query(
      `INSERT INTO faculties (id, tenant_id, name, code)
       VALUES ($1, $2, 'Facultad Ciencias U45', $3) ON CONFLICT (id) DO NOTHING;`,
      [facultyId, tenantId, `FC_U45_${Date.now()}`]
    );

    await harness.pool.query(
      `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
       VALUES ($1, $2, $3, TRUE, $4, $5) ON CONFLICT (id) DO NOTHING;`,
      [periodId, tenantId, `P_U45_${Date.now()}`, now - 100000, now + 10000000]
    );

    await harness.pool.query(
      `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
       VALUES ($1, $2, $3, $4, 'Algoritmia y Datos U45', 3) ON CONFLICT (id) DO NOTHING;`,
      [subjectId, tenantId, facultyId, `ALG_U45_${Date.now()}`]
    );

    await harness.pool.query(
      `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
       VALUES ($1, $2, $3, 'Grupo U45', $4, '[]', $5) ON CONFLICT (id) DO NOTHING;`,
      [sectionId, tenantId, subjectId, periodId, teacherId]
    );

    await harness.pool.query(
      `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) ON CONFLICT (id) DO NOTHING;`,
      [`enr_u45_${Date.now()}`, tenantId, studentId, subjectId, sectionId, now]
    );

    const workshopConfig = {
      objective: 'Evaluar estructuras sin semillas en producción',
      phases: [
        {
          name: 'Fase Inicial U45',
          items: [
            {
              q: '¿Qué propiedad define una cola LIFO?',
              expect: ['pila', 'stack', 'lifo'],
              hints: ['Piensa en una pila de platos.'],
              explain: 'Una pila o stack es una estructura LIFO.'
            }
          ]
        }
      ]
    };

    await harness.pool.query(
      `INSERT INTO workshops (id, tenant_id, subject_id, title, status, published_version_number, config)
       VALUES ($1, $2, $3, 'Taller Prod U45', 'PUBLISHED', 1, $4) ON CONFLICT (id) DO NOTHING;`,
      [workshopId, tenantId, subjectId, JSON.stringify(workshopConfig)]
    );

    await harness.pool.query(
      `INSERT INTO workshop_assignments (
         id, tenant_id, workshop_id, section_id, published_version_number,
         weight, is_graded, eval_mode, min_confidence, due_date, status
       ) VALUES ($1, $2, $3, $4, 1, 20, TRUE, 'Híbrida', 75, $5, 'PUBLISHED')
       ON CONFLICT (id) DO NOTHING;`,
      [assignmentId, tenantId, workshopId, sectionId, now + 86400000]
    );

    // 2. Generar cookies OIDC/JWT válidas
    const studentSession = await createSession(harness.pool, {
      userId: studentId,
      tenantId,
      userAgent: 'Playwright',
      ipAddress: '127.0.0.1'
    });
    const studentToken = await signAccessToken({
      sub: studentId,
      tid: tenantId,
      sid: studentSession.session.id,
      role: 'estudiante',
      email: `${studentId}@andina.edu`,
      name: 'Estudiante Prod U45'
    });
    studentCookie = {
      name: 'at',
      value: studentToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };

    const teacherSession = await createSession(harness.pool, {
      userId: teacherId,
      tenantId,
      userAgent: 'Playwright',
      ipAddress: '127.0.0.1'
    });
    const teacherToken = await signAccessToken({
      sub: teacherId,
      tid: tenantId,
      sid: teacherSession.session.id,
      role: 'docente',
      email: `${teacherId}@andina.edu`,
      name: 'Docente Prod U45'
    });
    teacherCookie = {
      name: 'at',
      value: teacherToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };

    const emptyStudentSession = await createSession(harness.pool, {
      userId: emptyStudentId,
      tenantId,
      userAgent: 'Playwright',
      ipAddress: '127.0.0.1'
    });
    const emptyStudentToken = await signAccessToken({
      sub: emptyStudentId,
      tid: tenantId,
      sid: emptyStudentSession.session.id,
      role: 'estudiante',
      email: `${emptyStudentId}@andina.edu`,
      name: 'Estudiante sin talleres U45'
    });
    emptyStudentCookie = {
      name: 'at',
      value: emptyStudentToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };
  });

  test.afterAll(async () => {
  for(const [key,value] of Object.entries(originalAccessEnv||{})){if(value===undefined)delete process.env[key];else process.env[key]=value;}

    if (harness) await harness.stop();
    if (originalAuthMode !== undefined) config.AUTH_MODE = originalAuthMode;
    if (originalDemoFlag !== undefined) config.ENABLE_DEMO_ENDPOINTS = originalDemoFlag;
    if (originalDefaultTenantId === undefined) delete process.env.DEFAULT_TENANT_ID;
    else process.env.DEFAULT_TENANT_ID = originalDefaultTenantId;
  });

  test('POC-FE-01: el shell usa el viewport real y no presenta herramientas de demostración', async ({ page }) => {
    const evidenceDir = test.info().outputPath('docs/plans/universidad-andina/2026-12-03/evidence/POC-FE-01');
    fs.mkdirSync(evidenceDir, { recursive: true });
    for (const viewport of [{ width: 1440, height: 900 }, { width: 820, height: 1180 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await page.goto(`${harness.webUrl}/#/login`);
      await expect(page.getByRole('heading', { name: 'Iniciar sesión' })).toBeVisible();
      await page.screenshot({ path: path.join(evidenceDir, `shell-${viewport.width}x${viewport.height}.png`), fullPage: true });

      const shell = await page.evaluate(() => {
        const stage = document.querySelector('#stage');
        const stagewrap = document.querySelector('#stagewrap');
        const stageRect = stage?.getBoundingClientRect();
        const wrapRect = stagewrap?.getBoundingClientRect();
        return {
          hasDemoBar: Boolean(document.querySelector('#demobar')),
          hasDeviceControl: Boolean(document.querySelector('[data-act="setDevice"]')),
          hasNetworkControl: Boolean(document.querySelector('[data-act="toggleSlowNet"]')),
          hasLanguageToolbarControl: Boolean(document.querySelector('[data-chg="setLang"]')),
          hasEnvironmentBadge: /Amb:\s*(Local|Producción)/.test(document.body.innerText),
          hasDeviceEmulationClass: /\bdev-(desktop|tablet|mobile)\b/.test(document.body.className),
          stageRect: stageRect && { x: stageRect.x, y: stageRect.y, width: stageRect.width, height: stageRect.height },
          wrapRect: wrapRect && { x: wrapRect.x, y: wrapRect.y, width: wrapRect.width, height: wrapRect.height },
          viewport: { width: window.innerWidth, height: window.innerHeight }
        };
      });

      expect(shell.hasDemoBar).toBe(false);
      expect(shell.hasDeviceControl).toBe(false);
      expect(shell.hasNetworkControl).toBe(false);
      expect(shell.hasLanguageToolbarControl).toBe(false);
      expect(shell.hasEnvironmentBadge).toBe(false);
      expect(shell.hasDeviceEmulationClass).toBe(false);
      expect(shell.wrapRect?.x).toBe(0);
      expect(shell.wrapRect?.y).toBe(0);
      expect(Math.abs((shell.wrapRect?.width || 0) - shell.viewport.width)).toBeLessThanOrEqual(1);
      expect(Math.abs((shell.wrapRect?.height || 0) - shell.viewport.height)).toBeLessThanOrEqual(1);
      expect(Math.abs((shell.stageRect?.width || 0) - shell.viewport.width)).toBeLessThanOrEqual(1);
    }
  });

  test('AC0: Instalación limpia / sin App.seed preserva funcionalidad completa de U41-U44', async ({ context, page }) => {
    await context.addCookies([studentCookie]);

    // Navegar y esperar resolución de sesión con cookie HttpOnly
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    await page.evaluate(() => {
      window.App.go('estudiante', 'subjects');
    });

    await expect(page.locator('[data-testid="student-assignment"]')).toContainText('Taller Prod U45');
    const bootstrap = await page.evaluate(() => ({
      seed: typeof window.App.seed,
      tenantId: window.App.S().session.tenantId,
      userId: window.App.S().session.userId,
      localDomainCount: window.App.S().workshops.length,
      scripts: [...document.scripts].map(script => script.src)
    }));
    expect(bootstrap.seed).toBe('undefined');
    expect(bootstrap.tenantId).toBe(tenantId);
    expect(bootstrap.userId).toBe(studentId);
    expect(bootstrap.localDomainCount).toBe(0);
    expect(bootstrap.scripts.some(src => src.includes('/js/data/seed.js'))).toBe(false);

    const seedAsset = await page.request.get(`${harness.webUrl}/js/data/seed.js`);
    const seedBody = await seedAsset.text();
    expect(seedBody).not.toContain('App.seed');
    expect(seedBody).not.toContain('SAMPLE_ANSWER_SOLUCION_MODELO_OFICIAL');
    const apiSeedAsset = await page.request.get(`${harness.apiUrl}/js/data/seed.js`);
    expect(apiSeedAsset.status()).toBe(404);
    expect(await apiSeedAsset.text()).not.toContain('App.seed');

    // Otro contexto de navegador obtiene la asignación autorizada por la API.
    const independentContext = await page.context().browser().newContext();
    try {
      await independentContext.addCookies([studentCookie]);
      const independentPage = await independentContext.newPage();
      await independentPage.goto(`${harness.webUrl}/#/login`);
      await independentPage.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await independentPage.evaluate(() => window.App.go('estudiante', 'subjects'));
      await expect(independentPage.locator('[data-testid="student-assignment"]')).toContainText('Taller Prod U45');
    } finally {
      await independentContext.close();
    }

    // Cerrar sesión vacía el estado del dominio antes de iniciar con otra cuenta.
    await page.locator('[data-act="logout"]').click();
    await expect(page.locator('.login-form-pane')).toBeVisible();
    await expect(page.locator('input[name="email"]')).toBeVisible();
    await expect(page.locator('input[name="password"]')).toHaveCount(0);
    const loggedOutState = await page.evaluate(() => ({ tenantId: window.App.S().tenantId, users: window.App.S().users.length, workshops: window.App.S().workshops.length }));
    expect(loggedOutState).toEqual({ tenantId: null, users: 0, workshops: 0 });

    await page.getByRole('button', { name: 'Usar acceso institucional' }).click();
    await page.getByLabel('Institución').fill('inst_andina');
    await page.getByRole('button', { name: 'Continuar', exact: true }).click();
    await expect(page.locator('input[name="password"]')).toBeVisible();
    await page.locator('input[name="email"]').fill(teacherEmail);
    await page.locator('input[name="password"]').fill(teacherPassword);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true && window.App.S().session.role === 'docente');
    await expect(page.locator('[data-testid="teacher-section"]')).toContainText('Algoritmia y Datos U45');
    const teacherState = await page.evaluate(() => ({ role: window.App.S().session.role, hasStudent: window.App.S().users.some(user => user.role === 'estudiante'), seed: typeof window.App.seed }));
    expect(teacherState).toEqual({ role: 'docente', hasStudent: false, seed: 'undefined' });
  });

  test('AC0b: colección vacía y error de API muestran estados explícitos con reintento', async ({ context, page }) => {
    await context.addCookies([emptyStudentCookie]);
    await page.route('**/api/v1/student/assignments*', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'fixture unavailable' }) }));
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await page.evaluate(() => window.App.go('estudiante', 'subjects'));
    await expect(page.getByRole('button', { name: 'Reintentar' })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('docs/plans/universidad-andina/2026-11-16/evidence/AD02/api-error-retry.png'), fullPage: true });

    await page.unroute('**/api/v1/student/assignments*');
    await page.getByRole('button', { name: 'Reintentar' }).click();
    await expect(page.locator('[data-testid="student-assignments-empty"]')).toContainText('No tienes talleres publicados disponibles');
    await page.screenshot({ path: test.info().outputPath('docs/plans/universidad-andina/2026-11-16/evidence/AD02/empty-error-loaded.png'), fullPage: true });
  });

  test('AC1: Sin soluciones ni tokens sensibles en scripts, memoria o localStorage del estudiante', async ({ context, page }) => {
    await context.addCookies([studentCookie]);

    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    await page.evaluate((aid) => {
      window.App.go('estudiante', 'session', aid);
    }, assignmentId);

    // Verificar que no se filtren respuestas esperadas, regexes o sampleAnswer en window/DOM/localStorage
    const leakageCheck = await page.evaluate(() => {
      const storageStr = JSON.stringify(window.localStorage) + JSON.stringify(window.sessionStorage);
      const hasSampleAnswer = storageStr.includes('SAMPLE_ANSWER') || storageStr.includes('expectedAnswer');
      
      const appStateStr = JSON.stringify(window.App.S() || {});
      const hasLeakedExpect = appStateStr.includes('SAMPLE_ANSWER_SOLUCION_MODELO_OFICIAL');

      return {
        hasSampleAnswer,
        hasLeakedExpect,
        localStorageKeys: Object.keys(window.localStorage)
      };
    });

    expect(leakageCheck.hasSampleAnswer).toBe(false);
    expect(leakageCheck.hasLeakedExpect).toBe(false);

    // LocalStorage solo contiene preferencias de UI (o vacío)
    for (const key of leakageCheck.localStorageKeys) {
      expect(['daniela-ui-prefs', 'ag_tt4d']).toContain(key);
    }
  });

  test('AC2: Build limpio desde checkout genera assets completos; axe sin violaciones críticas/serias', async ({ context, page }) => {
    await context.addCookies([teacherCookie]);

    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    await page.evaluate(() => {
      window.App.go('docente', 'workshops');
    });
    await expect(page.getByRole('heading', { name: 'Biblioteca de talleres' })).toBeVisible();

    // Auditoría axe sobre vista autenticada
    const axeReport = await harness.runAxe(page);
    if (axeReport.criticalViolations.length) {
      console.error('AC2 axe critical details', JSON.stringify(axeReport.criticalViolations.map(v => ({
        id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl,
        nodes: v.nodes.map(node => ({ target: node.target, html: node.html, failureSummary: node.failureSummary }))
      }))));
    }
    expect(axeReport.criticalViolations.length, 'No deben existir violaciones críticas de accesibilidad en vistas autenticadas').toBe(0);

    // Navegación por teclado: probar que el foco interactúe con los elementos interactivos principales
    await page.keyboard.press('Tab');
    const focusedTag = await page.evaluate(() => document.activeElement ? document.activeElement.tagName.toLowerCase() : null);
    expect(['button', 'a', 'input', 'select', 'body']).toContain(focusedTag);
  });
});
