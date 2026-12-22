"""Repositorio compartido y controles de procesamiento por página."""
from recorrido import execute

import time


def fuente(r):
    r.login()
    r.tab('knowledge')
    r.click('@courseKnowledgeReload')
    r.see('Repositorio centralizado')
    assert any(e.get('status')==200 and 'knowledge/subjects/' in e['target'] for e in r.events)
    r.ok(41,'Actualizar el repositorio','Se cargó el repositorio del curso activo desde el servidor.')
    pref='Manual de despeje '+str(time.time_ns())[-7:]
    for i in [1,2]:
        r.click('@pedAddSrc')
        r.fill('#ped-src-title',pref+' v'+str(i))
        if i==2:
            option=r.p.locator('#ped-src-supersedes option').filter(has_text=pref+' v1').first
            r.select('#ped-src-supersedes',option.get_attribute('value'))
        r.select('#ped-src-type','Guía Markdown / Texto')
        r.fill('#ped-src-ref','manual'+str(i)+'.txt')
        r.fill('#ped-src-content',f'Para despejar una incógnita aplica la misma operación a ambos miembros de la ecuación. Ejemplo {i}. {pref}.')
        r.click('#ped-src-confirm')
        r.submit('modalSubmit')
        r.see(pref+' v'+str(i))
        if i==1:
            r.ok(42,'Confirmar texto revisado','La fuente se incorpora con referencia y fragmentos.')
        else:
            r.ok(43,'Sustituir una fuente','La revisión enlazada con v1 se muestra en el repositorio.')
    row=r.p.locator('.li').filter(has_text=pref+' v2').first
    for a,b in [('ARCHIVED','Archivada'),('ACTIVE','Activa')]:
        r.click(row.locator(f'[data-act=courseSourceStatus][data-status={a}]'))
        row.get_by_text(b,exact=True).wait_for()
    r.ok(46,'Archivar y restaurar','Tras dos cambios de estado vuelve a figurar como activa.')
    r.click(row.locator('[data-act=courseSemanticIndex][data-action=index]'))
    row.locator('progress').wait_for()
    r.click(row.locator('[data-act=courseSemanticIndex][data-action=cancel]'))
    r.see('Preparación cancelada')
    r.ok(47,'Iniciar y cancelar índice','Se mostró el progreso y el sistema confirmó la cancelación.')
    r.click('@courseRetrievalPolicy')
    r.select('[name=strategy]','HYBRID_V1')
    r.select('[name=autoIndex]','false')
    r.click('#overlay details summary')
    r.fill('[name=maxChunks]','4')
    r.fill('[name=contextTokens]','900')
    r.submit('modalSubmit')
    r.see('Configuración guardada')
    r.click('@courseRetrievalPolicy')
    r.click('#overlay details summary')
    assert all(r.loc('[name='+k+']').input_value()==v for k,v in [('maxChunks','4'),('contextTokens','900'),('strategy','HYBRID_V1')])
    r.ok(48,'Guardar política de búsqueda','Tras reabrir se conservan búsqueda híbrida, cuatro fragmentos y 900 tokens.')
    r.click('@modalClose')
    r.click('@courseRetrievalCompare')
    r.fill('[name=query]','incógnita miembros ecuación')
    r.submit('modalSubmit')
    r.wait('#retrieval-comparison section')
    assert r.p.locator('#retrieval-comparison section').count()==2 and pref in r.loc('#retrieval-comparison').inner_text()
    r.ok(49,'Comparar recuperación','Las dos columnas muestran el resultado. Se encontró la fuente de prueba por palabras.')


def extraccion(r):
    r.login()
    r.tab('knowledge')
    from reportlab.pdfgen import canvas
    import io
    buf=io.BytesIO()
    pdf=canvas.Canvas(buf)
    for i in [1,2]:
        pdf.drawString(50,620,f'BLOQUE{i}. Despeja la variable y justifica por que ambos miembros conservan el mismo valor.')
        pdf.showPage()
    pdf.save()
    r.click('@pedAddSrc')
    r.p.locator('#ped-src-file').set_input_files(dict(name='prueba.pdf',mimeType='application/pdf',buffer=buf.getvalue()))
    r.p.locator('#ped-doc-page').wait_for(timeout=45000)
    assert 'BLOQUE1' in r.loc('#ped-src-content').input_value()
    r.click('@modalClose')
    r.click('@pedRecoverDocuments')
    r.click('@pedResumeDocument')
    r.wait('#ped-doc-page')
    for act,value in [('Next','2'),('Previous','1'),('Go','2')]:
        if act=='Go':
            r.fill('#ped-doc-page','2')
        r.click('@pedDoc'+act)
        r.p.wait_for_function("v=>document.querySelector('#ped-src-content').value.includes(v)",arg='BLOQUE'+value)
    r.ok(44,'Revisar extracción multipágina','Siguiente, anterior e ir a página mostraron las marcas correctas del PDF de dos páginas.')
    r.click('@pedDocRefresh')
    r.click('@pedDocCancel')
    r.see('Incorporación cancelada')
    r.ok(45,'Recuperar y cancelar procesamiento','Se recuperaron las páginas sin reenviar el archivo y el servidor confirmó la cancelación.')


if __name__=='__main__':
    execute('fuentes',['D'],[fuente,extraccion])
