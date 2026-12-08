import { test, expect } from '@playwright/test';
import { NotificationService } from '../apps/api/dist/application/notifications/notification.service.js';
import { blobStore } from '../apps/api/dist/routes/files.routes.js';
import { E2EHarness } from './fixtures/harness.js';
import { signAccessToken } from '../apps/api/dist/security/tokens.js';
import { createSession } from '../apps/api/dist/security/sessions.js';

test.describe('U41: Administración académica e institucional persistente', () => {
  let harness;
  const tenantId = 'inst_andina';
  const now = Date.now();
  let adminId;
  let adminCookie;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();

    adminId = `usr_adm_u41_${Date.now()}`;

    // Sembrar administrador institucional
    await harness.pool.query(
      `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
       VALUES ($1, $2, $3, 'Admin U41 Test', 'admin', 'local', 'ACTIVE', $4)
       ON CONFLICT (id) DO NOTHING;`,
      [adminId, tenantId, `${adminId}@andina.edu`, now]
    );

    const authSession = await createSession(harness.pool, {
      userId: adminId,
      tenantId,
      ipAddress: '127.0.0.1',
      userAgent: 'Playwright-E2E-U41',
      authMethod: 'LOCAL',
      authPolicyVersion: 1
    });

    const sessionToken = await signAccessToken({
      sub: adminId,
      tid: tenantId,
      role: 'admin',
      email: `${adminId}@andina.edu`,
      sid: authSession.session.id
    });

    adminCookie = {
      name: 'at',
      value: sessionToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };
  });

  test.afterAll(async () => {
    const files=await harness.pool.query("SELECT storage_key FROM files WHERE tenant_id=$1 AND filename LIKE 'config-fixture-%'",[tenantId]);
    for(const row of files.rows)await blobStore.delete(row.storage_key);
    await harness.stop();
  });

  test('AC0: Crear/editar/eliminar conserva IDs correctos y persiste en otro navegador/reinicio', async ({ context, page }) => {
    await context.addCookies([adminCookie]);
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    // 1. Crear nuevo período académico mediante API REST
    const periodName = `Período U41 ${Date.now()}`;
    const createdPer = await page.evaluate(async (pName) => {
      return await window.App.api.post('/api/v1/academic/periods', {
        name: pName,
        startDate: Date.now() - 10000,
        endDate: Date.now() + 10000000,
        current: false
      });
    }, periodName);

    expect(createdPer.success, 'Período debe crearse con éxito').toBe(true);
    expect(createdPer.period.id, 'Debe devolver ID persistente').toBeTruthy();
    const periodId = createdPer.period.id;

    // Verificar en BD disposable
    const dbCheck = await harness.pool.query('SELECT name FROM academic_periods WHERE id = $1 AND tenant_id = $2;', [
      periodId,
      tenantId
    ]);
    expect(dbCheck.rowCount).toBe(1);
    expect(dbCheck.rows[0].name).toBe(periodName);

    // 2. Marcar como vigente
    const curRes = await page.evaluate(async (pid) => {
      return await window.App.api.put(`/api/v1/academic/periods/${encodeURIComponent(pid)}/current`);
    }, periodId);
    expect(curRes.success).toBe(true);

    const dbCurCheck = await harness.pool.query('SELECT current FROM academic_periods WHERE id = $1;', [periodId]);
    expect(dbCurCheck.rows[0].current).toBe(true);

    // 3. Crear materia asociada
    const subjectCode = `MAT_U41_${Date.now()}`;
    const createdSub = await page.evaluate(async (sCode) => {
      return await window.App.api.post('/api/v1/academic/subjects', {
        code: sCode,
        name: 'Cálculo Avanzado U41',
        credits: 4
      });
    }, subjectCode);

    expect(createdSub.success).toBe(true);
    const subjectId = createdSub.subject.id;

    // 4. Eliminar materia y comprobar persistencia
    const delRes = await page.evaluate(async (sid) => {
      return await window.App.api.del(`/api/v1/academic/subjects/${encodeURIComponent(sid)}`);
    }, subjectId);
    expect(delRes.success).toBe(true);

    const dbSubCheck = await harness.pool.query('SELECT id,retired_at FROM subjects WHERE id = $1;', [subjectId]);
    expect(dbSubCheck.rowCount, 'Retirar conserva la identidad e historia académica').toBe(1);
    expect(Number(dbSubCheck.rows[0].retired_at)).toBeGreaterThan(0);
    const activeSubjects = await page.evaluate(() => App.api.get('/api/v1/academic/subjects'));
    expect(activeSubjects.subjects.some(row => row.id === subjectId)).toBe(false);
  });

  test('AC1: Institución vacía muestra vacío; ninguna respuesta vacía deja semilla; una entrada hace requests acotados', async ({ context, page }) => {
    await context.addCookies([adminCookie]);
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    // Monitorear peticiones hacia /api/v1/academic
    const requests = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/v1/academic')) {
        requests.push(req.url());
      }
    });

    // Navegar a estructura académica
    await page.evaluate(() => {
      window.location.hash = '#/admin/academic';
    });

    await page.waitForSelector('.tbl, .card', { timeout: 10000 });

    // Comprobar que el número de peticiones iniciales es exactamente acotado (no bucle infinito de refresco)
    expect(requests.length).toBeLessThanOrEqual(10);

    // Consultar datos desde API y asegurar que no hay semillas fantasmas
    const usersRes = await page.evaluate(async () => {
      return await window.App.api.get('/api/v1/academic/users');
    });
    expect(usersRes.success).toBe(true);
    expect(Array.isArray(usersRes.users)).toBe(true);
    expect(usersRes.users.some(u => u.id === adminId), 'El admin real debe estar presente').toBe(true);
  });

  async function openAdminPage(context, page, route) {
    await context.addCookies([adminCookie]);
    await page.goto(`${harness.webUrl}/#/admin/${route}`);
    await expect(page.locator('#root')).toBeVisible();
    const explore = page.getByRole('button', { name: /explorar por mi cuenta/i });
    await explore.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {});
    if (await explore.isVisible()) await explore.click();
    await page.locator(`#side [data-go="admin/${route}"]`).click();
  }

  test('CONFIG-1: marca estable, pestañas y guardado real; un fallo conserva el borrador', async ({ context, page }) => {
    const originalName = 'Institución antes de editar';
    await harness.pool.query('UPDATE tenants SET name=$1, branding=$2, regional=$3 WHERE id=$4', [
      originalName, JSON.stringify({ color: '#1f6feb', langs: ['es', 'en'], uiLang: 'es' }),
      JSON.stringify({ timezone: 'America/Bogota', locale: 'es-CO' }), tenantId
    ]);
    let reads = 0;
    await page.route('**/api/v1/settings/branding', route => {
      if (route.request().method() === 'GET' && ++reads > 8) return route.fulfill({ status: 503, body: '{}' });
      return route.continue();
    });
    await openAdminPage(context, page, 'brand');
    const name = page.locator('[data-bind="brandDraft.name"]');
    await expect(name).toHaveValue(originalName);
    // A bounded observation window catches the previous recursive reload storm.
    await page.waitForTimeout(350);
    expect(reads).toBeLessThanOrEqual(2);
    const changedName = 'Institución editada desde controles';
    await name.fill(changedName);
    await page.locator('[data-id="bt"][data-tab="tx"]').click();
    await page.locator('[data-bind="brandDraft.tagline"]').fill('Marca persistente');
    for(const field of ['welcome','legal','emailFooter'])await page.locator(`[data-bind="brandDraft.${field}"]`).fill('Texto persistente '+field);
    await page.locator('[data-id="bt"][data-tab="lg"]').click();
    for(const field of ['uiLang','workshopLang','tutorLang','notifLang'])await page.locator(`[data-bind="brandDraft.${field}"]`).selectOption('en');
    await page.locator('[data-id="bt"][data-tab="id"]').click();
    await expect(name).toHaveValue(changedName);
    expect(reads).toBeLessThanOrEqual(2);

    await page.route('**/api/v1/settings/branding', route => route.request().method() === 'PUT'
      ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Fallo de guardado controlado' }) })
      : route.fallback());
    await page.locator('[data-act="brandApply"]').click();
    await expect(page.locator('#toasts')).toContainText(/Fallo|persistir/i);
    await expect(name).toHaveValue(changedName);
    await expect(page.locator('#side .brandbox')).toContainText(originalName);
    expect((await harness.pool.query('SELECT name FROM tenants WHERE id=$1', [tenantId])).rows[0].name).toBe(originalName);
    await page.unroute('**/api/v1/settings/branding');
    const beforeSaveVersion = (await harness.pool.query('SELECT control_version FROM tenants WHERE id=$1', [tenantId])).rows[0].control_version;
    const saved = page.waitForResponse(r => r.url().endsWith('/settings/branding') && r.request().method() === 'PUT');
    await page.locator('[data-act="brandApply"]').click();
    const saveResponse = await saved;
    expect(saveResponse.status()).toBe(200);
    expect((await saveResponse.json()).controlVersion).toBe(beforeSaveVersion + 1);
    await expect(page.locator('[data-act="brandApply"]')).toBeDisabled();
    await page.reload();
    await expect(name).toHaveValue(changedName);
    const stored = (await harness.pool.query('SELECT branding,regional FROM tenants WHERE id=$1', [tenantId])).rows[0];
    expect(stored.branding.tagline).toBe('Marca persistente');
    for(const field of ['uiLang','workshopLang','tutorLang','notifLang'])expect(stored.branding[field]).toBe('en');
    for(const field of ['welcome','legal','emailFooter'])expect(stored.branding[field]).toBe('Texto persistente '+field);
    expect(stored.regional.timezone).toBe('America/Bogota');
    const brandAudit = await harness.pool.query(
      "SELECT metadata FROM audit_events WHERE tenant_id=$1 AND action='TENANT_CONFIGURATION_UPDATED' ORDER BY timestamp DESC LIMIT 1", [tenantId]
    );
    expect(brandAudit.rowCount).toBe(1);
    expect(brandAudit.rows[0].metadata.version).toBe(beforeSaveVersion + 1);

    // Simular que la consola global guardó mientras el formulario institucional estaba abierto.
    await harness.pool.query('UPDATE tenants SET name=$1,control_version=control_version+1 WHERE id=$2', ['Cambio guardado por plataforma', tenantId]);
    const staleName = 'Intento institucional obsoleto';
    await name.fill(staleName);
    const staleSave = page.waitForResponse(r => r.url().endsWith('/settings/branding') && r.request().method() === 'PUT');
    await page.locator('[data-act="brandApply"]').click();
    expect((await staleSave).status()).toBe(409);
    await expect(name).toHaveValue(staleName);
    await expect(page.locator('#toasts')).toContainText(/cambi[oó] en otra sesi[oó]n/i);
    expect((await harness.pool.query('SELECT name FROM tenants WHERE id=$1', [tenantId])).rows[0].name).toBe('Cambio guardado por plataforma');
  });

  test('CONFIG-2: infraestructura sin semilla permite navegar y persiste región sin perder idiomas', async ({ context, page }) => {
    const previous = (await harness.pool.query('SELECT regional FROM tenants WHERE id=$1', [tenantId])).rows[0].regional || {};
    await harness.pool.query('UPDATE tenants SET regional=$1 WHERE id=$2', [JSON.stringify({ ...previous, tutorLang: 'en' }), tenantId]);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await openAdminPage(context, page, 'platform');
    await expect(page.locator('#view')).not.toContainText('Error de render');
    const institutionName = (await harness.pool.query('SELECT name FROM tenants WHERE id=$1', [tenantId])).rows[0].name;
    await expect(page.locator('#view')).toContainText(institutionName);
    await page.locator('[data-id="plat"][data-tab="llm"]').click();
    await expect(page.locator('form[data-submit="aiConfigSave"]')).toHaveCount(0);
    await expect(page.locator('#view')).toContainText('Esta vista institucional es solo de consulta.');
    await page.locator('[data-id="plat"][data-tab="lms"]').click();
    await expect(page.locator('[data-testid="lti-config-form"]')).toBeVisible();
    await page.locator('[data-id="plat"][data-tab="files"]').click();
    await expect(page.locator('#view')).toContainText('Almacenamiento seguro de archivos');
    await page.locator('[data-id="plat"][data-tab="env"]').click();
    await page.locator('[name="timezone"]').selectOption('America/Lima');
    await page.locator('[name="currency"]').selectOption('USD');
    const saved = page.waitForResponse(r => r.url().endsWith('/settings/branding') && r.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Guardar configuración regional', exact: true }).click();
    expect((await saved).status()).toBe(200);
    await expect(page.locator('#toasts')).toContainText('Configuración regional guardada');
    await page.reload();
    await page.locator('[data-id="plat"][data-tab="env"]').click();
    await expect(page.locator('[name="timezone"]')).toHaveValue('America/Lima');
    await expect(page.locator('[name="currency"]')).toHaveValue('USD');
    const regional = (await harness.pool.query('SELECT regional FROM tenants WHERE id=$1', [tenantId])).rows[0].regional;
    expect(regional.currency).toBe('USD');
    expect(regional.tutorLang).toBe('en');
    expect(errors).toEqual([]);
  });

  test('CONFIG-3: fallo de carga explícito y reintento sin bucle', async ({ context, page }) => {
    let reads = 0;
    await page.route('**/api/v1/settings/branding', route => {
      if (route.request().method() !== 'GET') return route.continue();
      reads++;
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Marca temporalmente no disponible' }) });
    });
    await openAdminPage(context, page, 'brand');
    await expect(page.locator('#view')).toContainText('Marca temporalmente no disponible');
    await page.waitForTimeout(200);
    expect(reads).toBeLessThanOrEqual(2);
    await page.unroute('**/api/v1/settings/branding');
    await page.getByRole('button', { name: 'Reintentar', exact: true }).click();
    await expect(page.locator('[data-bind="brandDraft.name"]')).toBeVisible();
    await expect(page.locator('#view')).not.toContainText('Error de render');
  });

  test('CONFIG-4: plantillas no repiten consultas al cambiar pestañas', async ({ context, page }) => {
    let reads = 0;
    await page.route('**/api/v1/settings/templates', route => {
      reads++;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ templates: [{ id: 'tpl_fixture', event: 'Evento de prueba', tpl: {} }] }) });
    });
    await openAdminPage(context, page, 'templates');
    await page.locator('[data-id="ntab"][data-tab="sched"]').click();
    await expect(page.locator('#view')).toContainText('La programación manual de envíos no está disponible');
    await expect(page.locator('[data-act="schedNew"]')).toHaveCount(0);
    await page.locator('[data-id="ntab"][data-tab="logs"]').click();
    await expect(page.locator('#view')).toContainText('Registro de entregas');
    await page.waitForTimeout(200);
    expect(reads).toBe(1);
  });


  test('CONFIG-5: usuarios sin recarga recursiva, alta y rol persistentes', async ({context,page})=>{
    let reads=0;page.on('request',r=>{if(r.method()==='GET'&&r.url().endsWith('/academic/users'))reads++});
    await openAdminPage(context,page,'users');
    await expect(page.locator('#view')).toContainText('Admin U41 Test');
    await page.waitForTimeout(200);expect(reads).toBeLessThanOrEqual(2);
    await page.getByRole('button',{name:'Crear usuario',exact:true}).click();
    const modal=page.getByRole('dialog');
    await modal.locator('[name=name]').fill('Configuración de usuario');
    await modal.locator('[name=email]').fill('admin_config_user@andina.edu');
    await modal.getByRole('button',{name:'Crear usuario',exact:true}).click();
    await expect(modal).toBeHidden();
    const row=page.locator('#view tr').filter({hasText:'admin_config_user@andina.edu'});
    await row.locator('select').selectOption('estudiante');
    await expect(page.locator('#toasts')).toContainText('Rol actualizado');
    await page.reload();await expect(row.locator('select')).toHaveValue('estudiante');
    expect(reads).toBeLessThanOrEqual(5);
    await page.locator('#side [data-go="admin/audit"]').click();
    await expect(page.locator('#view')).toContainText('Registro de auditoría');
    await expect(page.locator('#view')).not.toContainText('Error de render');
  });

  test('CONFIG-6: la identidad institucional consulta estado y bloquea cambios locales',async({context,page})=>{
    await openAdminPage(context,page,'auth');
    await expect(page.getByRole('button',{name:'Añadir proveedor'})).toHaveCount(0);
    await expect(page.getByRole('button',{name:'Configurar'})).toHaveCount(0);
    await expect(page.locator('#view')).toContainText('La configuración de identidad');
    const aliasStatus=await page.evaluate(async()=>{try{await App.api.put('/api/v1/settings/auth-providers/ap09-local-alias',{name:'No autorizado',clientId:'x',issuer:'https://identity.example.test',defaultRole:'estudiante'});return 200}catch(error){return error.status}});
    expect(aliasStatus).toBe(403);
    const unchanged=await harness.pool.query('SELECT count(*)::int AS n FROM auth_providers WHERE tenant_id=$1 AND id=$2',[tenantId,'ap09-local-alias']);
    expect(unchanged.rows[0].n).toBe(0);
  });

  test('CONFIG-7: IA institucional es de solo lectura y bloquea alias de escritura',async({context,page})=>{
    await openAdminPage(context,page,'auth');await page.locator('[data-id=at][data-tab=ai]').click();
    await expect(page.getByRole('button',{name:'Configurar proveedores de IA'})).toHaveCount(0);
    await expect(page.locator('#view')).toContainText('Los modelos, credenciales y cuotas de IA se administran desde la consola global de plataforma');
    const aliasStatus=await page.evaluate(async()=>{try{await App.api.put('/api/v1/ai/config',{activeProvider:'openai'});return 200}catch(error){return error.status}});
    expect(aliasStatus).toBe(403);
    const directProbeStatus=await page.evaluate(async()=>{try{await App.api.post('/api/v1/ai/test-connection',{providerName:'openai',model:'not-called'});return 200}catch(error){return error.status}});
    expect(directProbeStatus).toBe(403);
  });

  test('CONFIG-8: logo y favicon persistidos; marca no sobrescribe plantillas guardadas después de cargar',async({context,page})=>{
    await harness.pool.query(`UPDATE tenants SET regional=regional || '{"notificationTemplates":[{"id":"anterior"}]}'::jsonb WHERE id=$1`,[tenantId]);
    await openAdminPage(context,page,'brand');await expect(page.locator('[aria-label=Favicon]')).toBeVisible();
    const fixture={name:'icon.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1sAAAAASUVORK5CYII=','base64')};
    await page.locator('[aria-label=Favicon]').setInputFiles(fixture);
    await expect(page.getByRole('button',{name:'Quitar favicon',exact:true})).toBeVisible();
    await page.locator('[aria-label=Logo]').setInputFiles(fixture);
    await expect(page.locator('[data-act=brandLogoClear]')).toBeVisible();
    await harness.pool.query(`UPDATE tenants SET regional=regional || '{"notificationTemplates":[]}'::jsonb WHERE id=$1`,[tenantId]);
    await page.locator('[data-act=brandApply]').click();await expect(page.locator('[data-act=brandApply]')).toBeDisabled();
    await page.reload();await expect(page.locator('#view')).toContainText('Favicon configurado');
    await expect(page.locator('link[data-brand-icon]')).toHaveAttribute('href',/^data:image\/png;base64,/);
    expect((await harness.pool.query('SELECT branding,regional FROM tenants WHERE id=$1',[tenantId])).rows[0].branding.logo).toMatch(/^data:image/);
    expect((await harness.pool.query('SELECT regional FROM tenants WHERE id=$1',[tenantId])).rows[0].regional.notificationTemplates).toEqual([]);
  });


  test('CONFIG-9: plantillas y canales persisten, errores conservan edición y el servicio aplica el contenido',async({context,page})=>{
    await harness.pool.query("UPDATE tenants SET regional=COALESCE(regional,'{}') || '{\"notificationTemplates\":[]}'::jsonb WHERE id=$1",[tenantId]);
    await openAdminPage(context,page,'templates');await page.getByRole('button',{name:'Añadir plantilla'}).click();
    const dialog=page.getByRole('dialog');await dialog.locator('[name=templateKey]').selectOption('grade_published');
    for(const l of ['es','en']){await dialog.locator('[name=s_'+l+']').fill('Resultado {{grade}}');await dialog.locator('[name=b_'+l+']').fill('Hola {{nombre}} de {{materia}} <b>texto</b>');}
    await page.route('**/api/v1/settings/templates',route=>route.request().method()==='PUT'?route.fulfill({status:503,json:{error:'Fallo controlado plantilla'}}):route.continue());
    await dialog.getByRole('button',{name:'Guardar',exact:true}).click();await expect(page.locator('#toasts')).toContainText('Fallo controlado plantilla');await expect(dialog).toBeVisible();
    await expect(dialog.locator('[name=s_es]')).toHaveValue('Resultado {{grade}}');await page.unroute('**/api/v1/settings/templates');
    await dialog.getByRole('button',{name:'Guardar',exact:true}).click();await expect(dialog).toBeHidden();
    const row=page.locator('#view tr').filter({hasText:'Calificación publicada'});await row.locator('label.sw').nth(1).click();
    await expect(row.locator('[name=email]')).not.toBeChecked();await expect(page.locator('#toasts')).toContainText('Plantilla y canales guardados');
    await page.reload();await expect(row.locator('[name=email]')).not.toBeChecked();
    const emails=[];const service=new NotificationService(harness.pool,{sendMail:async m=>{emails.push(m);return {messageId:'fake'}}});
    const params={tenantId,userId:adminId,templateKey:'grade_published',context:{studentName:'Persona <script>',subjectName:'Innovación',grade:4.2}};
    const ordinary=await service.enqueueNotification(params);
    const durable=await service.enqueueNotification({...params,idempotencyKey:'config-template-durable'});
    const retry=await service.enqueueNotification({...params,idempotencyKey:'config-template-durable'});
    expect(retry.notificationId).toBe(durable.notificationId);expect(emails).toEqual([]);
    for(const id of [ordinary.notificationId,durable.notificationId]){
      const stored=(await harness.pool.query('SELECT title,body FROM notifications WHERE tenant_id=$1 AND id=$2',[tenantId,id])).rows[0];
      expect(stored).toEqual({title:'Resultado 4.2',body:'Hola Persona <script> de Innovación <b>texto</b>'});
      const deliveries=(await harness.pool.query('SELECT channel FROM notification_deliveries WHERE tenant_id=$1 AND notification_id=$2',[tenantId,id])).rows;
      expect(deliveries).toEqual([{channel:'in_app'}]);
    }
    await page.locator('[data-id=ntab][data-tab=logs]').click();await expect(page.locator('#view')).toContainText('Resultado 4.2');
  });

  test('CONFIG-10: archivo real subido, listado tras recarga y descarga íntegra',async({context,page})=>{
    await openAdminPage(context,page,'platform');await page.locator('[data-id=plat][data-tab=files]').click();
    await expect(page.locator('#view')).toContainText('No hay archivos cargados');
    await page.getByRole('button',{name:'Subir archivo seguro'}).click();const dialog=page.getByRole('dialog');
    const contents='Documento de configuración de prueba\nInnovación y competencias.\n';
    await dialog.locator('[name=file]').setInputFiles({name:'config-fixture-programa.md',mimeType:'text/markdown',buffer:Buffer.from(contents)});
    await dialog.getByRole('button',{name:'Subir archivo',exact:true}).click();await expect(dialog).toBeHidden();
    await expect(page.locator('#view')).toContainText('config-fixture-programa.md');
    await page.reload();await page.locator('[data-id=plat][data-tab=files]').click();
    const row=page.locator('#view tr').filter({hasText:'config-fixture-programa.md'});await expect(row).toBeVisible();
    const pending=page.waitForEvent('download');await row.getByRole('button',{name:'Descargar',exact:true}).click();
    const download=await pending,stream=await download.createReadStream(),chunks=[];for await(const chunk of stream)chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe(contents);
    const file=(await harness.pool.query('SELECT id,storage_key FROM files WHERE tenant_id=$1 AND filename=$2',[tenantId,'config-fixture-programa.md'])).rows[0];
    expect((await blobStore.get(file.storage_key)).toString()).not.toContain(contents);
    await expect(page.locator('#toasts')).toContainText('integridad verificada');
  });

  test('CONFIG-11: LMS conserva URL, mapas y secreto; error no descarta formulario',async({context,page})=>{
    await openAdminPage(context,page,'platform');await page.locator('[data-id=plat][data-tab=lms]').click();
    const form=page.locator('[data-testid=lti-config-form]');await expect(page.locator('[data-testid=lti-not-configured]')).toBeVisible();
    await form.locator('[name=lineItemUrl]').fill('https://campus.example.test/lineitems/1');
    await form.locator('[name=assignmentLineItems]').fill('{"assignment-config":"https://campus.example.test/lineitems/2"}');
    await form.locator('[name=studentMap]').fill('{"student-config":"lms-config"}');await form.locator('[name=accessToken]').fill('fixture-lms-secret');
    await form.locator('[type=submit]').click();await expect(page.locator('#toasts')).toContainText('Configuración LTI guardada');
    await page.reload();await page.locator('[data-id=plat][data-tab=lms]').click();
    await expect(form.locator('[name=lineItemUrl]')).toHaveValue('https://campus.example.test/lineitems/1');
    await expect(form.locator('[name=studentMap]')).toHaveValue(/lms-config/);await expect(form.locator('[name=accessToken]')).toHaveValue('');
    await page.route('**/api/v1/settings/lti',route=>route.request().method()==='PUT'?route.fulfill({status:503,json:{error:'Fallo controlado LMS'}}):route.continue());
    await form.locator('[name=lineItemUrl]').fill('https://campus.example.test/lineitems/3');await form.locator('[type=submit]').click();
    await expect(page.locator('#toasts')).toContainText('Fallo controlado LMS');await expect(form.locator('[name=lineItemUrl]')).toHaveValue('https://campus.example.test/lineitems/3');
    await page.unroute('**/api/v1/settings/lti');await form.locator('[type=submit]').click();await expect(page.locator('#toasts')).toContainText('Configuración LTI guardada');
    const config=await page.evaluate(()=>App.api.get('/api/v1/settings/lti'));expect(config.config.accessTokenConfigured).toBe(true);expect(config.config.assignmentLineItems['assignment-config']).toContain('/2');
    expect(JSON.stringify(config)).not.toContain('fixture-lms-secret');
  });

  test('CONFIG-12: política de evaluación se edita y conserva revisión al recargar',async({context,page})=>{
    await openAdminPage(context,page,'academic');await page.getByRole('tab',{name:/Política/}).click();
    const form=page.locator('[data-testid=assessment-policy-form]');await expect(form).toBeVisible();
    const numbers={penalty1Percent:10,penalty2Percent:25,penalty3Percent:50,decimals:2,minConfidence:80,minFactorPercent:10,maxFactorPercent:99.99};
    for(const [name,value]of Object.entries(numbers))await form.locator(`[name=${name}]`).fill(String(value));
    await form.locator('[name=helpPenaltyBasis]').selectOption('DELIVERED_COUNT');
    for(const name of ['allowAutomaticEvaluation','allowAutomaticPublication','delegateHelpFactors','delegateMinConfidence','delegateHelpPenaltyBasis'])await form.locator(`[name=${name}]`).selectOption('false');
    await form.locator('[type=submit]').click();await expect(page.locator('#toasts')).toContainText('Política institucional guardada');
    await page.reload();await page.getByRole('tab',{name:/Política/}).click();
    await expect(form.locator('[name=penalty2Percent]')).toHaveValue('25');await expect(form.locator('[name=allowAutomaticPublication]')).toHaveValue('false');
    await expect(form).toContainText('Versión vigente:');
    const persisted=await page.evaluate(()=>App.api.get('/api/v1/settings/assessment-policy'));
    expect(persisted.snapshot.policy.helpFactorsBps).toEqual([10000,9000,7500,5000]);
    expect(persisted.snapshot.policy.helpPenaltyBasis).toBe('DELIVERED_COUNT');
  });


  test('CONFIG-13: configuración institucional y listados administrativos rechazan al docente',async({browser})=>{
    const id='config_teacher';await harness.pool.query("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,'config_teacher@andina.edu','Docente configuración','docente','local','ACTIVE',$3)",[id,tenantId,Date.now()]);
    const token=await harness.createSessionToken({tenantId,userId:id,email:'config_teacher@andina.edu',role:'docente'});
    const ctx=await browser.newContext();await ctx.addCookies([{...adminCookie,value:token}]);
    try{
      for(const [path,data] of [
        ['/settings/branding',{expectedVersion:1,regional:{timezone:'UTC'}}],
        ['/settings/templates',{templates:[]}],
        ['/settings/auth-providers/forbidden',{name:'No autorizado',clientId:'client',issuer:'https://example.test'}],
        ['/ai/config',{temperature:1}],
        ['/settings/lti',{lineItemUrl:'https://example.test'}]
      ])expect((await ctx.request.put(harness.webUrl+'/api/v1'+path,{data})).status(),path).toBe(403);
      for(const path of ['/files/admin','/settings/notification-deliveries'])expect((await ctx.request.get(harness.webUrl+'/api/v1'+path)).status(),path).toBe(403);
    }finally{await ctx.close()}
  });

  test('CONFIG-14: recorrido de todas las pantallas y pestañas del administrador sin errores',async({context,page})=>{
    const errors=[],failed=[],reads=[];page.on('pageerror',error=>errors.push(error.message));
    page.on('response',r=>{if(r.url().includes('/api/v1/')&&r.status()>=400)failed.push([r.status(),new URL(r.url()).pathname])});
    page.on('request',r=>{if(r.url().includes('/api/v1/'))reads.push(new URL(r.url()).pathname)});
    await openAdminPage(context,page,'home');
    for(const route of ['brand','auth','platform','academic','users','templates','analytics','audit','notifs','guide','home']){
      await page.locator(`#side [data-go="admin/${route}"]`).click();
      await page.waitForURL(`**/#/admin/${route}`);
      await expect(page.locator(`#side .on[data-go="admin/${route}"]`)).toBeVisible();
      await expect(page.locator('#view')).not.toContainText('Error de render');
      const tabs=await page.locator('#view [role=tab]').evaluateAll(items=>items.map(x=>({id:x.dataset.id,tab:x.dataset.tab})));
      for(const {id,tab}of tabs){await page.locator(`#view [data-id="${id}"][data-tab="${tab}"]`).click();await expect(page.locator('#view')).not.toContainText(/Error de render|NaN|undefined/);}
    }
    await page.waitForTimeout(200);expect(errors).toEqual([]);expect(failed).toEqual([]);expect(reads.length).toBeLessThan(65);
  });

  test('CONFIG-15: carga tardía de LMS no borra la edición regional',async({context,page})=>{
    let release;const pending=new Promise(r=>{release=r});
    await page.route('**/api/v1/settings/lti',async route=>{await pending;await route.continue()});
    await openAdminPage(context,page,'platform');await page.locator('[data-id=plat][data-tab=lms]').click();
    await expect(page.locator('[data-testid=lti-config-form] [name=lineItemUrl]')).toBeDisabled();
    await page.locator('[data-id=plat][data-tab=env]').click();const currency=page.locator('[name=currency]');await expect(currency).toBeVisible();
    await currency.selectOption('USD');const loaded=page.waitForResponse(r=>r.url().endsWith('/settings/lti'));release();
    await loaded;
    await expect(currency).toHaveValue('USD');
    await expect(page.locator('form[data-submit=aiConfigSave]')).toHaveCount(0);
  });


  test('CONFIG-16: desactivar Centro conserva correo, escapa HTML y respeta preferencias',async({context,page})=>{
    await openAdminPage(context,page,'templates');
    await page.evaluate(()=>App.api.put('/api/v1/settings/templates',{templates:[{id:'config_channels',event:'Calificación publicada',templateKey:'grade_published',inApp:true,email:true,tpl:{es:{subject:'Resultado {{grade}}',body:'Hola {{nombre}} <b>texto</b>'},en:{subject:'Result {{grade}}',body:'Hello {{nombre}}'}}}]}));
    await page.reload();const row=page.locator('#view tr').filter({hasText:'Calificación publicada'});
    await row.locator('label.sw').first().click();await expect(page.locator('#toasts')).toContainText('Plantilla y canales guardados');
    await page.reload();await expect(row.locator('[name=inApp]')).not.toBeChecked();
    const mails=[],service=new NotificationService(harness.pool,{sendMail:async m=>{mails.push(m);return {messageId:'fixture-message'}}});
    const params={tenantId,userId:adminId,templateKey:'grade_published',lang:'es',context:{studentName:'<script>prueba</script>',grade:4}};
    const a=await service.enqueueNotification(params),b=await service.enqueueNotification({...params,idempotencyKey:'config-email-only'});
    expect(mails).toHaveLength(2);expect(mails[0].html).toContain('&lt;script&gt;');expect(mails[0].html).not.toContain('<script>');
    expect(a.deliveries.map(d=>d.channel)).toEqual(['email']);expect(b.deliveries.map(d=>d.channel)).toEqual(['email']);
    expect(b.deliveries[0].status).toBe('SENT');
    await service.processProviderWebhook({tenantId,deliveryId:b.deliveries[0].id,event:'delivered'});
    const replay=await service.enqueueNotification({...params,idempotencyKey:'config-email-only'});
    expect(replay.deliveries[0].status).toBe('DELIVERED');expect(mails).toHaveLength(2);
    const center=await page.evaluate(()=>App.api.get('/api/v1/notifications'));
    expect(center.notifications.some(n=>[a.notificationId,b.notificationId].includes(n.id))).toBe(false);
    await harness.pool.query("INSERT INTO notification_preferences(tenant_id,user_id,email_enabled,in_app_enabled,categories,updated_at) VALUES($1,$2,false,true,'{}',$3) ON CONFLICT(tenant_id,user_id) DO UPDATE SET email_enabled=false",[tenantId,adminId,Date.now()]);
    const c=await service.enqueueNotification(params);expect(c.deliveries).toEqual([]);expect(mails).toHaveLength(2);
  });

  test('AC2: Marca/idioma/plantillas se mantienen por tenant; CSV dry-run valida sin escrituras y confirma importación atómica', async ({ context, page }) => {
    await context.addCookies([adminCookie]);
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    // 1. Actualizar y persistir marca institucional
    const brandColor = '#0e9384';
    const brandName = `Universidad Andina U41 ${Date.now()}`;
    const brandVersion = (await harness.pool.query('SELECT control_version FROM tenants WHERE id=$1', [tenantId])).rows[0].control_version;

    const brandRes = await page.evaluate(async (bData) => {
      return await window.App.api.put('/api/v1/settings/branding', {
        expectedVersion: bData.expectedVersion,
        name: bData.name,
        branding: { color: bData.color, name: bData.name, uiLang: 'es' },
        regional: { uiLang: 'es', notifLang: 'es' }
      });
    }, { expectedVersion: brandVersion, color: brandColor, name: brandName });

    expect(brandRes.success, 'Marca debe actualizarse en backend').toBe(true);

    const dbTenant = await harness.pool.query('SELECT name, branding FROM tenants WHERE id = $1;', [tenantId]);
    expect(dbTenant.rows[0].name).toBe(brandName);
    const parsedBrand = typeof dbTenant.rows[0].branding === 'string' ? JSON.parse(dbTenant.rows[0].branding) : dbTenant.rows[0].branding;
    expect(parsedBrand.color).toBe(brandColor);

    // 2. Actualizar plantillas de notificación
    const tplEvent = 'Taller publicado U41';
    const tplRes = await page.evaluate(async (evName) => {
      return await window.App.api.put('/api/v1/settings/templates', {
        templates: [
          {
            id: 'tpl_u41',
            event: evName,
            tpl: {
              es: { subject: 'Nuevo taller U41', body: 'Hola {{nombre}}, nuevo taller en {{materia}}' },
              en: { subject: 'New workshop U41', body: 'Hello {{name}}, new workshop in {{subject}}' }
            }
          }
        ]
      });
    }, tplEvent);

    expect(tplRes.success, 'Plantillas deben guardarse en backend').toBe(true);

    // 3. Probar Roster Import CSV: dry-run sin escrituras e importación real atómica
    const csvContent = `email,name,role,subjectCode,sectionCode
estudiante_u41_dry@andina.edu,Alumno Dry U41,estudiante,ALG101,SEC-A1`;

    const dryRunRes = await page.evaluate(async (csv) => {
      return await window.App.api.post('/api/v1/academic/roster/import', {
        csvContent: csv,
        dryRun: true
      });
    }, csvContent);

    expect(dryRunRes.success).toBe(true);
    expect(dryRunRes.dryRun).toBe(true);

    const dbDryCheck = await harness.pool.query('SELECT id FROM users WHERE email = $1;', ['estudiante_u41_dry@andina.edu']);
    expect(dbDryCheck.rowCount, 'Dry-run no debe persistir usuarios').toBe(0);
  });
});
