"""Recorridos de autoría contra la aplicación compilada y la base local aislada."""
from docente_base import *

def borrador(r):
    e=Editor(r)
    title='Autoría ecuaciones '+str(time.time_ns())[-7:]
    e.set_title(title)
    r.select('#studio-class','ux_section_3')
    assert e.val('#studio-class')=='ux_section_3' and not e.val('[data-in=crStartTitle]')
    e.set_title('Autoría segundo grupo')
    r.select('#studio-class','ux_section_1')
    e.test(145,'Separar la preparación de cada grupo','Se confirmó el cambio de grupo y se restauró el título de la primera sección.',e.val('[data-in=crStartTitle]')==title)
    e.click('[data-m=MANUAL]')
    e.tab('Fases')
    e.test(148,'Empezar con un título propio','El editor muestra el título introducido en la configuración inicial.',title in r.text())
    d=e.save()
    e.test(149,'Guardar un borrador incompleto','El servidor devolvió el título y la primera revisión sin preguntas.',d['title']==title and d['revision']==1 and not d['config'].get('phases'))
    e.reset()
    e.set_title('Autoría sin guardar')
    e.click('[data-m=MANUAL]')
    e.tab('Fases')
    e.reset()
    e.test(151,'Descartar una preparación','Se descartó la entrada temporal y el borrador anterior permanece disponible.',not e.val('[data-in=crStartTitle]') and title in r.text())
    e.click(f'@crOpenDraft[data-draft="{d["id"]}"]',480)
    e.test(150,'Reabrir desde el listado','La apertura recuperó el mismo borrador y ofrece continuar su primera pregunta.',e.vis('#d7-first-text') and title in r.text() and e.read(d['id'])['revision']==1)
    old=r.p
    second=r.c.new_page()
    second.on('response',r.response)
    second.on('dialog',lambda d:d.accept())
    second.on('pageerror',lambda er:r.errors.append(str(er)))
    r.p=e.page=second
    r.goto('docente/create')
    if r.p.get_by_text('Explorar por mi cuenta').filter(visible=True).count():
        r.click(r.p.get_by_role('button',name='Explorar por mi cuenta'))
    r.wait(f'[data-act=crOpenDraft][data-draft="{e.id}"]')
    e.click(f'@crOpenDraft[data-draft="{e.id}"]',480)
    e.first('Resuelve 3x = 15 y justifica la operación.')
    updated=e.save()
    assert updated['revision']>1
    second.close()
    r.p=e.page=old
    old.bring_to_front()
    e.first('Resuelve 6x = 30 sin calculadora.')
    e.save(conflict=True)
    r.snap('D152-conflicto')
    e.click('@crReloadConflict')
    e.confirm()
    e.locate()
    r.wait('textarea[data-stem-id]')
    e.test(152,'Recuperar la revisión concurrente','Dos pestañas guardaron revisiones distintas. El conflicto 409 permitió recargar la versión vigente.',e.val('textarea[data-stem-id]').startswith('Resuelve 3x'))

def plan(r):
    e=Editor(r,'plan','AI')
    e.put('[name=targetCount]',41)
    assert '40' in e.q('[data-plan-feedback]').first.inner_text()
    e.fields('',targetCount=40,planMinutes=50,planObjective='Resolver ecuaciones con operaciones inversas.')
    e.test(164,'Planificar extensión y tiempo','Se advirtió el límite de 40 y quedaron 40 preguntas para 50 minutos.',e.val('[name=targetCount]')=='40' and e.val('[name=planMinutes]')=='50')
    e.fields('',targetCount=4,instruction='Propón un total de 8 preguntas para cubrir los aprendizajes seleccionados.')
    assert e.vis('[data-plan-review]')
    e.click('@crConfirmOrientation')
    e.test(165,'Revisar orientación incompatible','Se confirmó la instrucción después de la advertencia por cantidades distintas.',not e.vis('[data-plan-review]'))
    e.click('@crPlanChat')
    r.wait('#cr-in')
    e.click('@crChatReturn')
    r.wait('[name=targetCount]')
    e.click('@crPlanManual')
    e.test(166,'Cambiar entre plan, conversación y edición','Se retornó a la edición manual sin iniciar la generación.',e.vis('#d7-first-text'))
    e.click('[data-m=DOCUMENT]')
    e.test(146,'Explorar las tres vías de creación','Planificación, edición manual y diálogo para elegir documento accesibles desde el mismo taller.',e.vis('#overlay form') and 'Importar archivo' in r.text())
    e.cancel()
    e.click('@crSettings')
    for lang in ['en','fr','pt','es']:
        e.put('#d7-settings [name=lang]',lang)
        assert e.val('#d7-settings [name=lang]')==lang
    e.test(170,'Alternar idioma del taller','Se eligieron inglés, francés, portugués y nuevamente español.',e.val('#d7-settings [name=lang]')=='es')

def documento(r):
    verificar_entorno_documental()
    e=Editor(r,'importación','DOCUMENT')
    file=Path('output/ux/B/ejemplo.docx')
    assert file.is_file()
    r.event('seleccionar archivo',file.name,bytes=file.stat().st_size)
    e.q('#cr-pdf-file').first.set_input_files(str(file))
    e.test(153,'Elegir un documento Word','El formulario admite el archivo DOCX de 1100 bytes y habilita la lectura.',file.name in r.text() and e.q('#overlay form [type=submit]').first.is_enabled())
    with r.p.expect_response(lambda p:p.url.endswith('/authoring/parse-document'),timeout=35000) as w:
        e.submit()
    assert w.value.ok,(w.value.status,w.value.text()[:250])
    response=w.value.json()
    r.wait('[data-testid=document-question-summary]')
    rows=e.q('[data-testid=document-review-question]')
    prompts=[row.inner_text() for row in rows.all()]
    r.event('respuesta documental',response.get('extractionMethod'),caracteres=len(response['markdownText']),preguntas=prompts)
    rubric=e.q('[data-testid=document-review-field]').filter(has_text='Rúbrica').first.locator('input[type=checkbox]').first
    assert len(prompts)==2 and 'Resuelve x + 7' in prompts[0] and 'Lucía dice' in prompts[1]
    e.put('[name=take_phase_0_item_1]',False)
    e.test(156,'Revisar las dos consignas del DOCX y limitar la selección','Se extrajeron las dos consignas literales. Se excluyó la segunda y la rúbrica sugerida quedó sin marcar.',not rubric.is_checked() and e.q('[name=take_phase_0_item_0]').is_checked() and '2 del documento' in r.text())
    e.put('[name=take_phase_0_item_1]',True)
    row=e.q('[data-testid=document-review-field]').filter(has_text='Título').first
    e.click(row.locator('summary'))
    assert e.title in row.inner_text() and 'Guía de álgebra' in row.inner_text() and not row.locator('input[type=checkbox]').first.is_checked()
    assert e.q('[name=selectSource]').is_checked()
    e.submit()
    e.tab('Fases')
    r.wait('[data-testid=badge-provenance-extracted]')
    d=e.save()
    config=d['config']
    e.test(157,'Conservar el título y aplicar los campos seleccionados','Se cotejó el título original con el de la propuesta y el servidor conserva dos preguntas, sin aplicar la rúbrica 40/35/25.',d['title']==e.title and len(config['phases'][0]['items'])==2 and not config.get('rubricCriteria'))
    e.test(159,'Usar el documento como fuente','La lectura posterior del borrador incluye como fuente el documento elegido.',response['sourceId'] in config['knowledgeSourceIds'])

def preguntas(r):
    e=Editor(r,'preguntas')
    e.first()
    e.test(197,'Crear primera pregunta en línea','Se convirtió el enunciado en una tarjeta editable.',e.val('textarea[data-stem-id]').startswith('Resuelve'))
    e.add()
    d=e.save()
    q=saved_item(d,0,1)
    e.test(198,'Añadir consigna, caso y dos ayudas','El servidor devolvió el caso, la referencia, la explicación y dos pistas de la segunda pregunta.',len(q['hints'])==2 and q['scenario'].startswith('Una balanza') and q['explanation'].startswith('Se resta') and q['expectedAnswerRegexes']==['5'])
    e.click('@crIndexToggle')
    assert not e.vis('.d7-index [data-act=crLocate]')
    e.click('@crIndexToggle')
    e.locate(0,1)
    e.click('@crIndexAdd')
    e.test(194,'Buscar una pregunta desde el índice y abrir creación','Tras ocultar y mostrar el índice la pregunta dos quedó activa y abrió la ficha de creación.',e.vis('#overlay [name=question]') and e.q('.d7-index [aria-current=true]').first.get_attribute('data-ii')=='1')
    e.cancel()
    e.locate()
    e.put(Q+' textarea[data-stem-id]','Calcula el valor de x en 3x = 15.')
    r.p.keyboard.press('Tab')
    d=e.save()
    e.test(199,'Editar en la tarjeta','El enunciado en línea cambió y se guardó con la misma identidad.',saved_item(d)['question'].startswith('Calcula'))
    e.click(act('crEditItem'))
    e.submit(question='Despeja 4x = 12.',expected='3',scenario='Cuatro cuadernos cuestan doce.',explanation='Divide entre cuatro.',hints='Revisa la igualdad.\nDespeja la incógnita.')
    d=e.save()
    e.test(200,'Editar la ficha completa','Cambió la solución y el caso de la primera pregunta sin alterar la segunda.',saved_item(d)['expectedSolution']=='3' and saved_item(d,0,1)['id']==q['id'])
    e.click(act('crDuplicateItem'))
    d=e.save()
    e.test(201,'Duplicar pregunta','El duplicado conserva la consigna y recibe una identidad propia.',saved_item(d)['id']!=saved_item(d,0,1)['id'] and saved_item(d)['question']==saved_item(d,0,1)['question'])
    e.phase('Cierre')
    e.phase('Transición')
    e.click('@crEditPhase[data-pi="2"]')
    e.submit(name='Puente')
    e.click('@crMovePhase[data-pi="2"][data-dir="-1"]')
    assert 'Puente' in r.text()
    e.click('@crDeletePhase[data-pi="1"]')
    e.confirm()
    d=e.save()
    e.test(196,'Crear, renombrar, mover y quitar fases','Se retiró la fase renombrada y se conservó la fase de cierre.',len(d['config']['phases'])==2 and d['config']['phases'][1]['name']=='Cierre')
    e.locate()
    origin=saved_item(d)['id']
    e.click(act('crMoveItem')+'[data-dir="1"]')
    e.locate(0,1)
    e.click(act('crTransferItem',0,1))
    e.submit(target='1')
    d=e.save()
    e.test(202,'Reordenar y transferir una pregunta','El servidor confirmó que la misma pregunta aparece en la fase de destino.',saved_item(d,1,0)['id']==origin)
    e.locate()
    e.click(act('crDeleteItem'))
    e.confirm()
    d=e.save()
    e.test(203,'Confirmar la eliminación de un duplicado','Solo quedó la segunda pregunta original en la fase inicial.',len(d['config']['phases'][0]['items'])==1 and saved_item(d)['id']==q['id'])

from docente_reglas import rubrica,intentos,puntajes,programa,idioma,plantilla,agentes
from docente_apoyos import referencia,apoyos,graficas
from docente_documento import cancelar,verificar_entorno_documental
from docente_evaluacion import evaluacion,requisitos
from docente_publicar import entrega,prueba,diagnostico
from docente_guia import ejemplos,pista,historial,guia,fuentes,preparar_idea,plantilla_rubrica
if __name__=='__main__':
    import sys
    jobs=[ejemplos,pista,guia,fuentes,preparar_idea,plantilla_rubrica,diagnostico,prueba,entrega,evaluacion,requisitos,referencia,apoyos,graficas,rubrica,intentos,puntajes,programa,idioma,plantilla,agentes,borrador,plan,preguntas]
    if 'historial' in sys.argv:jobs.append(historial)
    if {'cancelar','documento'}.intersection(sys.argv):
        verificar_entorno_documental()
        jobs.extend([cancelar,documento])
    execute('docente',['D'],jobs)
