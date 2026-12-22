"""Preparación y selección de documentos. Sin enviar solicitudes generativas."""
from docente_base import *

def guia(r):
    e=Editor(r,'guía','AI')
    e.click('@crPlanChat')
    r.wait('#cr-in')
    e.click('@crExplain')
    text=r.text()
    e.test(161,'Aclarar una pregunta de diseño','La guía explicó para qué sirve la pregunta y el formato esperado mediante ayuda local.',all(s in text for s in ['Para qué sirve','Qué se espera','Ayuda:']))
    e.click('@crSkip')
    e.test(160,'Avanzar por la guía','Se mostró la guía, se omitió una pregunta y se informó que quedaba pendiente.', 'como pendiente' in r.text() and '(saltar)' in r.text())
    e.put('#cr-in','Conservar la igualdad aplicando la operación inversa en los dos lados.')
    e.click('@crKeepAnswer')
    r.snap('guia-respuesta')
    e.click('@crChatReturn')

def fuentes(r):
    e=seeded(r,'fuentes')
    e.click('@crSources')
    e.click('@crSourceMode[data-mode="STRICT_DOCS"]')
    entry=e.q('.ai-prep-source input:not(:disabled)').first
    entry.wait_for(state='visible',timeout=6000)
    source=entry.get_attribute('name')[7:]
    e.put(entry,True)
    e.click('@crSourcesApply')
    c=savecfg(e)
    e.test(167,'Aplicar documento del curso','Se eligió una fuente disponible en el catálogo y persistió su identidad.',c['knowledgeSourceIds']==[source] and c['knowledgeMode']=='STRICT_DOCS')
    for role in ['AUTHORING_GUIDANCE','COURSE_CONTENT','CASE','PRIVATE_REFERENCE']:
        modal(e,'@crResponsePolicy')
        e.submit(source_0=role)
        assert savecfg(e)['knowledgeSourceRoles'][source]==role
    r.ok(169,'Clasificar una misma fuente','El guardado confirmó los cuatro usos, incluida la referencia privada.')
    for mode in ['HYBRID','AI_ONLY']:
        e.click('@crSources')
        e.click(f'@crSourceMode[data-mode="{mode}"]')
        e.click('@crSourcesApply')
        c=savecfg(e)
        assert c['knowledgeMode']==mode and (c.get('knowledgeSourceIds') or [])==([source] if mode=='HYBRID' else [])
    r.ok(168,'Cambiar política de conocimiento','El modo híbrido retuvo la selección documental. El modo de conocimiento general la vació.')

def preparar_idea(r):
    e=seeded(r,'preparación')
    e.click('@crOpenAiModal[data-scope="HINTS"]')
    e.click('#ai-prep-tab-purpose')
    assert e.val('#cr-ai-preparation [name=scope]')=='HINTS'
    line='#cr-ai-preparation [data-filter-group="curriculum-competencyIds"]'
    rows='#cr-ai-preparation [data-filter-list="curriculum-competencyIds"] label'
    assert e.vis(rows)
    e.put(line,'zzzz sin coincidencias en el programa')
    assert not e.vis(rows)
    e.put(line,'')
    assert e.vis(rows)
    e.click('@crAiPrepNext')
    assert e.vis('#ai-prep-panel-sources')
    e.click('@crAiPrepPrev')
    assert e.vis('#ai-prep-panel-purpose')
    e.click('@crAiPrepNext')
    e.click('@crSourceMode[data-mode="HYBRID"]')
    from docente_publicar import action
    action(e,'@crAiPrepReloadSources','/drafts/'+e.id+'/sources','GET')
    r.wait('.ai-prep-source input')
    e.test(173,'Filtrar y navegar por la preparación','El filtro ocultó las competencias y al vaciarlo reaparecieron. Se volvió al propósito y se avanzó a fuentes, que se recargaron en modo mixto.',e.vis('.ai-prep-source input'))
    e.click('@crAiPrepClose')
    e.tab('Fases')
    e.click(act('crRegenerateItem'))
    e.click('#ai-prep-tab-generate')
    text=e.val('[name=instruction]')
    e.test(172,'Delimitar una propuesta','Se eligió un alcance general de pistas y luego el reemplazo exclusivo de la primera pregunta, sin enviar la solicitud.', 'exclusivamente la pregunta' in text and 'Comparar pesas' in text)
    e.click('@crAiPrepClose')

def plantilla_rubrica(r):
    e=Editor(r,'criterios')
    e.first()
    e.tab('Rúbrica')
    e.click('@crInsertRubricTemplate')
    rub=savecfg(e)['rubricCriteria']
    e.test(175,'Satisfacer requisito de rúbrica con edición local','Se insertó la rúbrica de ejemplo en un borrador sin criterios y se guardó una distribución del 100 %.',len(rub)>1 and sum(k['weight'] for k in rub)==100)

def historial(r):
    from docente_publicar import action
    e=Editor(r)
    e.id='dr_0f87c253-fc53-4ce6-b935-f3be4717f500'
    data=e.read(e.id)
    assert data['title'].startswith('Despejar la incógnita')
    r.wait(f'[data-act=crOpenDraft][data-draft="{e.id}"]')
    e.click(f'@crOpenDraft[data-draft="{e.id}"]',430)
    h=action(e,'@crLoadGenerationHistory','/generation/history','GET')
    assert len(h['items'])>0
    if h.get('hasMore'):action(e,'@crMoreGenerationHistory','/generation/history','GET')
    btn=e.q('@crInspectGenerationHistoryOperation').first
    operation=btn.get_attribute('data-operation-id')
    r.snap('D185-lista')
    detail=action(e,btn,'/operations/'+operation,'GET')['operation']
    assert detail['draftId']==e.id and e.read(e.id)['revision']==data['revision']
    r.event('historial',operation,pagina=len(h['items']),hayMas=h.get('hasMore'),estado=detail.get('status'))
    e.test(185,'Inspeccionar una operación del historial','Se abrió la lista y se consultó una operación por su identificador sin cambiar la revisión. '+('Se cargó otra página.' if h.get('hasMore') else 'Solo había una página.'),not e.vis('[data-testid=authoring-generation-history]') and detail['id']==operation)

def ejemplos(r):
    e=Editor(r)
    observations=[]
    for section in ['ux_section_1','ux_section_3']:
        if e.val('#studio-class')!=section:r.select('#studio-class',section)
        e.page.wait_for_load_state('networkidle')
        assert e.val('#studio-class')==section and e.vis('[data-m=MANUAL]') and e.vis('[data-m=AI]')
        assert e.q('@crPreset').count()==0
        observations.append({'seccion':section,'ejemplos':0})
        r.snap('D147-'+section)
    e.set_title('Autoría ejemplo')
    e.click('[data-m=AI]')
    e.click('@crPlanChat')
    r.wait('#cr-in')
    assert e.q('@crPreset').count()==0
    r.snap('D147-conversacion')
    (r.folder/'bloqueo-D147.json').write_text(json.dumps(dict(id='D147',estado='Bloqueo',observaciones=observations,
        accion='Se buscó el selector de ejemplos en la entrada de ambos grupos y en la guía.',resultado='No hay botón crPreset para elegir una plantilla de la asignatura.',
        evidencias=['D147-ux_section_1.jpg','D147-ux_section_3.jpg','D147-conversacion.jpg'],acciones=r.events),ensure_ascii=False,indent=1),encoding='utf8')

def pista(r):
    e=Editor(r,'orientación')
    e.first()
    e.add()
    e.click('[data-act=crStep][data-k=chat]')
    r.wait('#cr-in')
    e.click('@crChatJump[data-at="1"]')
    e.click('@crChatHint')
    message=e.val('#cr-in')
    assert 'P2' in message and 'sin revelar la respuesta' in message and 'x + 2' in e.q('.cr-question-statement').first.inner_text()
    r.snap('D163-preparada')
    e.put('#cr-in','Mi propia pregunta pendiente')
    e.click('@crChatHint')
    assert e.val('#cr-in')=='Mi propia pregunta pendiente'
    e.click('@crChatReturn')
    r.wait('.creator-tabs')
    (r.folder/'preparacion-D163.json').write_text(json.dumps(dict(id='D163',estado='Parcial',
        consulta=message,resultado='Se seleccionó P2 y se preparó la consulta sin revelar la respuesta. Se preservó la edición propia al repetir la acción y se volvió al editor. No se envió solicitud al proveedor desde este recorrido.',
        evidencias=['D163-preparada.jpg'],acciones=r.events),ensure_ascii=False,indent=1),encoding='utf8')
