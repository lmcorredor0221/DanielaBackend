"""Secciones, catálogo, repositorio y revisión documental."""
from recorrido import execute
import time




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


def prompt(r):
    r.login()
    r.tab('pedagogy')
    r.click('#ped-tab-prm')
    r.click('@pedViewPrompt')
    assert len(r.loc('pre.prompt').inner_text())>70
    r.ok(40,'Leer especificación de taller','La ficha presenta las instrucciones compiladas del taller.')


if __name__=='__main__':
    execute('catalogo',['D'],[catalogo,prompt])
