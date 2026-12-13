import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';

test.describe('Agrupación académica por institución', () => {
  let harness, school, university;
  const api = '/api/v1/settings/branding';
  const fifth = 'Quinto de primaria', sixth = 'Sexto de secundaria';
  const tenant = 'inst_grade_test';
  const auth = token => ({Authorization: 'Bearer ' + token});
  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    school = await harness.createTokens(tenant);
    university = await harness.createTokens('inst_faculty_test');
  });
  test.afterAll(async () => { if (harness) await harness.stop(); });

  async function open(page, token, route) {
    await page.context().clearCookies();
    await page.context().addCookies([{name:'at', value:token, url:harness.webUrl, httpOnly:true, sameSite:'Lax'}]);
    await page.goto(harness.webUrl + '/#/admin/' + route);
    await page.reload();
    await expect(page.locator('#side [data-go="admin/'+route+'"]')).toBeVisible();
    const explore = page.getByRole('button',{name:/explorar por mi cuenta/i});
    if (await explore.isVisible()) await explore.click();
  }

  test('Guarda la preferencia por tenant y protege lecturas y escrituras', async ({request}) => {
    const url = harness.apiUrl + api;
    const get = async token => (await (await request.get(url,{headers:auth(token)})).json()).settings;
    const initial = await get(school.admin);
    const put = (token, value) => request.put(url,{headers:auth(token),data:{
      expectedVersion:initial.controlVersion,branding:{academicGrouping:value,internalOnly:'private'}
    }});
    for (const token of [school.docente,school.estudiante]) expect((await put(token,'GRADE')).status()).toBe(403);
    for (const value of ['invalid',null,42]) expect((await put(school.admin,value)).status()).toBe(422);
    expect((await put(school.admin,'GRADE')).status()).toBe(200);
    expect((await put(school.admin,'FACULTY')).status()).toBe(409);
    for (const token of [school.docente,school.estudiante]) {
      const settings = await get(token);
      expect(settings.branding.academicGrouping).toBe('GRADE');
      expect(settings.branding.internalOnly).toBeUndefined();
    }
    expect((await get(university.admin)).branding.academicGrouping).toBeUndefined();
  });

  test('Grados, filtro, nivel de los talleres y regreso a la universidad', async ({page},info) => {
    test.setTimeout(100000);
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    const setup = {color:'#315ee8',langs:['es','en'],uiLang:'es',workshopLang:'es'};
    await harness.pool.query('UPDATE tenants SET branding=$1 WHERE id=$2',[JSON.stringify(setup),tenant]);
    await open(page,school.admin,'brand');
    const grouping=page.locator('[name="academicGrouping"]');
    await expect(grouping).toHaveValue('FACULTY');
    await grouping.selectOption('GRADE');
    await page.locator('[data-act="brandDiscard"]').click();
    await expect(grouping).toHaveValue('FACULTY');
    await grouping.selectOption('GRADE');
    await page.route('**/api/v1/settings/branding',route=>route.fulfill({status:503,json:{error:'Guardado de prueba rechazado'}}),{times:1});
    await page.locator('[data-act="brandApply"]').click();
    await expect(page.getByText(/Error al persistir marca/).first()).toBeVisible();
    expect(await page.evaluate(()=>App.S().brand.academicGrouping)).toBe('FACULTY');
    await expect(grouping).toHaveValue('GRADE');
    const saved=page.waitForResponse(r=>r.url().endsWith(api)&&r.request().method()==='PUT');
    await page.locator('[data-act="brandApply"]').click();
    expect((await saved).status()).toBe(200);
    await page.reload();
    await expect(grouping).toHaveValue('GRADE');
    const stored=await harness.pool.query('SELECT branding FROM tenants WHERE id=$1',[tenant]);
    expect(stored.rows[0].branding).toMatchObject({...setup,academicGrouping:'GRADE'});
    if(stored.rows[0].branding.workshopLanguages) {
      expect(stored.rows[0].branding.workshopLanguages.slice().sort()).toEqual(['en','es','fr','pt']);
    }
    const button=(root,name)=>root.getByRole('button',{name,exact:true});
    const dialog=page.getByRole('dialog');
    const row=name=>page.locator('#view tbody tr').filter({hasText:name});
    const submit=async()=>{await button(dialog,'Guardar').click();await expect(dialog).toBeHidden();};
    const tab=async id=>page.locator('#ac-tab-'+id).click();
    await page.locator('#side [data-go="admin/academic"]').click();
    await tab('fac');
    await expect(page.locator('#ac-tab-fac')).toContainText('Grados');
    const grades={};
    const long='Séptimo de educación básica con énfasis en ciencias y formación integral para la ciudadanía y los estudios ambientales';
    for (const [code,name] of [['G05',fifth],['G06',sixth],['G07',long]]) {
      await button(page,'Nuevo grado').click();
      await dialog.locator('[name=code]').fill(code);
      await dialog.locator('[name=name]').fill(name);
      await submit();
      await expect(row(name)).toHaveCount(1);
      grades[name]=await row(name).locator('[data-act=facEdit]').getAttribute('data-id');
    }
    const subject=async(code,name,level)=>{
      await button(page,'Nueva asignatura').click();
      await expect(dialog.locator('[name=facultyId]')).toHaveValue(grades[level]);
      await expect(dialog.locator('[name=gradeLevel]')).toHaveValue(level);
      await dialog.locator('[name=code]').fill(code);
      await dialog.locator('[name=name]').fill(name);
      await submit();
      await expect(row(code)).toHaveCount(1);
    };
    let subjectReads=0;
    page.on('request',r=>{if(r.method()==='GET'&&r.url().endsWith('/academic/subjects'))subjectReads++});
    const visit=async grade=>{await tab('fac');await button(row(grade),'Ver asignaturas').click();};
    await visit(fifth);
    await expect(page.getByText('Sin asignaturas',{exact:true})).toBeVisible();
    await subject('GM05','Matemáticas',fifth);
    await subject('GL05','Lengua',fifth);
    await subject('GC05','Ciencias',fifth);
    await visit(sixth);
    await subject('GM06','Matemáticas',sixth);
    await subject('GL06','Lengua',sixth);
    await tab('fac');
    await expect(row(fifth).locator('td').nth(1)).toHaveText('3');
    await expect(row(sixth).locator('td').nth(1)).toHaveText('2');
    await expect(page.locator('#toasts .toast')).toHaveCount(0,{timeout:10000});
    await page.setViewportSize({width:1440,height:940});
    await page.screenshot({path:info.outputPath('grados.png')});
    const beforeReads=subjectReads;
    await button(row(fifth),'Ver asignaturas').click();
    await expect(page.locator('#view tbody tr')).toHaveCount(3);
    await expect(row('GM06')).toHaveCount(0);
    expect(subjectReads-beforeReads).toBeLessThanOrEqual(1);
    await subject('GI05','Inglés',fifth);
    await expect(page.locator('#ac-tab-sub')).toContainText('6');
    await expect(page.locator('#view tbody tr')).toHaveCount(4);
    await button(page,'Ver todos los grados').click();
    await expect(page.locator('#view tbody tr')).toHaveCount(6);
    const storedLevels=async()=>Object.fromEntries((await harness.pool.query(
      'SELECT code,grade_level FROM subjects WHERE tenant_id=$1',[tenant])).rows.map(r=>[r.code,r.grade_level]));
    expect(await storedLevels()).toMatchObject({GM05:fifth,GM06:sixth});
    await row('GI05').locator('[data-act=subEdit]').click();
    await dialog.locator('[name=facultyId]').selectOption(grades[sixth]);
    await expect(dialog.locator('[name=gradeLevel]')).toHaveValue(sixth);
    await expect(dialog.locator('[name=confirmLevel]')).toBeVisible();
    await button(dialog,'Cancelar').click();
    expect((await storedLevels()).GI05).toBe(fifth);
    await row('GI05').locator('[data-act=subEdit]').click();
    await dialog.locator('[name=facultyId]').selectOption(grades[sixth]);
    await dialog.locator('[name=confirmLevel]').check();
    await submit();
    expect((await storedLevels()).GI05).toBe(sixth);
    await visit(long);
    await button(page,'Nueva asignatura').click();
    await expect(dialog.locator('[name=gradeLevel]')).toBeEditable();
    await expect(dialog.locator('[name=gradeLevel]')).toHaveValue('');
    await dialog.locator('[name=code]').fill('GM07');
    await dialog.locator('[name=name]').fill('Matemáticas');
    await dialog.locator('[name=gradeLevel]').fill('Séptimo');
    await submit();
    await tab('fac');
    await row(long).locator('[data-act=facEdit]').click();
    await dialog.locator('[name=name]').fill('Séptimo de secundaria');
    await submit();
    await visit('Séptimo de secundaria');
    await row('GM07').locator('[data-act=subEdit]').click();
    await expect(dialog.locator('[name=gradeLevel]')).toHaveValue('Séptimo');
    await dialog.locator('[name=name]').fill('Matemáticas aplicadas');
    await submit();
    expect((await storedLevels()).GM07).toBe('Séptimo');
    // A renamed legacy subject must not inherit a level simply because the institution changed mode.
    await harness.pool.query("UPDATE subjects SET grade_level=NULL WHERE tenant_id=$1 AND code='GL05'",[tenant]);
    await page.reload();
    await tab('fac');
    await button(row(fifth),'Ver asignaturas').click();
    await row('GL05').locator('[data-act=subEdit]').click();
    await expect(dialog.locator('[name=gradeLevel]')).toHaveValue('');
    await dialog.locator('[name=name]').fill('Lengua y literatura');
    await submit();
    expect((await storedLevels()).GL05).toBeNull();
    await page.evaluate(()=>{App.S().lang='en';App.refresh()});
    await expect(button(page,'View all grades')).toBeVisible();
    await expect(page.locator('#ac-tab-fac')).toContainText('Grades');
    await open(page,university.admin,'academic');
    await tab('fac');
    await expect(button(page,'Nueva facultad')).toBeVisible();
    await tab('sub');
    await expect(row('GM07')).toHaveCount(0);
    await button(page,'Nueva materia').click();
    await expect(dialog.locator('[name=gradeLevel]')).toBeEditable();
    await expect(dialog.locator('[name=gradeLevel]')).toHaveValue('');
    await page.screenshot({path:info.outputPath('universidad.png')});
    await button(dialog,'Cancelar').click();

    // Exercise the actual teacher catalog and the V2 editor without an AI request.
    const subjects=(await harness.pool.query(
      "SELECT id,code FROM subjects WHERE tenant_id=$1 AND code IN ('GM05','GM06') ORDER BY code",[tenant])).rows;
    const now=Date.now(),period='academic_grade_period';
    await harness.pool.query('INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$3,true,$4,$5)',
      [period,tenant,'Año de prueba',now,now+86400000]);
    for(const {id,code} of subjects){
      await harness.pool.query(`INSERT INTO class_sections
        (id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count)
        VALUES($1,$2,$3,'A',$4,'{}',$5,30,0)`,['sec_'+code,tenant,id,period,'u_docente_'+tenant]);
    }
    await page.context().clearCookies();
    await page.context().addCookies([{name:'at',value:school.docente,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}]);
    await page.goto(harness.webUrl+'/#/docente/sections');
    await page.reload();
    const cards=page.getByTestId('teacher-section');
    await expect(cards).toHaveCount(2);
    const explore=page.getByRole('button',{name:/explorar por mi cuenta/i});
    if(await explore.isVisible())await explore.click();
    for(const level of [fifth,sixth])await expect(cards.filter({hasText:level})).toHaveCount(1);
    await cards.filter({hasText:fifth}).getByRole('button').click();
    const curricula=[];
    page.on('response',res=>{if(res.status()===200&&res.url().includes('/curriculum?'))curricula.push(new URL(res.url()).pathname)});
    await page.locator('#side [data-go="docente/pedagogy"]').click();
    const select=page.locator('#ctx-sec');
    for(const [index,{id,code}] of subjects.entries()){
      const sectionId='sec_'+code,level=[fifth,sixth][index];
      if(index)await select.selectOption(sectionId);
      await expect(select).toHaveValue(sectionId);
      await expect(select.locator('option:checked')).toContainText(level);
      await expect.poll(()=>curricula).toContain('/api/v1/academic/subjects/'+id+'/curriculum');
      const context=await page.evaluate(async()=>{
        const state=App.S(), previous=state.creator;
        try {
          const curriculum={competencyIds:['a'],conceptIds:['b'],learningObjectiveIds:['c'],criterionIds:['d']};
          state.creator={sectionId:App.q.sectionOfTeacher().id,cfg:{responsePolicy:{version:2},phases:[{items:[{maxPoints:1,curriculum}]}]}};
          await App.acts.grEnable();
          return state.creator.cfg.academicContext;
        }finally{state.creator=previous;App.ui.f.crDirty=false;App.refresh()}
      });
      expect(context).toMatchObject({subjectId:id,gradeLevel:level});
    }
    expect(errors).toEqual([]);
  });
});
