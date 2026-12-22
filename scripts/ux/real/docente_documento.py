from docente_base import *

def verificar_entorno_documental():
    import os
    if os.environ.get('DANIELA_UX_IMPORTACION_SIN_PROVEEDOR')!='1':
        raise RuntimeError('La lectura automática del documento requiere confirmar la ausencia de proveedor en el aula local. Para una lectura con IA se usa la sesión interactiva.')

def cancelar(r):
    verificar_entorno_documental()
    e=Editor(r,'recuperación','DOCUMENT')
    path=Path('output/ux/B/ejemplo.docx')
    e.q('#cr-pdf-file').first.set_input_files(str(path))
    r.event('seleccionar archivo',path.name)
    with r.p.expect_request(lambda x:x.url.endswith('/authoring/parse-document'),timeout=18000):
        e.click('#overlay form [type=submit]',0)
    e.click('@crCancelReading',50)
    r.p.get_by_text(re.compile('Lectura cancelada|borrador sigue intacto')).first.wait_for(timeout=11000)
    r.snap('D154-cancelacion')
    r.p.wait_for_timeout(1700)
    assert not e.vis('[data-testid=document-question-summary]') and 'Planificar · 0 preguntas' in r.text()
    e.click('@crLoadGenerationHistory',370)
    e.test(154,'Interrumpir lectura activa y consultar historial','La interfaz conservó el borrador de cero preguntas. La consulta muestra el estado del servidor y permite distinguir una cancelación local de la confirmada.',e.vis('[data-testid=authoring-generation-history]') and any('/generation/latest' in a['target'] and a.get('status')==200 for a in r.events))
    e.cancel()
    if not e.vis('@crPickPdf'):e.click('[data-m=DOCUMENT]')
    else:e.click('@crPickPdf')
    e.q('#cr-pdf-file').first.set_input_files(str(path))
    r.event('elegir el mismo archivo',path.name)
    with r.p.expect_response(lambda x:x.url.endswith('/authoring/parse-document'),timeout=30000) as req:
        e.submit()
    response=req.value.json()
    assert req.value.ok,(req.value.status,str(response)[:180])
    r.wait('[data-testid=document-question-summary]')
    counts=[a for a in r.events if a['target'].endswith('/files/upload') and a['op']=='POST']
    e.test(155,'Recuperar la misma guía después de interrumpir la lectura','Volvieron las dos consignas tras seleccionar el archivo de nuevo. Se verificó una sola subida y dos solicitudes de lectura.',len(counts)==1 and '2 del documento' in r.text() and response['provenance']['extractedQuestionsCount']==2 and sum(a['target'].endswith('/authoring/parse-document') and a['op']=='POST' for a in r.events)==2)
