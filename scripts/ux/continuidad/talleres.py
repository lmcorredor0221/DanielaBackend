"""Biblioteca, cambios locales y parametrización de cortes de evaluación."""
from recorrido import execute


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
    r.click('@goWs')
    r.click('#wt-tab-cfg')
    r.see('Resolver ecuaciones')
    r.click('#wt-tab-asg')
    r.see('Asignaciones a secciones')
    r.ok(75,'Ver la configuración y las asignaciones','Se consultó el objetivo del taller y la sección asignada.')
    r.click('#wt-tab-results')
    r.click('#wt-tab-progress')
    r.click('@wsProgress',500)
    r.see('Actividad por estudiante')
    assert r.p.locator('[data-act=openStudent]').count()>=3
    r.ok(76,'Cambiar resultados y seguimiento','Actualizar recuperó las tres fichas de estudiantes de la sección.')
    r.click('#wt-tab-vis')
    r.see('Despeje')
    r.see('Comprobación')
    r.ok(77,'Revisar apoyos por fase','La consulta presenta las dos fases del taller.')
    r.click('#wt-tab-ver')
    r.click('@wsPrompt')
    r.wait('#overlay pre')
    assert r.p.locator('#overlay pre').all_inner_texts()==['Tutor prompt','Evaluator prompt']
    r.ok(78,'Consultar la versión y sus instrucciones','La versión publicada tiene una especificación consultable.')


def local(r):
    r.login()
    r.tab('workshops')
    r.click('@goWs')
    r.click('#wt-tab-asg')
    r.click('@wsAssign')
    r.select('#overlay [name=sec]','ux_section_3')
    r.select('#overlay [name=type]','Calificable')
    r.fill('#overlay [name=weight]','35')
    r.fill('#overlay [name=due]','2030-11-12')
    r.submit('modalSubmit')
    r.see('Asignado como borrador')
    assert 'G3' in r.text() and '35' in r.text()
    r.ok(81,'Crear asignación local','G3 aparece con peso de 35 % como borrador local.','UI local')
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
    r.click('@goWs')
    r.click('@wsEdit',800)
    r.p.wait_for_url('**/#/docente/create**')
    r.see('Ecuaciones')
    assert any(x['op']=='POST' and x['target'].endswith('/drafts') and x['status'] in (200,201) for x in r.events)
    r.ok(79,'Editar en versión nueva','La versión publicada originó un borrador en el editor.')
    r.tab('workshops')
    r.click('@openLibraryDraft',700)
    r.p.wait_for_url('**/#/docente/create**')
    r.see('Ecuaciones')
    r.ok(72,'Reabrir borrador en el editor','Se conservó el taller al volver a entrar desde la biblioteca.')
    r.tab('workshops')
    r.click('@deleteDraft')
    r.see('Podrás restaurarlo')
    r.submit('modalSubmit')
    r.see('Borrador retirado')
    r.select('#f-wsf','Eliminados')
    r.wait('@restoreDraft')
    r.ok(73,'Retirar el borrador con advertencia','La retirada conserva el borrador en eliminados.')
    r.click('@restoreDraft')
    r.submit('modalSubmit')
    r.see('Borrador restaurado')
    r.select('#f-wsf','Borrador')
    r.wait('@openLibraryDraft')
    r.ok(74,'Recuperar borrador','La restauración lo devuelve a la biblioteca con el control de edición.')


def pesos(r):
    r.login()
    r.tab('weights')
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
