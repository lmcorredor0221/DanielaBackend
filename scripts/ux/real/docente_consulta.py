"""Inspección de recibos existentes y vínculos locales, sin iniciar lecturas generativas."""
from docente_base import *
from docente_publicar import action
from estudiante_publicar import api
from recorrido import sync_playwright,now

def consultar191(e):
    r=e.r
    opid='aop_190f7bc4-4b1f-469f-b7dc-1ddb5266c924'
    op=api(r,'get','/api/v1/authoring/operations/'+opid)['operation']
    assert op['id']==opid
    progress=op['progress']
    entries=progress['recoverableInventory']['entries']
    from hashlib import sha256
    def field_hash(x):
        return sha256(json.dumps({'value':x},ensure_ascii=False,separators=(',',':')).encode('utf8')).hexdigest()
    ent={v['key']:v for v in entries}
    cmd=ent['components_phase_1_item_1_completed:0']['artifact']
    raw=ent['stage_QUESTION_ITEM_phase_1_item_1_manual_component_hints_1_1']
    old=ent['manualReviewArtifact']['artifact']['item']['hints']
    new=json.loads(raw['artifact']['reply'])['components']['hints']
    assert op['status']=='CANCELLED' and not op.get('candidate')
    assert cmd['component']=='HINTS' and cmd['action']=='REGENERATE_COMPONENT' and cmd['state']=='ACCEPTED' and cmd['accepted']
    assert field_hash(old)==cmd['beforeFieldHash'] and field_hash(new)==cmd['afterFieldHash'] and old!=new
    assert len(old)==3 and len(new)==3
    durable=[{'clave':v['key'],'verificacion':v.get('receiptIntegrity'),'origen':v.get('source')} for v in entries if v['kind']=='PROVIDER_RESPONSE_RECEIPT' and v.get('artifact')==raw.get('artifact')]
    facts=dict(id='D191',fecha=now(),lectura='GET /api/v1/authoring/operations/'+opid,operacion=opid,borrador=op['draftId'],revisionOrigen=op['baseRevision'],estadoOperacion=op['status'],
        entradas=len(entries),informeAnterior='../autoríaIA/D/D191-resultado.txt',componente=cmd['component'],numeroDeAccion=cmd['sequence'],intento=cmd['attempt'],
        decisionComponente=cmd['state'],destino=cmd['target'],campo=cmd['field'],fuenteAntes='manualReviewArtifact.item.hints',fuenteDespues=raw['key'],
        fechaRecepcion=raw['receivedAt'],hasTrustworthyReceiptDeLaEtapa=raw.get('hasTrustworthyReceipt'),recibosDeRespuestaIdentica=durable,estadoFuenteDespues=raw['state'],
        antes=old,despues=new,huellaAntes=cmd['beforeFieldHash'],huellaDespues=cmd['afterFieldHash'],
        cotejo='Recalculadas las dos huellas SHA-256 del JSON canónico del campo. Las dos coinciden con las del servidor y las pistas son distintas.',
        issues=[{'code':i.get('code'),'path':i.get('path')} for i in progress['issues']],
        conclusion='El nuevo contenido se recuperó del historial del servidor incluso tras cancelar el intento. Se aceptó el cambio de las tres pistas. La revisión del conjunto quedó detenida por falta de orientación inicial en el caso. El recibo no acredita aplicar esa versión al borrador ni publicar la pregunta.')
    (r.folder/'recibo-componente.json').write_text(json.dumps(facts,ensure_ascii=False,indent=1),encoding='utf8')
    print('Huellas cotejadas',len(entries),cmd['state'],raw.get('hasTrustworthyReceipt'),durable)
    return op

def vinculo(e):
    r=e.r
    e.id='dr_98c5c007-b366-4a63-995d-8130d3b919f1'
    before=e.read(e.id)
    assert before['title'].startswith('Autoría asociaciones') and before['revision']==1
    r.wait(f'[data-act=crOpenDraft][data-draft="{e.id}"]')
    e.click(f'@crOpenDraft[data-draft="{e.id}"]',1150)
    if e.vis('[data-testid=document-question-summary]'):e.cancel()
    modal(e,'@crProgram')
    choice=e.q('#overlay [data-choice]').filter(has_text=re.compile('^Igualdad$')).first.locator('input')
    assert choice.get_attribute('name')=='conceptIds'
    selected=choice.get_attribute('value')
    e.put(choice,True)
    e.submit()
    r.snap('D158-programa')
    hist=action(e,'@crLoadGenerationHistory','/generation/history','GET')
    print('Historial',[(z['status'],z['sourceRevision']) for z in hist['items']])
    entry=next(i for i in hist['items'] if i['status']=='COMPLETED' and i['sourceRevision']==before['revision'])
    path='/api/v1/authoring/operations/'+entry['id']
    op=action(e,'@crInspectGenerationHistoryOperation[data-operation-id="'+entry['id']+'"]',path,'GET')['operation']
    r.wait('[data-testid=document-question-summary]')
    link=e.q('#overlay [data-testid=document-link]').first
    assert 'Igualdad' in link.locator('xpath=..').inner_text()
    assert not link.is_checked()
    e.put(link,True)
    e.put('[name=take_phase_0_item_0]',True)
    if e.vis('[name=selectSource]'):e.put('[name=selectSource]',False)
    references=e.q('#overlay [name^=reference_]').count()
    graphs=e.q('#overlay [name^=graph_]').count()
    r.snap('D158-seleccion')
    e.submit()
    e.tab('Fases')
    r.wait(Q)
    modal(e,act('crAlign'))
    chosen=e.q('#overlay [name=conceptIds][value="'+selected+'"]')
    assert chosen.is_checked()
    r.snap('D158-asociacion')
    assert e.read(e.id)['revision']==before['revision']
    assert not [v for v in r.events if v['op'] in ('PUT','POST','PATCH','DELETE') and '/authoring/' in v['target'] and not v['target'].endswith('/visual-preview')]
    data=dict(id='D158',estado='Parcial',fecha=now(),origen=op['progress'].get('extractionMethod'),documento=entry['id'],borrador=e.id,revision=before['revision'],
        referencia=references,grafica=graphs,concepto=selected,observado='Se seleccionó Igualdad en Programa antes de reabrir el documento ya leído. Se confirmó el vínculo y se comprobó que aparecía marcado en la pregunta del editor. No se guardó una nueva revisión. La extracción disponible no ofreció referencia privada ni gráfica.',
        capturas=['D158-programa.jpg','D158-seleccion.jpg','D158-asociacion.jpg'],acciones=r.events)
    (r.folder/'vinculo-D158.json').write_text(json.dumps(data,ensure_ascii=False,indent=1),encoding='utf8')
    print('D158 vínculo confirmado',selected,'referencias',references,'gráficas',graphs)

if __name__=='__main__':
    import sys
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        r=Record(b,'D','docente')
        try:
            e=Editor(r)
            if '191' in sys.argv:consultar191(e)
            if '158' in sys.argv:vinculo(e)
        except Exception as problem:
            r.bad('consulta',problem)
            raise
        finally:b.close()
