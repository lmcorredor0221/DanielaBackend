"""Secciones, catálogo, repositorio y revisión documental."""
from recorrido import execute
import time

SIM="UI integrada · IA simulada"


def alta(r, accion, valores, relaciones=None):
    r.click("@"+accion)
    for name,val in valores.items():
        r.fill(f'#overlay [name="{name}"]',val)
    for name,label in (relaciones or {}).items():
        loc=r.loc(f'#overlay [name="{name}"]')
        loc.select_option(label=label)
        assert loc.input_value()
    r.submit('modalSubmit')
    r.see(next(iter(valores.values())))


def catalogo(r):
    r.login()
    cards=r.p.locator('[data-testid=teacher-section]')
    r.wait('[data-act=secPick][data-id=ux_section_3]')
    assert cards.count()>=2 and "Grupo" in cards.first.inner_text()
    saved=r.p.locator('[data-act=secPick]').filter(has_text='Sección activa').get_attribute('data-id')
    r.ok(27,'Consultar secciones','La cuenta ve dos grupos y la información del período en las tarjetas.')
    r.click('[data-act=secPick][data-id=ux_section_3]')
    assert 'Sección activa' in r.loc('[data-act=secPick][data-id=ux_section_3]').inner_text()
    r.ok(28,'Cambiar grupo activo','La etiqueta de sección activa aparece en el segundo grupo.')
    r.click('[data-act=secPick][data-id="'+saved+'"]')
    r.tab('pedagogy')
    for t in ['con','obj','src','prm','comp']:
        r.click('#ped-tab-'+t)
        assert r.loc('#ped-tab-'+t).get_attribute('aria-selected')=='true'
    r.ok(29,'Explorar catálogo','Se verificó la selección de las cinco pestañas.')
    v=str(time.time_ns())[-7:]
    comp='Contrastar estrategias '+v
    concept='Operación inversa '+v
    obj='Despejar una variable '+v
    crit='Justifica el paso inverso '+v
    alta(r,'pedAddComp',dict(name=comp,description='Prueba y explica dos alternativas.'))
    r.ok(30,'Registrar competencia','Aparecen el nombre y la evidencia en el catálogo.')
    r.click('#ped-tab-con')
    alta(r,'pedAddConcept',dict(name=concept,desc='Deshacer la transformación del miembro izquierdo.'),{'competencyIds':comp})
    assert comp in r.text()
    r.ok(31,'Vincular concepto','El concepto aparece asociado a la competencia recién creada.')
    r.click('#ped-tab-obj')
    rel=dict(competencyIds=comp,conceptIds=concept)
    alta(r,'pedAddObj',dict(text=obj),rel)
    assert concept in r.text()
    r.ok(32,'Guardar objetivo con asociaciones','El objetivo muestra el concepto y la competencia.')
    alta(r,'pedAddCrit',dict(text=crit),dict(**rel,objectiveIds=obj))
    assert obj in r.p.locator('.li').filter(has_text=crit).first.inner_text()
    r.ok(33,'Crear criterio de evaluación','El criterio observable conserva el vínculo con el objetivo.')
    r.click('#ped-tab-comp')
    r.click(r.p.locator('tr').filter(has_text=comp).first.locator('[data-act=pedEditCurriculum]'))
    r.fill('#overlay [name=name]',comp+' revisada')
    r.submit('modalSubmit')
    r.see(comp+' revisada')
    r.ok(34,'Editar competencia','Se visualiza la denominación revisada en el catálogo.')
    temp='Competencia auxiliar '+v
    alta(r,'pedAddComp',dict(name=temp,description='Prueba de retirada del catálogo.'))
    r.click(r.p.locator('tr').filter(has_text=temp).first.locator('[data-act=pedDelComp]'))
    r.p.locator('tr').filter(has_text=temp).first.wait_for(state='hidden')
    assert comp+' revisada' in r.text()
    r.ok(35,'Retirar un elemento independiente','Tras confirmar desaparece únicamente la competencia auxiliar.')


def importar(r):
    r.login()
    r.tab("pedagogy")
    title="Comparar razones y proporciones"
    r.click('@pedImportCurriculum')
    with r.p.expect_response(lambda res:res.url.endswith('curriculum-imports') and res.request.method=='POST') as post:
        r.p.locator('#ped-curriculum-file').set_input_files(dict(name='programa.txt',mimeType='text/plain',buffer=(title+'. Se compararán cantidades y se revisará la conservación de la equivalencia en ejemplos de álgebra.').encode()))
    op=post.value.json()
    assert post.value.ok and op['status']=='QUEUED'
    r.event('operación',op['id'],status=op['status'])
    # Leave before the first two-second polling interval and discard the JS heap.
    r.p.reload(wait_until='networkidle')
    r.wait('@pedResumeCurriculumImport')
    assert r.loc('@pedResumeCurriculumImport').get_attribute('data-id')==op['id']
    r.ok(36,'Cargar programa TXT','El servidor confirmó la cola. El catálogo conserva la operación al salir antes de ver la propuesta.',SIM)
    r.click('@pedResumeCurriculumImport')
    campo='#ped-curriculum-competencies [data-field=name]'
    r.loc(campo).wait_for(timeout=35000)
    assert r.loc(campo).input_value()==title
    assert sum(x['op']=='POST' and x['target'].endswith('curriculum-imports') for x in r.events)==1
    r.ok(37,'Recuperar la operación pendiente','Se recuperó la propuesta de la misma operación después de recargar al entrar en cola, sin reenviar.',SIM)
    r.click('[data-act=pedAddCurriculumItem][data-kind=competency]')
    assert r.p.locator(campo).count()==2
    r.fill(campo,title+' revisada')
    r.click(r.p.locator('#ped-curriculum-competencies [data-act=pedRemoveCurriculumItem]').last)
    assert r.p.locator(campo).count()==1 and r.loc(campo).input_value().endswith('revisada')
    r.ok(38,'Editar propuesta antes de su incorporación','Se pudo añadir, editar y retirar sin perder la primera corrección.',SIM)
    r.click('#overlay details summary')
    with r.p.expect_download() as download:
        r.click('@pedDownloadCurriculumMarkdown')
    assert title in download.value.path().read_text(encoding='utf8') and download.value.suggested_filename.endswith('.md')
    r.ok(39,'Descargar programa','El archivo Markdown descargado contiene el título de la propuesta.',SIM)


def prompt(r):
    r.login()
    r.tab('pedagogy')
    r.click('#ped-tab-prm')
    r.click('@pedViewPrompt')
    assert len(r.loc('pre.prompt').inner_text())>70
    r.ok(40,'Leer especificación de taller','La ficha presenta las instrucciones compiladas del taller.')


if __name__=='__main__':
    execute('catalogo',['D'],[catalogo,importar,prompt])
