import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { E2EHarness } from './fixtures/harness.js';
import { aiService } from '../apps/api/dist/services/ai.service.js';
import { listPrivateMathTraceSummaries } from '../apps/api/dist/observability/math-trace-sink.js';

test.describe('U43: Alumno: sesión y progreso compartidos', () => {
  let harness;
  const tenantId = 'inst_andina';
  const now = Date.now();
  let studentId;
  let teacherId;
  let sectionId;
  let workshopId;
  let assignmentId;
  let studentCookie;
  let teacherCookie;
  let unassignedTeacherToken;
  let foreignTeacherToken;
  let traceAssignmentId;
  let ambiguityAssignmentId;
  let derivativeAssignmentId;
  let traceDirectory;
  let previousMathTraceDir;

  test.beforeAll(async () => {
    previousMathTraceDir=process.env.MATH_TRACE_DIR;
    traceDirectory=await mkdtemp(path.join(os.tmpdir(),'daniela-u43-math-traces-'));
    process.env.MATH_TRACE_DIR=traceDirectory;
    process.env.AI_MODE='simulated';
    harness = new E2EHarness();
    await harness.start();
    await seedTenantAiConfig(harness.pool, tenantId, {
      activeProvider: 'openai',
      openaiApiKey: 'e2e-local-key',
      monthlyTokenLimit: 50000000,
      monthlyBudgetUsd: 5000
    });

    studentId = `usr_est_u43_${Date.now()}`;
    teacherId = `usr_doc_u43_${Date.now()}`;
    const facultyId = `fac_u43_${Date.now()}`;
    const periodId = `prd_u43_${Date.now()}`;
    const subjectId = `sbj_u43_${Date.now()}`;
    sectionId = `sec_u43_${Date.now()}`;
    workshopId = `ws_u43_${Date.now()}`;
    assignmentId = `asg_u43_${Date.now()}`;

    // 1. Sembrar entidades académicas y usuarios
    await harness.pool.query(
      `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
       VALUES ($1, $2, $3, 'Estudiante U43', 'estudiante', 'local', 'ACTIVE', $4),
              ($5, $2, $6, 'Docente U43', 'docente', 'local', 'ACTIVE', $4)
       ON CONFLICT (id) DO NOTHING;`,
      [studentId, tenantId, `${studentId}@andina.edu`, now, teacherId, `${teacherId}@andina.edu`]
    );

    await harness.pool.query(
      `INSERT INTO faculties (id, tenant_id, name, code)
       VALUES ($1, $2, 'Facultad Ciencias U43', $3) ON CONFLICT (id) DO NOTHING;`,
      [facultyId, tenantId, `FC_U43_${Date.now()}`]
    );

    await harness.pool.query(
      `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
       VALUES ($1, $2, $3, TRUE, $4, $5) ON CONFLICT (id) DO NOTHING;`,
      [periodId, tenantId, `P_U43_${Date.now()}`, now - 100000, now + 10000000]
    );

    await harness.pool.query(
      `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
       VALUES ($1, $2, $3, $4, 'Matemáticas U43', 3) ON CONFLICT (id) DO NOTHING;`,
      [subjectId, tenantId, facultyId, `MAT_U43_${Date.now()}`]
    );

    await harness.pool.query(
      `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
       VALUES ($1, $2, $3, 'G1', $4, '[]', $5) ON CONFLICT (id) DO NOTHING;`,
      [sectionId, tenantId, subjectId, periodId, teacherId]
    );
    await harness.pool.query(`INSERT INTO section_teacher_assignments(tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at)
      VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5)`,[tenantId,`grant_u43_${now}`,sectionId,teacherId,now-60000]);

    await harness.pool.query(
      `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) ON CONFLICT (id) DO NOTHING;`,
      [`enr_${studentId}`, tenantId, studentId, subjectId, sectionId, now]
    );

    // Taller inmutable con fases y pistas
    const workshopConfig = {
      title: 'Taller Álgebra Adaptativa U43',
      objective: 'Resolver ecuaciones lineales con justificación',
      competencyIds: ['c1'],
      evalMode: 'Híbrida',
      rubricCriteria: [
        { id: 'crit1', name: 'Planteamiento', weight: 50, description: 'Plantea adecuadamente' },
        { id: 'crit2', name: 'Resolución', weight: 50, description: 'Resuelve con exactitud' }
      ],
      phases: [
        {
          name: 'Fase 1: Planteamiento',
          items: [
            {
              question: 'Si tenemos 2x = 8, ¿cuánto vale x?',
              scenario: 'Orientación: identifica primero la incógnita y la relación con los datos.\n\nCaso actual de prueba: la estudiante necesita despejar x en una ecuación sencilla.',
              expectedSolution: 'SOLUTION_DO_NOT_RENDER',
              mathVerification: { kind: 'NUMERIC', expectedExpression: '4' },
              mathVerificationPolicy: { version: 1, verificationMode: 'DETERMINISTIC', normalizationMode: 'RULES_ONLY' },
              expectedAnswerRegexes: ['4', 'cuatro'],
              hints: [
                'Divide ambos miembros de la ecuación entre 2.',
                'Realiza 8 dividido entre 2.'
              ],
              explanation: 'x = 8 / 2 = 4'
            }
          ]
        },
        {
          name: 'Fase 2: Verificación',
          items: [
            {
              question: '¿Por qué 4 es la solución correcta?',
              scenario: 'Contexto futuro oculto: ahora debe verificar la ecuación sustituyendo el valor encontrado.',
              expectedAnswerRegexes: ['reemplazar', '2 por 4 es 8', 'comprobar'],
              hints: ['Sustituye x por 4 en la ecuación original.'],
              explanation: '2(4) = 8'
            }
          ]
        }
      ]
    };

    await harness.pool.query(
      `INSERT INTO workshops (id, tenant_id, subject_id, title, status, published_version_number, config)
       VALUES ($1, $2, $3, 'Taller Álgebra U43', 'PUBLISHED', 1, $4) ON CONFLICT (id) DO NOTHING;`,
      [workshopId, tenantId, subjectId, JSON.stringify(workshopConfig)]
    );

    await harness.pool.query(
      `INSERT INTO workshop_versions (
         id, workshop_id, version_number, created_at, created_by_id, change_note,
         config, tutor_prompt_spec, evaluator_prompt_spec, tenant_id, content_hash
       ) VALUES ($1, $2, 1, $3, $4, 'v1', $5, 'tutor', 'evaluator', $6, 'hash_u43')
       ON CONFLICT (workshop_id, version_number) DO NOTHING;`,
      [`wv_${workshopId}_1`, workshopId, now, teacherId, JSON.stringify(workshopConfig), tenantId]
    );

    await harness.pool.query(
      `INSERT INTO workshop_assignments (
         id, tenant_id, workshop_id, section_id, published_version_number,
         weight, is_graded, eval_mode, min_confidence, due_date, status
       ) VALUES ($1, $2, $3, $4, 1, 20, TRUE, 'Híbrida', 75, $5, 'PUBLISHED')
       ON CONFLICT (id) DO NOTHING;`,
      [assignmentId, tenantId, workshopId, sectionId, now + 1000000]
    );

    // Crear sesión autenticada con cookie HttpOnly para el estudiante
    const sessionToken=await harness.createSessionToken({tenantId,userId:studentId,email:`${studentId}@andina.edu`,role:'estudiante'});

    studentCookie = {
      name: 'at',
      value: sessionToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };

    const traceWorkshopId=`ws_trace_u43_${Date.now()}`;
    traceAssignmentId=`asg_trace_u43_${Date.now()}`;
    const traceConfig={title:'Trazas matemáticas U43',objective:'Registrar una referencia fuera del subconjunto admitido.',competencyIds:['c1'],evalMode:'Híbrida',
      rubricCriteria:[{id:'crit1',name:'Resolución',weight:100,description:'El sistema registra la referencia no admitida para revisión.'}],phases:[{name:'Derivadas trigonométricas',items:[{
        question:'Deriva f(x)=sin(x).',scenario:'Fixture sintético fuera del subconjunto polinómico para comprobar trazas de referencia no admitida.',expectedSolution:'cos(x)',
        mathVerification:{kind:'DERIVATIVE',sourceExpression:'sin(x)',expectedExpression:'cos(x)'},
        mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'},
        expectedAnswerRegexes:['cos\\(x\\)'],hints:['Aplica la regla de la cadena.'],explanation:'La derivada formal es cos(x), fuera del soporte determinístico actual.'
      }]}]};
    await harness.pool.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
      VALUES($1,$2,$3,$4,'PUBLISHED',1,$5)`,[traceWorkshopId,tenantId,subjectId,traceConfig.title,JSON.stringify(traceConfig)]);
    await harness.pool.query(`INSERT INTO workshop_versions(id,workshop_id,version_number,created_at,created_by_id,change_note,config,
      tutor_prompt_spec,evaluator_prompt_spec,tenant_id,content_hash) VALUES($1,$2,1,$3,$4,'trace fixture',$5,'tutor','evaluator',$6,'trace_fixture_hash')`,
      [`wv_${traceWorkshopId}_1`,traceWorkshopId,Date.now(),teacherId,JSON.stringify(traceConfig),tenantId]);
    await harness.pool.query(`INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,
      eval_mode,min_confidence,due_date,status) VALUES($1,$2,$3,$4,1,10,TRUE,'Híbrida',75,$5,'PUBLISHED')`,
      [traceAssignmentId,tenantId,traceWorkshopId,sectionId,Date.now()+1000000]);

    const ambiguityWorkshopId=`ws_cb01a_u43_${Date.now()}`;
    ambiguityAssignmentId=`asg_cb01a_u43_${Date.now()}`;
    const ambiguityConfig={title:'Aclaración de notación CB01A',objective:'Expresar un valor decimal como escalar.',competencyIds:['c1'],evalMode:'Híbrida',
      rubricCriteria:[{id:'crit_cb01a',name:'Valor escalar',weight:100,description:'Interpreta y escribe el valor como escalar.'}],
      phases:[{name:'Notación decimal',items:[{id:'cb01a_scalar_decimal',question:'Escribe el decimal dos coma doce.',expectedSolution:'2.12',
        mathVerification:{kind:'EXPRESSION',expectedExpression:'2.12'},
        mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'},
        hints:['Indica un único valor decimal.'],explanation:'La respuesta debe ser un escalar.'}]}]};
    await harness.pool.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
      VALUES($1,$2,$3,$4,'PUBLISHED',1,$5)`,[ambiguityWorkshopId,tenantId,subjectId,ambiguityConfig.title,JSON.stringify(ambiguityConfig)]);
    await harness.pool.query(`INSERT INTO workshop_versions(id,workshop_id,version_number,created_at,created_by_id,change_note,config,
      tutor_prompt_spec,evaluator_prompt_spec,tenant_id,content_hash) VALUES($1,$2,1,$3,$4,'CB01A DOM fixture',$5,'tutor','evaluator',$6,'cb01a_dom_fixture')`,
      [`wv_${ambiguityWorkshopId}_1`,ambiguityWorkshopId,Date.now(),teacherId,JSON.stringify(ambiguityConfig),tenantId]);
    await harness.pool.query(`INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,
      eval_mode,min_confidence,due_date,status) VALUES($1,$2,$3,$4,1,10,TRUE,'Híbrida',75,$5,'PUBLISHED')`,
      [ambiguityAssignmentId,tenantId,ambiguityWorkshopId,sectionId,Date.now()+1000000]);

    const derivativeWorkshopId=`ws_cb01b_u43_${Date.now()}`;
    derivativeAssignmentId=`asg_cb01b_u43_${Date.now()}`;
    const derivativeConfig={title:'Derivada recíproca CB01B',objective:'Verificar la derivada de una función racional con su dominio.',competencyIds:['c1'],evalMode:'Híbrida',
      rubricCriteria:[{id:'crit_cb01b',name:'Derivación',weight:100,description:'Deriva el recíproco conservando el dominio.'}],
      phases:[{name:'Funciones racionales',items:[{id:'cb01b_reciprocal',question:'Deriva f(x)=1/x.',expectedSolution:'-1/x^2',
        mathVerification:{kind:'DERIVATIVE',sourceExpression:'1/x',expectedExpression:'-1/x^2'},
        mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'},
        expectedAnswerRegexes:['-1/x\\^2'],hints:['Escribe el recíproco como una potencia de x.'],explanation:'La derivada es -1/x^2.'}]}]};
    await harness.pool.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
      VALUES($1,$2,$3,$4,'PUBLISHED',1,$5)`,[derivativeWorkshopId,tenantId,subjectId,derivativeConfig.title,JSON.stringify(derivativeConfig)]);
    await harness.pool.query(`INSERT INTO workshop_versions(id,workshop_id,version_number,created_at,created_by_id,change_note,config,
      tutor_prompt_spec,evaluator_prompt_spec,tenant_id,content_hash) VALUES($1,$2,1,$3,$4,'CB01B DOM fixture',$5,'tutor','evaluator',$6,'cb01b_dom_fixture')`,
      [`wv_${derivativeWorkshopId}_1`,derivativeWorkshopId,Date.now(),teacherId,JSON.stringify(derivativeConfig),tenantId]);
    await harness.pool.query(`INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,
      eval_mode,min_confidence,due_date,status) VALUES($1,$2,$3,$4,1,10,TRUE,'Híbrida',75,$5,'PUBLISHED')`,
      [derivativeAssignmentId,tenantId,derivativeWorkshopId,sectionId,Date.now()+1000000]);

    const teacherToken=await harness.createSessionToken({tenantId,userId:teacherId,email:`${teacherId}@andina.edu`,role:'docente'});
    teacherCookie={name:'at',value:teacherToken,url:harness.webUrl,httpOnly:true,sameSite:'Lax'};
    const unassignedTeacherId='usr_doc_u43_unassigned_'+Date.now();
    await harness.pool.query(
      'INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)\n'+
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING',
      [unassignedTeacherId,tenantId,unassignedTeacherId+'@andina.edu','Docente no asignado U43','docente','local','ACTIVE',Date.now()]
    );
    unassignedTeacherToken=await harness.createSessionToken({tenantId,userId:unassignedTeacherId,email:unassignedTeacherId+'@andina.edu',role:'docente'});

    const foreignTenantId='inst_u43_trace_foreign';
    await harness.ensureTenant(foreignTenantId);
    const foreignTeacherId='usr_doc_u43_foreign_'+Date.now();
    await harness.pool.query(
      'INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)\n'+
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING',
      [foreignTeacherId,foreignTenantId,foreignTeacherId+'@foreign.test','Docente de otro tenant U43','docente','local','ACTIVE',Date.now()]
    );
    foreignTeacherToken=await harness.createSessionToken({tenantId:foreignTenantId,userId:foreignTeacherId,email:foreignTeacherId+'@foreign.test',role:'docente'});
  });

  test.afterAll(async () => {
    await harness.stop();
    if(previousMathTraceDir===undefined) delete process.env.MATH_TRACE_DIR;
    else process.env.MATH_TRACE_DIR=previousMathTraceDir;
    if(traceDirectory) await rm(traceDirectory,{recursive:true,force:true});
  });

  test('PRE-PENDING: cuota confirmada libera recuperación y conserva respuesta sin consumo', async ({context,page})=>{
    const before=await aiService.getConfig(tenantId);
    const quota=Object.fromEntries(['OTHER','AUTHORING','TUTOR_OPEN','TEACHER_TESTING','WORKSHOP_EVALUATION'].map(purpose=>
      [purpose,{monthlyTokenLimit:1000000,monthlyBudgetUsd:5,dailyTokensPerUser:1}]));
    try{
      await seedTenantAiConfig(harness.pool, tenantId,{purposeQuotaLimits:quota});
      await context.addCookies([studentCookie]);
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/estudiante/workshop/${assignmentId}`);
      const text=page.getByRole('textbox',{name:'Tu respuesta'});
      await text.fill('RESPUESTA_PRE_CONSERVADA');
      const callsBefore=harness.aiRequestCount;
      const requests=[];
      // A controlled uncertain transport failure first leaves the original key.
      await page.route('**/api/v1/tutor/sessions/*/hint',async route=>{
        requests.push(route.request().headers()['x-idempotency-key']);
        if(requests.length===1)return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({code:'AI_UNAVAILABLE',error:'Fallo controlado de transporte'})});
        return route.continue();
      });
      await page.getByRole('button',{name:/Solicitar ayuda/}).click();
      await expect(page.getByRole('button',{name:'Recuperar resultado',exact:true})).toBeVisible();
      await page.reload();
      await expect(text).toHaveValue('RESPUESTA_PRE_CONSERVADA');
      const response=page.waitForResponse(r=>r.request().method()==='POST'&&/\/hint$/.test(new URL(r.url()).pathname));
      await page.getByRole('button',{name:'Recuperar resultado',exact:true}).click();
      const rejected=await response;
      expect(rejected.status()).toBe(429);
      expect((await rejected.json()).code).toBe('QUOTA_EXCEEDED');
      await expect(page.getByTestId('session-turn-error')).toContainText('límite diario');
      await expect(page.getByRole('button',{name:'Recuperar resultado',exact:true})).toHaveCount(0);
      await expect(text).toHaveValue('RESPUESTA_PRE_CONSERVADA');
      expect(requests).toHaveLength(2);
      expect(requests[1]).toBe(requests[0]);
      expect(await page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('workshop_operation_')))).toEqual([]);
      expect(harness.aiRequestCount).toBe(callsBefore);
      const session=(await harness.pool.query('SELECT total_attempts,total_hints FROM learning_sessions WHERE tenant_id=$1 AND assignment_id=$2 AND student_id=$3 ORDER BY started_at DESC LIMIT 1',[tenantId,assignmentId,studentId])).rows[0];
      expect(Number(session.total_attempts)).toBe(0);expect(Number(session.total_hints)).toBe(0);
      await page.reload();
      await expect(text).toHaveValue('RESPUESTA_PRE_CONSERVADA');
      await expect(page.getByRole('button',{name:'Recuperar resultado',exact:true})).toHaveCount(0);
    }finally{await seedTenantAiConfig(harness.pool, tenantId,{purposeQuotaLimits:before.purposeQuotaLimits});}
  });

  test('CASE-CANVAS: presenta el caso activo, oculta contextos futuros y conserva borrador sin intentos ni llamadas de evaluación', async ({ context, page }) => {
    await context.addCookies([studentCookie]);
    const tutorRequests=[];
    page.on('request',request=>{if(/\/api\/v1\/tutor\/sessions\/[^/]+\/(turn|hint)/.test(request.url()))tutorRequests.push(request.url())});
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await page.goto(`${harness.webUrl}/#/estudiante/workshop/${assignmentId}`);

    const publicAssignment=await page.evaluate(id=>window.App.api.get(`/api/v1/student/assignments/${id}`),assignmentId);
    expect(publicAssignment.success).toBe(true);
    const publicAssignmentJson=JSON.stringify(publicAssignment.workshop);
    expect(publicAssignmentJson).toContain('Orientación: identifica primero la incógnita');
    for(const privateField of ['expectedSolution','expectedAnswerRegexes','activityPlan','mathVerificationPolicy','evaluator_prompt_spec'])
      expect(publicAssignmentJson,`el contexto estudiantil no expone ${privateField}`).not.toContain(privateField);

    const activeOrientation=page.locator('[data-current-question="1"] .workshop-text-case[open]');
    await expect(activeOrientation).toContainText('Orientación: identifica primero la incógnita');
    await expect(activeOrientation).toContainText('Caso actual de prueba');
    const orientationPrecedesQuestion=await page.locator('[data-current-question="1"]').evaluate(root=>{
      const context=root.querySelector('.workshop-text-case'),question=root.querySelector('.workshop-message-body');
      return Boolean(context&&question&&(context.compareDocumentPosition(question)&Node.DOCUMENT_POSITION_FOLLOWING));
    });
    expect(orientationPrecedesQuestion,'el contexto con orientación debe aparecer antes de la consigna activa').toBe(true);
    await activeOrientation.locator('summary').click();
    await expect(page.locator('[data-current-question="1"] .workshop-text-case[open]')).toHaveCount(0);
    await page.locator('[data-current-question="1"] .workshop-text-case summary').click();
    await expect(page.locator('[data-current-question="1"] .workshop-text-case[open]')).toHaveCount(1);
    await expect(page.getByText('Contexto futuro oculto')).toHaveCount(0);
    await expect(page.getByText('SOLUTION_DO_NOT_RENDER')).toHaveCount(0);
    await page.getByRole('button',{name:/Consultar en el lienzo/i}).click();
    await expect(page.getByRole('tab',{name:/Casos/})).toBeVisible();
    await expect(page.getByTestId('active-workshop-case')).toContainText('En uso ahora');
    await page.getByRole('tab',{name:/Casos/}).focus();
    await page.getByRole('tab',{name:/Casos/}).press('ArrowRight');
    await expect(page.getByRole('tab',{name:/Guía y Rúbrica/})).toHaveAttribute('aria-selected','true');
    await page.getByRole('tab',{name:/Guía y Rúbrica/}).press('ArrowLeft');
    await expect(page.getByRole('tab',{name:/Casos/})).toHaveAttribute('aria-selected','true');

    const response=page.getByRole('textbox',{name:'Tu respuesta'});
    await response.fill('BORRADOR_CASE_CANVAS_PRESERVADO');
    await page.getByRole('tab',{name:/Guía y Rúbrica/}).click();
    await expect(response).toHaveValue('BORRADOR_CASE_CANVAS_PRESERVADO');
    await page.getByRole('tab',{name:/Casos/}).click();
    await expect(response).toHaveValue('BORRADOR_CASE_CANVAS_PRESERVADO');

    const counters=await harness.pool.query(
      'SELECT attempts_count,hints_count FROM learning_sessions WHERE tenant_id=$1 AND assignment_id=$2 AND student_id=$3 ORDER BY started_at DESC LIMIT 1',
      [tenantId,assignmentId,studentId]
    );
    expect(Number(counters.rows[0].attempts_count)).toBe(0);
    expect(Number(counters.rows[0].hints_count)).toBe(0);
    expect(tutorRequests).toHaveLength(0);
    await page.reload();
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await expect(page.locator('[data-current-question="1"] .workshop-text-case[open]')).toContainText('Orientación: identifica primero la incógnita');
    await expect(page.locator('[data-current-question="1"] .workshop-message-body')).toContainText('Si tenemos 2x = 8');
    await expect(page.locator('body')).not.toContainText('SOLUTION_DO_NOT_RENDER');
    const afterReloadCounters=await harness.pool.query(
      'SELECT attempts_count,hints_count FROM learning_sessions WHERE tenant_id=$1 AND assignment_id=$2 AND student_id=$3 ORDER BY started_at DESC LIMIT 1',
      [tenantId,assignmentId,studentId]
    );
    expect(Number(afterReloadCounters.rows[0].attempts_count)).toBe(0);
    expect(Number(afterReloadCounters.rows[0].hints_count)).toBe(0);
    expect(tutorRequests).toHaveLength(0);
  });

  test('AC0: Alumno abre taller publicado en navegador y responde; tutor aparece y progreso coincide con BD tras recarga', async ({ context, page }) => {
    await context.addCookies([studentCookie]);

    // Navegar y esperar resolución de sesión con cookie HttpOnly
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    // Navegar al taller del estudiante
    await page.evaluate((aid) => {
      window.location.hash = `#/estudiante/workshop/${aid}`;
    }, assignmentId);

    // Esperar a que el espacio de trabajo de tutoría esté visible
    await page.waitForFunction(() => {
      return document.querySelector('#ses-chat') != null ||
             document.querySelector('.chat-flow') != null ||
             document.querySelector('.card') != null ||
             document.querySelector('.page') != null;
    }, { timeout: 15000 });

    const hasChatArea = await page.evaluate(() => {
      return document.querySelector('#ses-chat') != null ||
             document.querySelector('.chat-flow') != null ||
             document.querySelector('.card') != null ||
             document.querySelector('.page') != null;
    });
    expect(hasChatArea, 'El área de conversación con Daniela debe estar visible').toBe(true);

    // El 500 conserva el envío; recuperarlo tras recargar debe evaluar una sola vez.
    const requests = [];
    await page.route('**/api/v1/tutor/sessions/*/turn', async route => {
      requests.push({ url: route.request().url(), payload: route.request().postDataJSON(),
        key: route.request().headers()['x-idempotency-key'] });
      if (requests.length === 1) return route.fulfill({ status: 500, contentType: 'application/json',
        body: JSON.stringify({ error: 'Fallo controlado antes de evaluar' }) });
      return route.continue();
    });
    const answer = page.getByRole('textbox', { name: 'Tu respuesta' });
    await answer.fill('x = 4');
    const callsBefore = harness.aiRequestCount;
    await page.getByRole('button', { name: 'Enviar respuesta', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Recuperar resultado', exact: true })).toBeVisible();
    expect(harness.aiRequestCount).toBe(callsBefore);
    await page.reload();
    await expect(answer).toHaveValue('x = 4');
    const recovered = page.waitForResponse(r => r.request().method() === 'POST' && /\/turn$/.test(new URL(r.url()).pathname));
    await page.getByRole('button', { name: 'Recuperar resultado', exact: true }).click();
    const recoveredResponse = await recovered;
    expect(recoveredResponse.status()).toBe(200);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    await expect(page.getByRole('button', { name: 'Recuperar resultado', exact: true })).toHaveCount(0);
    const turnResult = { sessionId: new URL(requests[0].url).pathname.split('/').at(-2),
      turnRes: await recoveredResponse.json() };
    const beforeReplay = (await harness.pool.query(
      'SELECT version,total_attempts FROM learning_sessions WHERE tenant_id=$1 AND id=$2',
      [tenantId, turnResult.sessionId])).rows[0];
    const callsAfterRecovery = harness.aiRequestCount;
    const replay = await page.evaluate(async request => window.App.api.post(new URL(request.url).pathname,
      request.payload, { headers: { 'x-idempotency-key': request.key } }), requests[0]);
    expect(replay).toEqual(turnResult.turnRes);
    expect(harness.aiRequestCount).toBe(callsAfterRecovery);
    expect((await harness.pool.query(
      'SELECT version,total_attempts FROM learning_sessions WHERE tenant_id=$1 AND id=$2',
      [tenantId, turnResult.sessionId])).rows[0]).toEqual(beforeReplay);
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter(k => k.startsWith('workshop_operation_')))).toEqual([]);

    expect(turnResult.turnRes.success, 'Turno debe completarse con éxito').toBe(true);
    expect(turnResult.turnRes.reply, 'El tutor debe responder al estudiante').toBeTruthy();
    expect(JSON.stringify(turnResult.turnRes), 'El DTO del alumno no debe filtrar la traza ni la referencia matemática').not.toMatch(/mathtrace_|crossProductDifference|verificationResponse/);

    const privateAudit = await harness.pool.query(
      `SELECT context->'mathNormalizationAudit' AS audit FROM evidence_records
       WHERE tenant_id=$1 AND session_id=$2 AND student_response='x = 4' ORDER BY created_at DESC LIMIT 1`,
      [tenantId, turnResult.sessionId]
    );
    const audit = typeof privateAudit.rows[0]?.audit === 'string' ? JSON.parse(privateAudit.rows[0].audit) : privateAudit.rows[0]?.audit;
    expect(audit?.traceId, 'La evidencia privada debe conservar la traza correlacionada').toMatch(/^mathtrace_[a-f0-9]{32}$/);
    expect(audit?.trace?.terminalStatus).toBe('SUCCESS');
    expect(audit?.trace?.events.some(event => event.stage === 'normalization')).toBe(true);
    expect(audit?.trace?.events.some(event => event.stage === 'parse')).toBe(true);
    expect(audit?.trace?.events.some(event => event.stage === 'comparison')).toBe(true);
    expect(audit?.trace?.events.at(-1)?.event).toBe('TERMINAL_SUCCESS');

    // Recargar la página y verificar persistencia en PostgreSQL
    await page.reload();
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    const dbCheck = await harness.pool.query(
      `SELECT current_phase_index, status, attempts_count, log
       FROM learning_sessions
       WHERE tenant_id = $1 AND id = $2;`,
      [tenantId, turnResult.sessionId]
    );

    expect(dbCheck.rowCount, 'La sesión debe existir en PostgreSQL').toBe(1);
    const sessionRow = dbCheck.rows[0];
    const log = typeof sessionRow.log === 'string' ? JSON.parse(sessionRow.log) : sessionRow.log;

    expect(log.length, 'El log persistido debe contener la interacción').toBeGreaterThan(1);
    expect(sessionRow.status, 'La sesión debe permanecer activa').toBe('ACTIVE');
    await page.getByRole('button',{name:/Consultar en el lienzo/i}).last().click();
    await page.getByRole('tab',{name:/Guía y Rúbrica/}).click();
    const pane=page.getByRole('tabpanel');
    await expect(pane).toContainText('Resolver ecuaciones lineales con justificación');
    await expect(pane).toContainText('No disponibles en esta vista.');
    await expect(pane).toContainText('Consulta con tu docente los criterios de evaluación.');
    await expect(pane.locator('.cfgrow .v:empty')).toHaveCount(0);
    await expect(pane).not.toContainText('SOLUTION_DO_NOT_RENDER');
    await page.screenshot({path:test.info().outputPath('E048-guia.jpg')});
    await page.getByRole('tab',{name:/Evidencias/}).click();
    await expect(page.getByRole('tab',{name:/Evidencias/}).locator('.tag')).toHaveCount(0);
    await expect(pane.getByTestId('workshop-own-messages')).toContainText('x = 4');
    await expect(pane).toContainText('El desglose de evidencias no está disponible');
    await expect(pane).not.toContainText(/mathtrace_|crossProductDifference|verificationResponse/);
    await page.screenshot({path:test.info().outputPath('E049-historial.jpg')});
  });

  test('CB01A: notación escalar ambigua pide reformulación visible y conserva intentos y ayudas',async({context,page})=>{
    await context.addCookies([studentCookie]);
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    const started=await page.evaluate(async assignment=>window.App.api.post('/api/v1/tutor/sessions/start',{assignmentId:assignment}),ambiguityAssignmentId);
    const sessionId=started.session.id;
    await page.goto(`${harness.webUrl}/#/estudiante/workshop/${ambiguityAssignmentId}`);
    const answer=page.locator('#ses-in');await answer.waitFor();
    await answer.fill('(2,12)');
    const responsePromise=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith(`/sessions/${sessionId}/turn`));
    await page.locator('[data-act="sesSend"]').click();
    const response=await responsePromise;expect(response.status()).toBe(200);
    const body=await response.json();
    expect(body.nextAction).toBe('wait_student_reply');
    expect(body.sessionStats.attemptsCount).toBe(0);expect(body.sessionStats.hintsCount).toBe(0);
    expect(JSON.stringify(body)).not.toMatch(/ambiguitySource|mathNormalization|expectedExpression/);
    await expect(page.locator('body')).toContainText('No pude distinguir con seguridad la notación. Reformúlala');
    const persisted=(await harness.pool.query('SELECT attempts_count,hints_count,log FROM learning_sessions WHERE tenant_id=$1 AND id=$2',[tenantId,sessionId])).rows[0];
    expect(Number(persisted.attempts_count)).toBe(0);expect(Number(persisted.hints_count)).toBe(0);
    const evidence=(await harness.pool.query('SELECT student_response,context FROM evidence_records WHERE tenant_id=$1 AND session_id=$2',[tenantId,sessionId])).rows[0];
    expect(evidence.student_response).toBe('(2,12)');
    expect(evidence.context.mathNormalizationAudit.ambiguitySource).toBe('INPUT_NOTATION');
    await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await expect(page.locator('body')).toContainText('No pude distinguir con seguridad la notación. Reformúlala');
  });

  test('CB01B: la derivada recíproca se verifica en el motor y persiste tras recargar',async({context,page})=>{
    await context.addCookies([studentCookie]);
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    const started=await page.evaluate(async assignment=>window.App.api.post('/api/v1/tutor/sessions/start',{assignmentId:assignment}),derivativeAssignmentId);
    const sessionId=started.session.id;
    await page.goto(`${harness.webUrl}/#/estudiante/workshop/${derivativeAssignmentId}`);
    const answer=page.locator('#ses-in');await answer.waitFor();
    await answer.fill('-1/x^2');
    const responsePromise=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith(`/sessions/${sessionId}/turn`));
    await page.locator('[data-act="sesSend"]').click();
    const response=await responsePromise;expect(response.status()).toBe(200);
    const body=await response.json();
    expect(body.nextAction).toBe('advance_phase');
    expect(body.sessionStats.status).toBe('COMPLETED');
    expect(JSON.stringify(body)).not.toMatch(/mathtrace_|crossProductDifference|referenceHash|replayInput/);
    const persisted=(await harness.pool.query('SELECT status,attempts_count,hints_count FROM learning_sessions WHERE tenant_id=$1 AND id=$2',[tenantId,sessionId])).rows[0];
    expect(persisted.status).toBe('COMPLETED');
    expect(Number(persisted.hints_count)).toBe(0);
    const evidence=(await harness.pool.query('SELECT student_response,context FROM evidence_records WHERE tenant_id=$1 AND session_id=$2 ORDER BY created_at DESC LIMIT 1',[tenantId,sessionId])).rows[0];
    expect(evidence.student_response).toBe('-1/x^2');
    expect(evidence.context.mathNormalizationAudit.result.status).toBe('VERIFIED');
    expect(evidence.context.mathNormalizationAudit.method).toBe('RULES');
    expect(evidence.context.mathNormalizationAudit.trace.events.some(event=>event.event==='EXACT_RATIONAL'&&event.data?.domainEqual===true)).toBe(true);
    await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    const afterReload=(await harness.pool.query('SELECT status,attempts_count,hints_count FROM learning_sessions WHERE tenant_id=$1 AND id=$2',[tenantId,sessionId])).rows[0];
    expect(afterReload).toEqual(persisted);
  });

  test('TC1: El docente consulta la traza tras reinicio; otros docentes y tenants permanecen aislados', async ({ context, page, request }) => {
    await context.addCookies([studentCookie]);
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    const submitted=await page.evaluate(async assignment => {
      const started=await window.App.api.post('/api/v1/tutor/sessions/start',{assignmentId:assignment});
      const response=await window.App.api.post(`/api/v1/tutor/sessions/${encodeURIComponent(started.session.id)}/turn`,{studentMessage:'-1/x^2'});
      return {sessionId:started.session.id,response};
    },traceAssignmentId);
    expect(submitted.response.success).toBe(true);
    expect(JSON.stringify(submitted.response)).not.toMatch(/mathtrace_|referenceHash|replayInput/);
    const studentStatus=await page.evaluate(async section =>
      (await fetch('/api/v1/tutor/math-traces?sectionId='+encodeURIComponent(section),{credentials:'include'})).status,sectionId);
    expect(studentStatus,'el alumno no puede consultar las trazas privadas').toBe(403);
    const studentReviewStatus=await page.evaluate(async ({section,traceId})=>
      (await fetch('/api/v1/tutor/math-traces/'+encodeURIComponent(traceId)+'/review?sectionId='+encodeURIComponent(section),{
        method:'POST',credentials:'include',headers:{'content-type':'application/json'},body:JSON.stringify({status:'REVIEWED'})
      })).status,{section:sectionId,traceId:'mathtrace_ffffffffffffffffffffffffffffffff'});
    expect(studentReviewStatus,'el alumno no puede registrar una revisión técnica').toBe(403);

    const persisted=await listPrivateMathTraceSummaries(tenantId,{directory:traceDirectory});
    const generated=persisted.find(row=>row.sessionId===submitted.sessionId);
    expect(generated,'el turno de alumno debe producir una traza privada de error').toBeTruthy();
    const academicBefore=(await harness.pool.query(
      'SELECT status,current_phase_index,attempts_count FROM learning_sessions WHERE tenant_id=$1 AND id=$2',
      [tenantId,submitted.sessionId])).rows[0];
    const evaluationCountBefore=(await harness.pool.query(
      'SELECT count(*)::int AS count FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2',
      [tenantId,submitted.sessionId])).rows[0].count;

    const teacherContext=await context.browser().newContext();
    try{
      await teacherContext.addCookies([teacherCookie]);
      const teacherPage=await teacherContext.newPage();
      await teacherPage.goto(`${harness.webUrl}/#/login`);
      await teacherPage.waitForFunction(() => window.App?.S?.().session?.auth === true);
      expect(await teacherPage.evaluate(()=>window.App.S().session.role)).toBe('docente');
      const listResponse=teacherPage.waitForResponse(response=>new URL(response.url()).pathname==='/api/v1/tutor/math-traces');
      await teacherPage.goto(`${harness.webUrl}/#/docente/review`);
      const listResult=await listResponse;
      const listBody=await listResult.json();
      expect(listResult.status(),JSON.stringify(listBody)).toBe(200);
      expect(listBody.traces.some(row=>row.traceId===generated.traceId)).toBe(true);
      const traceRow=teacherPage.locator('[data-math-trace-id="'+generated.traceId+'"]');
      const openTrace=traceRow.getByTestId('math-trace-open');
      await expect(openTrace).toBeVisible();
      const detailResponse=teacherPage.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/api/v1/tutor/math-traces/'+generated.traceId));
      await openTrace.click();
      const detailResult=await detailResponse;
      const detailBody=await detailResult.json();
      expect(detailResult.status(),JSON.stringify(detailBody)).toBe(200);
      await expect(teacherPage.getByTestId('math-trace-events')).toContainText('TERMINAL_ERROR');
      const downloadPromise=teacherPage.waitForEvent('download');
      await teacherPage.getByTestId('math-trace-export').click();
      const download=await downloadPromise;
      expect(download.suggestedFilename()).toContain(generated.traceId);
      const exportPath=path.join(os.tmpdir(),`u43-${generated.traceId}.json`);
      await download.saveAs(exportPath);
      const exported=await readFile(exportPath,'utf8');
      expect(exported).toContain('-1/x^2');
      await rm(exportPath,{force:true});
      await teacherPage.getByTestId('math-trace-review-note').fill('Revisión técnica sintética; no requiere cambio de calificación.');
      const reviewResponse=teacherPage.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/api/v1/tutor/math-traces/'+generated.traceId+'/review'));
      await teacherPage.getByTestId('math-trace-review').click();
      const reviewResult=await reviewResponse,reviewBody=await reviewResult.json();
      expect(reviewResult.status(),JSON.stringify(reviewBody)).toBe(200);
      expect(reviewBody.review.status).toBe('REVIEWED');
      await expect(teacherPage.getByTestId('math-trace-review-status')).toHaveText('REVIEWED');
      const closeResponse=teacherPage.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/api/v1/tutor/math-traces/'+generated.traceId+'/review'));
      await teacherPage.getByTestId('math-trace-close').click();
      const closeResult=await closeResponse,closeBody=await closeResult.json();
      expect(closeResult.status(),JSON.stringify(closeBody)).toBe(200);
      expect(closeBody.review.status).toBe('CLOSED');
      await expect(teacherPage.getByTestId('math-trace-closed')).toBeVisible();
      await teacherPage.reload();
      await teacherPage.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await expect(teacherPage.locator('[data-math-trace-id="'+generated.traceId+'"]')).toContainText('CLOSED');
      await harness.restartApi();
      await teacherPage.reload();
      await teacherPage.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await expect(teacherPage.locator('[data-math-trace-id="'+generated.traceId+'"]')).toContainText('CLOSED');

      const listUrl=harness.apiUrl+'/api/v1/tutor/math-traces?sectionId='+encodeURIComponent(sectionId);
      const detailUrl=harness.apiUrl+'/api/v1/tutor/math-traces/'+encodeURIComponent(generated.traceId)+'?sectionId='+encodeURIComponent(sectionId);
      const reviewUrl=harness.apiUrl+'/api/v1/tutor/math-traces/'+encodeURIComponent(generated.traceId)+'/review?sectionId='+encodeURIComponent(sectionId);
      const authorizedHeaders={Cookie:'at='+teacherCookie.value};
      const ownerList=await request.get(listUrl,{headers:authorizedHeaders});
      const ownerDetail=await request.get(detailUrl,{headers:authorizedHeaders});
      expect(ownerList.status()).toBe(200);
      expect((await ownerList.json()).traces.some(row=>row.traceId===generated.traceId)).toBe(true);
      expect(ownerDetail.status()).toBe(200);
      expect((await ownerDetail.json()).review.status).toBe('CLOSED');

      const unassignedHeaders={Cookie:'at='+unassignedTeacherToken};
      const foreignHeaders={Cookie:'at='+foreignTeacherToken};
      const [unassignedList,unassignedDetail,unassignedReview,foreignList,foreignDetail,foreignReview]=await Promise.all([
        request.get(listUrl,{headers:unassignedHeaders}),
        request.get(detailUrl,{headers:unassignedHeaders}),
        request.post(reviewUrl,{headers:unassignedHeaders,data:{status:'REVIEWED'}}),
        request.get(listUrl,{headers:foreignHeaders}),
        request.get(detailUrl,{headers:foreignHeaders}),
        request.post(reviewUrl,{headers:foreignHeaders,data:{status:'REVIEWED'}})
      ]);
      for(const response of [unassignedList,unassignedDetail,unassignedReview,foreignList,foreignDetail,foreignReview])
        expect(response.status(),'Un docente ajeno o de otro tenant no debe leer ni cambiar la traza.').toBe(404);

      const aiCallsBeforeConcurrentReads=harness.getAiRequestCount();
      const concurrentOwnerReads=await Promise.all(Array.from({length:12},(_,index)=>
        request.get(index%2?listUrl:detailUrl,{headers:authorizedHeaders})));
      const concurrentForeignReads=await Promise.all(Array.from({length:12},()=>
        request.get(listUrl,{headers:foreignHeaders})));
      expect(concurrentOwnerReads.every(response=>response.status()===200)).toBe(true);
      expect(concurrentForeignReads.every(response=>response.status()===404)).toBe(true);
      expect(harness.getAiRequestCount()).toBe(aiCallsBeforeConcurrentReads);

      const academicAfter=(await harness.pool.query(
        'SELECT status,current_phase_index,attempts_count FROM learning_sessions WHERE tenant_id=$1 AND id=$2',
        [tenantId,submitted.sessionId])).rows[0];
      const evaluationCountAfter=(await harness.pool.query(
        'SELECT count(*)::int AS count FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2',
        [tenantId,submitted.sessionId])).rows[0].count;
      expect(academicAfter).toEqual(academicBefore);
      expect(evaluationCountAfter).toBe(evaluationCountBefore);
    }finally{await teacherContext.close()}
  });

  test('AC1: Respuesta irrelevante no avanza; pista y pausa sobreviven reinicio; errores nunca generan evidencias locales exitosas', async ({ context, page }) => {
    await context.addCookies([studentCookie]);
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    // Obtener sesión activa o iniciarla si no existe
    let sesCheck = await harness.pool.query(
      `SELECT id, current_phase_index, hints_count
       FROM learning_sessions
       WHERE tenant_id = $1 AND assignment_id = $2 AND student_id = $3
       ORDER BY started_at DESC LIMIT 1;`,
      [tenantId, assignmentId, studentId]
    );

    let activeSesId;
    let initialPhase = 0;

    if (sesCheck.rows.length === 0) {
      const startRes = await page.evaluate(async (aid) => {
        return await window.App.api.post('/api/v1/tutor/sessions/start', { assignmentId: aid });
      }, assignmentId);
      activeSesId = startRes.session.id;
    } else {
      activeSesId = sesCheck.rows[0].id;
      initialPhase = Number(sesCheck.rows[0].current_phase_index || 0);
    }

    // 1. Enviar respuesta irrelevante: no debe avanzar la fase
    const irrelevantTurn = await page.evaluate(async (sid) => {
      return await window.App.api.post(`/api/v1/tutor/sessions/${encodeURIComponent(sid)}/turn`, {
        studentMessage: 'Ayer jugó mi equipo de fútbol favorito y ganamos'
      });
    }, activeSesId);

    expect(irrelevantTurn.nextAction !== 'advance_phase', 'Respuesta irrelevante no debe avanzar de fase').toBe(true);

    const dbAfterIrrelevant = await harness.pool.query(
      `SELECT current_phase_index FROM learning_sessions WHERE tenant_id = $1 AND id = $2;`,
      [tenantId, activeSesId]
    );
    expect(Number(dbAfterIrrelevant.rows[0].current_phase_index || 0), 'La fase no debe avanzar ante mensaje irrelevante').toBe(initialPhase);

    // 2. Solicitar pista: debe persistir en servidor
    const hintRes = await page.evaluate(async (sid) => {
      return await window.App.api.post(`/api/v1/tutor/sessions/${encodeURIComponent(sid)}/hint`);
    }, activeSesId);

    expect(hintRes.success, 'Pista debe responder con éxito').toBe(true);
    expect(hintRes.hint, 'Debe devolver texto de pista').toBeTruthy();
    expect(hintRes.hintsCount, 'Contador de pistas debe incrementarse').toBeGreaterThan(0);

    // 3. Pausar sesión y verificar que sobrevive recarga
    await page.evaluate(async (sid) => {
      await window.App.api.post(`/api/v1/tutor/sessions/${encodeURIComponent(sid)}/pause`);
    }, activeSesId);

    const dbPaused = await harness.pool.query(
      `SELECT status, hints_count FROM learning_sessions WHERE tenant_id = $1 AND id = $2;`,
      [tenantId, activeSesId]
    );
    expect(dbPaused.rows[0].status, 'Debe persistir en PAUSED').toBe('PAUSED');
    expect(dbPaused.rows[0].hints_count, 'Pistas deben persistirse').toBe(hintRes.hintsCount);

    // Recargar página: verificar que la pausa y pistas siguen intactas
    await page.reload();
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    const dbAfterReload = await harness.pool.query(
      `SELECT status, hints_count FROM learning_sessions WHERE tenant_id = $1 AND id = $2;`,
      [tenantId, activeSesId]
    );
    expect(dbAfterReload.rows[0].status).toBe('PAUSED');
    expect(dbAfterReload.rows[0].hints_count).toBe(hintRes.hintsCount);

    // 4. Errores nunca generan evidencias locales exitosas en el cliente
    const localEvidencesCount = await page.evaluate(() => {
      const s = window.App.S();
      return (s.evidences || []).filter(e => e.status === 'APPROVED' || e.score === 5.0).length;
    });
    expect(localEvidencesCount, 'No debe haber evidencias sintéticas locales marcadas como aprobadas').toBe(0);
  });

  test('AC2: Nota publicada por docente aparece en alumno; sus respuestas/soluciones no quedan en localStorage ni bundle de producción', async ({ context, page }) => {
    await context.addCookies([studentCookie]);
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    const publicWorkshop=await page.evaluate(async id=>window.App.api.get(`/api/v1/student/assignments/${id}`),assignmentId);
    expect(publicWorkshop.success,'El taller publicado permanece disponible en el payload del estudiante.').toBe(true);
    const publicWorkshopJson=JSON.stringify(publicWorkshop);
    expect(publicWorkshopJson).toContain('Caso actual de prueba');
    expect(publicWorkshopJson).not.toContain('SOLUTION_DO_NOT_RENDER');
    expect(publicWorkshopJson).not.toContain('expectedSolution');
    expect(publicWorkshopJson).not.toContain('expectedAnswerRegexes');

    // 1. Sembrar sesión previa para la foreign key de final_evaluations
    const evalSessionId = `ses_pub_eval_${Date.now()}`;
    await harness.pool.query(
      `INSERT INTO learning_sessions (
         id, tenant_id, student_id, assignment_id, workshop_version_number,
         current_phase_index, current_item_index, attempts_count, hints_count,
         total_attempts, total_hints, status, started_at, last_activity_at, log
       ) VALUES ($1, $2, $3, $4, 1, 1, 0, 1, 0, 1, 0, 'COMPLETED', $5, $5, '[]')
       ON CONFLICT (id) DO NOTHING;`,
      [evalSessionId, tenantId, studentId, assignmentId, now]
    );

    // 2. Docente califica y publica nota en PostgreSQL
    const evalId = `eval_u43_pub_${Date.now()}`;
    const gradeScore = 4.8;
    const teacherNote = 'Excelente justificación matemática.';

    await harness.pool.query(
      `INSERT INTO final_evaluations (
         id, tenant_id, assignment_id, student_id, session_id, eval_mode,
         status, ai_proposed_level, ai_confidence, ai_rationale, confirmed_level, final_score, teacher_note, reviewed_by_id, reviewed_at, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, 'Híbrida',
         'PUBLISHED', 4, 95, 'Evaluación verificada U43', 4, $6, $7, $8, $9, $9
       ) ON CONFLICT (tenant_id, session_id) DO UPDATE SET
         status = 'PUBLISHED', final_score = $6, teacher_note = $7, reviewed_at = $9;`,
      [evalId, tenantId, assignmentId, studentId, evalSessionId, gradeScore, teacherNote, teacherId, now]
    );

    await harness.pool.query(
      `INSERT INTO grades (id, tenant_id, assignment_id, student_id, section_id, score, scale, is_published, published_at)
       VALUES ($1, $2, $3, $4, $5, $6, '0-5', TRUE, $7)
       ON CONFLICT (tenant_id, student_id, assignment_id) DO UPDATE SET score = $6, is_published = TRUE;`,
      [`grd_${Date.now()}`, tenantId, assignmentId, studentId, sectionId, gradeScore, now]
    );

    // 3. Alumno consulta su perfil
    await page.evaluate(() => {
      window.App.go('estudiante', 'profile');
    });

    const profileData = await page.evaluate(async () => {
      const res = await window.App.api.get('/api/v1/evaluator/my-grades');
      return res;
    });

    expect(profileData.success, 'my-grades debe retornar 200').toBe(true);
    expect(profileData.grades.length, 'Debe haber al menos una calificación publicada').toBeGreaterThan(0);
    const pubGrade = profileData.grades.find(g => g.assignmentId === assignmentId);
    expect(pubGrade, 'La calificación publicada del taller debe estar presente').toBeTruthy();
    expect(pubGrade.finalScore, 'La nota debe ser 4.8').toBe(gradeScore);
    expect(pubGrade.teacherNote, 'El comentario del docente debe estar presente').toBe(teacherNote);
    const feedback=page.getByTestId('profile-published-feedback');
    await expect(feedback).toContainText(teacherNote);
    await expect(feedback).toContainText(pubGrade.workshopTitle);
    await feedback.scrollIntoViewIfNeeded();
    await page.screenshot({path:test.info().outputPath('E069-comentario.jpg')});

    // 4. Inspeccionar localStorage del navegador del alumno: no debe contener soluciones ni tokens JWT
    const storageKeys = await page.evaluate(() => {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        keys.push(localStorage.key(i));
      }
      return keys;
    });

    for (const key of storageKeys) {
      const val = await page.evaluate((k) => localStorage.getItem(k), key);
      expect(val, `Clave ${key} no debe contener tokens JWT`).not.toContain('eyJhbGciOi');
      expect(val, `Clave ${key} no debe exponer soluciones esperadas`).not.toContain('expectedAnswerRegexes');
      expect(val, `Clave ${key} no debe contener soluciones en texto plano`).not.toContain('expectedSolution');
    }
  });

  test('HA05c-T03: una edición cerrada sólo conserva la sesión histórica y su versión inmutable', async ({ context, page }) => {
    const tenant = `ha05c_e2e_${Date.now()}`;
    const stamp = crypto.randomBytes(5).toString('hex');
    const ids = {
      student: `ha05c_student_${stamp}`, teacher: `ha05c_teacher_${stamp}`,
      faculty: `ha05c_faculty_${stamp}`, subject: `ha05c_subject_${stamp}`,
      period: `ha05c_period_${stamp}`, offering: `ha05c_offering_${stamp}`,
      section: `ha05c_section_${stamp}`, enrollment: `ha05c_enrollment_${stamp}`,
      workshop: `ha05c_workshop_${stamp}`, assignment: `ha05c_assignment_${stamp}`,
      oldSession: `ha05c_session_${stamp}`
    };
    const now = Date.now();
    await harness.ensureTenant(tenant);
    const studentToken = await harness.createSessionToken({ tenantId: tenant, userId: ids.student, email: `${ids.student}@fixture.invalid`, role: 'estudiante' });
    await harness.createSessionToken({ tenantId: tenant, userId: ids.teacher, email: `${ids.teacher}@fixture.invalid`, role: 'docente' });
    await harness.pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)', [ids.faculty, tenant]);
    await harness.pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3)', [ids.subject, tenant, ids.faculty]);
    await harness.pool.query(
      `INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date,lifecycle_status)
       VALUES($1,$2,'HA05c E2E',false,$3,$4,'ACTIVE')`, [ids.period, tenant, now, now + 86400000]
    );
    await harness.pool.query(
      `INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at)
       VALUES($1,'ACTIVE',1,$2) ON CONFLICT(tenant_id) DO UPDATE SET offering_mode='ACTIVE',offering_revision=academic_tenant_settings.offering_revision+1,updated_at=EXCLUDED.updated_at`, [tenant, now]
    );
    await harness.pool.query(
      `INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
       VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6)`, [ids.offering, tenant, ids.subject, ids.period, ids.teacher, now]
    );
    await harness.pool.query(
      `INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
       VALUES($1,$2,$3,'HA05c',$4,'{}',$5,30,1,$6,'RESOLVED')`, [ids.section, tenant, ids.subject, ids.period, ids.teacher, ids.offering]
    );
    await harness.pool.query(
      `INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution)
       VALUES($1,$2,$3,$4,$5,'ACTIVE',$6,$7,'RESOLVED')`, [ids.enrollment, tenant, ids.student, ids.subject, ids.section, now, ids.offering]
    );
    const versionOne = { title: 'Snapshot histórico v1', objective: 'Mostrar el contenido cursado', competencyIds: [], rubricCriteria: [], phases: [{ name: 'Versión uno', items: [{ id: 'ha05c_v1', question: 'CONTENIDO_VERSION_UNO', hints: [] }] }] };
    const versionTwo = { ...versionOne, title: 'Publicación actual v2', phases: [{ name: 'Versión dos', items: [{ id: 'ha05c_v2', question: 'CONTENIDO_VERSION_DOS', hints: [] }] }] };
    await harness.pool.query(
      `INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
       VALUES($1,$2,$3,$4,'PUBLISHED',2,$5)`, [ids.workshop, tenant, ids.subject, versionTwo.title, JSON.stringify(versionTwo)]
    );
    for (const [version, config] of [[1, versionOne], [2, versionTwo]]) {
      await harness.pool.query(
        `INSERT INTO workshop_versions(id,workshop_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,tenant_id,content_hash)
         VALUES($1,$2,$3,$4,$5,'fixture',$6,'tutor','evaluator',$7,$8)`,
        [`ha05c_wv_${stamp}_${version}`, ids.workshop, version, now + version, ids.teacher, JSON.stringify(config), tenant, crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex')]
      );
    }
    await harness.pool.query(
      `INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,min_confidence,due_date,status)
       VALUES($1,$2,$3,$4,2,10,true,'Manual',75,$5,'PUBLISHED')`, [ids.assignment, tenant, ids.workshop, ids.section, now + 86400000]
    );
    await context.addCookies([{ name: 'at', value: studentToken, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' }]);
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);

    const listBefore = await page.evaluate(async () => {
      const response = await fetch('/api/v1/student/assignments');
      return { status: response.status, body: await response.json() };
    });
    expect(listBefore.status).toBe(200);
    expect(listBefore.body.assignments.some(item => item.assignment_id === ids.assignment)).toBe(true);

    await harness.pool.query("UPDATE subject_offerings SET status='CLOSED',revision=revision+1,updated_at=$3 WHERE tenant_id=$1 AND id=$2", [tenant, ids.offering, now + 5]);
    await harness.pool.query("UPDATE academic_periods SET lifecycle_status='CLOSED' WHERE tenant_id=$1 AND id=$2", [tenant, ids.period]);
    const listWithoutHistory = await page.evaluate(async () => {
      const response = await fetch('/api/v1/student/assignments');
      return { status: response.status, body: await response.json() };
    });
    expect(listWithoutHistory.status).toBe(200);
    expect(listWithoutHistory.body.assignments.some(item => item.assignment_id === ids.assignment)).toBe(false);
    const detailWithoutHistory = await page.evaluate(async id => {
      const response = await fetch(`/api/v1/student/assignments/${id}`);
      return { status: response.status, body: await response.json() };
    }, ids.assignment);
    expect(detailWithoutHistory.status).toBe(404);

    await harness.pool.query(
      `INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,status,started_at,last_activity_at,log)
       VALUES($1,$2,$3,$4,1,'COMPLETED',$5,$5,'[]')`, [ids.oldSession, tenant, ids.student, ids.assignment, now]
    );
    const listWithHistory = await page.evaluate(async () => {
      const response = await fetch('/api/v1/student/assignments');
      return { status: response.status, body: await response.json() };
    });
    expect(listWithHistory.body.assignments.find(item => item.assignment_id === ids.assignment)?.session_id).toBe(ids.oldSession);
    const historicalDetail = await page.evaluate(async id => {
      const response = await fetch(`/api/v1/student/assignments/${id}`);
      return { status: response.status, body: await response.json() };
    }, ids.assignment);
    expect(historicalDetail.status).toBe(200);
    expect(JSON.stringify(historicalDetail.body)).toContain('CONTENIDO_VERSION_UNO');
    expect(JSON.stringify(historicalDetail.body)).not.toContain('CONTENIDO_VERSION_DOS');
    const aiCallsBefore = harness.aiRequestCount;
    const blockedStart = await page.evaluate(async assignmentId => {
      const response = await fetch('/api/v1/tutor/sessions/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assignmentId }) });
      return { status: response.status, body: await response.json() };
    }, ids.assignment);
    expect(blockedStart.status).toBe(409);
    const blockedTurn = await page.evaluate(async ({ sessionId }) => {
      const response = await fetch(`/api/v1/tutor/sessions/${sessionId}/turn`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ intent: 'SUBMIT_ANSWER', studentMessage: 'No iniciar interacción nueva' }) });
      return { status: response.status, body: await response.json() };
    }, { sessionId: ids.oldSession });
    expect(blockedTurn.status).not.toBe(200);
    expect(harness.aiRequestCount).toBe(aiCallsBefore);
  });
});
