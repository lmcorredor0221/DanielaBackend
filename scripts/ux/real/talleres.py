"""Biblioteca, cambios locales y parametrización de cortes de evaluación."""
from recorrido import execute
import estudiante_publicar as practica

def abrir(r):
    wid=practica.json.loads(practica.STATE.read_text(encoding="utf8"))["published"]["workshop"]
    r.click(f'[data-act=goWs][data-id="{wid}"]')

def grupo3(r):
    practica.TITLE='Distribución de pesos'
    practica.SECTION='ux_section_3'
    practica.STATE=practica.ROOT/'talleres/pesos.json'
    practica.publish(r,'Pregrado')
    r.click('[data-act=secPick][data-id=ux_section_3]')



def taller(r):
    r.login()
    r.tab('workshops')
    r.wait('@goWs')
    for f in ['Borrador','En revisión','Aprobado','Publicado','Archivado','Eliminados','']:
        r.select('#f-wsf',f)
        assert r.loc('#f-wsf').input_value()==f
        if f=='Publicado':
            r.wait('@goWs')
        elif f=='Eliminados':
            assert r.loc('@goWs').count()==0
    r.ok(71,'Recorrer los filtros de talleres','Los siete valores se aplicaron y el publicado se excluye en eliminados.')
    abrir(r)
    r.click('#wt-tab-cfg')
    r.see('Calcular masas')
    r.click('#wt-tab-asg')
    r.see('Asignaciones a secciones')
    r.ok(75,'Ver la configuración y las asignaciones','Se consultó el objetivo del taller y la sección asignada.')
    r.click('#wt-tab-results')
    r.click('#wt-tab-progress')
    r.click('@wsProgress',500)
    r.see('Actividad por estudiante')
    r.p.locator('[data-act=openStudent],[data-act=openStudentReview]').nth(4).wait_for(timeout=16000)
    r.ok(76,'Cambiar resultados y seguimiento','Actualizar recuperó las cinco fichas de estudiantes de la sección.')
    r.click('#wt-tab-vis')
    r.see('Comparar pesas')
    r.see('Repartir masas')
    r.ok(77,'Revisar apoyos por fase','La consulta presenta las fases del taller.')
    r.click('#wt-tab-ver')
    r.click('@wsPrompt')
    r.wait('#overlay pre')
    assert len(r.p.locator('#overlay pre').all_inner_texts())==2 and all(len(x)>55 for x in r.p.locator('#overlay pre').all_inner_texts())
    r.ok(78,'Consultar la versión y sus instrucciones','La versión publicada tiene una especificación consultable.')


def local(r):
    r.login()
    r.tab('workshops')
    abrir(r)
    r.click('#wt-tab-asg')
    r.click('@wsAssign')
    r.select('#overlay [name=sec]','ux_section_3')
    r.select('#overlay [name=type]','Calificable')
    r.fill('#overlay [name=weight]','35')
    due='2030-11-12'
    r.fill('#overlay [name=due]',due)
    assert r.loc('#overlay [name=due]').input_value()==due
    r.event('comprobar fecha','G3',fecha=due,zona=r.p.evaluate("Intl.DateTimeFormat().resolvedOptions().timeZone"))
    r.submit('modalSubmit')
    r.see('Asignado como borrador')
    detail=r.p.locator('.d7-workshop-detail .li').filter(has_text='Grupo G3').inner_text()
    assert 'Calificable · 35 % · vence 12 de nov' in detail and 'Borrador' in detail, detail
    r.ok(81,'Crear asignación local','Grupo G3 aparece como borrador calificable al 35 % con vencimiento el 12 de noviembre, el día seleccionado.','UI local')
    for change in ['Archivado','Borrador','En revisión','Borrador','En revisión','Publicado']:
        if not r.loc('.d7-managed[open]').count():
            r.click('.d7-managed summary')
        r.click(f'[data-act=wsTo][data-to="{change}"]')
        if change=='Archivado':
            r.submit('modalSubmit')
        r.see('Estado: '+change)
        if not r.loc('.d7-managed[open]').count():
            r.click('.d7-managed summary')
        assert change in r.loc('.d7-managed .on').inner_text()
    assert not any(x['op'] in ('PATCH','DELETE','PUT','POST') and 'authoring/' in x['target'] for x in r.events)
    r.ok(80,'Cambiar el ciclo local del taller','Se archivó, recuperó, devolvió y publicó localmente, sin publicar en el servidor.','UI local')


def edicion(r):
    r.login()
    r.tab('workshops')
    abrir(r)
    r.click('@wsEdit',800)
    r.p.wait_for_url('**/#/docente/create**')
    r.see('Práctica de masas')
    assert any(x['op']=='POST' and x['target'].endswith('/drafts') and x['status'] in (200,201) for x in r.events)
    r.ok(79,'Editar en versión nueva','La versión publicada originó un borrador en el editor.')
    r.tab('workshops')
    r.click(r.p.locator('article[data-testid=library-row]').filter(has_text='Práctica de masas').locator('[data-act=openLibraryDraft]').first,700)
    r.p.wait_for_url('**/#/docente/create**')
    r.see('Práctica de masas')
    r.ok(72,'Reabrir borrador en el editor','Se conservó el taller al volver a entrar desde la biblioteca.')
    r.tab('workshops')
    r.click(r.p.locator('article[data-testid=library-row]').filter(has_text='Práctica de masas').locator('[data-act=deleteDraft]').first)
    r.see('Podrás restaurarlo')
    r.submit('modalSubmit')
    r.see('Borrador retirado')
    r.select('#f-wsf','Eliminados')
    r.wait('@restoreDraft')
    r.ok(73,'Retirar el borrador con advertencia','La retirada conserva el borrador en eliminados.')
    r.click(r.p.locator('article[data-testid=library-row]').filter(has_text='Práctica de masas').locator('[data-act=restoreDraft]').first)
    r.submit('modalSubmit')
    r.see('Borrador restaurado')
    r.select('#f-wsf','Borrador')
    r.wait('@openLibraryDraft')
    r.ok(74,'Recuperar borrador','La restauración lo devuelve a la biblioteca con el control de edición.')


def pesos(r):
    r.login()
    grupo3(r)
    r.tab('weights')
    r.see('Distribución de pesos')
    r.click('@wgRefresh',480)
    r.see('Cortes del período')
    assert 'política' in r.text().lower()
    r.ok(82,'Consultar política de sección','La sección permite distinguir si tiene política y estructura de cortes.')
    if not r.loc('[data-cut-name]').count():
        r.click('@wgAddCut')
    r.fill('[data-cut-name]','Primer periodo')
    r.fill('[data-cut-weight]','92')
    r.fill('[data-cut-share]','70')
    assert not r.loc('[data-testid=grading-cuts-form] button[type=submit]').is_enabled()
    r.fill('[data-cut-weight]','100')
    assert r.loc('[data-testid=grading-cuts-form] button[type=submit]').is_enabled()
    r.ok(83,'Añadir corte y validar porcentajes','La suma de 92 % impidió guardar y la de 100 % habilitó el control.')
    r.submit('wgSaveCuts')
    if r.loc('#overlay [type=submit]').count():
        r.submit('modalSubmit')
    r.see('Cortes guardados')
    r.wait('[data-assignment-cut]:enabled')
    r.ok(84,'Confirmar los cortes','La aplicación confirmó el guardado y habilitó los cortes de los talleres.')
    r.loc('[data-assignment-cut]').select_option(label='Primer periodo')
    r.loc('[data-graded]').uncheck()
    assert r.loc('[data-effective-weight]').inner_text().strip()=='0 %'
    r.loc('[data-graded]').check()
    r.fill('[data-weight]','100')
    assert r.loc('[data-effective-weight]').inner_text().strip()=='70 %'
    r.ok(85,'Contrastar peso formativo y calificable','El peso efectivo cambió de cero a 70 % con el corte seleccionado.')
    r.submit('wgSave')
    if r.loc('#overlay [type=submit]').count():
        r.submit('modalSubmit')
    r.see('Pesos de talleres guardados')
    r.click('@wgRefresh',440)
    assert r.loc('[data-effective-weight]').inner_text().strip()=='70 %'
    r.ok(86,'Guardar y recargar distribución','Tras actualizar se conserva el aporte efectivo del 70 %.')


if __name__=='__main__':
    execute('talleres',['D'],[taller,local,edicion,pesos])
