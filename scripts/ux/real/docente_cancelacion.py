"""D186, solo en la operación histórica fallida y sin candidato indicada por el responsable de la prueba."""
from docente_base import *
from docente_publicar import action
from estudiante_publicar import api
from recorrido import sync_playwright
import argparse

def run(r,opid,apply):
    e=Editor(r)
    url='/api/v1/authoring/operations/'+opid
    def inspect():
        return api(r,'get',url)['operation']
    before=inspect()
    assert before['id']==opid and before['status']=='FAILED' and 'candidate' in before and before['candidate'] is None
    assert before['progress']['errorCode']=='AUTHORING_CONTENT_INCOMPLETE'
    assert any(i.get('code')=='AUTHORING_COMPONENT_GUIDANCE_MISSING' for i in before['progress']['issues'])
    e.id=before['draftId']
    original=e.read(e.id)
    assert before['baseRevision']==3 and original['revision']>=4 and not before.get('appliedRevision')
    r.event('operación sin candidato',opid,revisionOrigen=before['baseRevision'],revisionActual=original['revision'],estado=before['status'])
    r.wait(f'[data-act=crOpenDraft][data-draft="{e.id}"]')
    e.click(f'@crOpenDraft[data-draft="{e.id}"]',540)
    if e.vis('[data-testid=btn-apply-candidate]'):
        e.click('@crDeferCandidate')
    h=action(e,'@crLoadGenerationHistory','/generation/history','GET')
    selected=next(i for i in h['items'] if i['id']==opid)
    assert selected['status']=='FAILED' and selected['sourceRevision']==before['baseRevision']
    btn='@crInspectGenerationHistoryOperation[data-operation-id="'+opid+'"]'
    shown=action(e,btn,url,'GET')['operation']
    assert shown['status']=='FAILED' and shown['candidate'] is None
    r.wait('[data-testid=authoring-history-read-only]')
    stop='[data-act=crStopFailedGeneration][data-operation-id="'+opid+'"]'
    assert not e.vis('@crResumeGeneration')
    if not apply:
        r.snap('D186-antes')
        print('Operación',shown['status'],'revisión',original['revision'],'permite cancelar',e.vis(stop))
        assert e.vis(stop),'El historial de la revisión anterior carece de acción para cancelar.'
        return
    assert e.vis(stop)
    e.click(stop)
    assert 'Cancelar generación' in r.text() and 'revisión 3' in r.text() and 'no se podrá reanudar' in r.text()
    r.snap('D186-confirmacion')
    e.cancel()
    assert inspect()['status']=='FAILED' and not any(v['op']=='POST' and v['target']==url+'/cancel' for v in r.events)
    e.click(stop)
    result=action(e,'#overlay form [type=submit]',url+'/cancel')
    assert result['operationId']==opid and result['cancelled'] and not result['candidateAvailable'] and not result['alreadyCancelled']
    assert result['status']=='CANCELLED' and not e.vis(stop) and not e.vis('@crResumeGeneration')
    r.snap('D186-cancelado')
    new=inspect()
    current=e.read(e.id)
    assert new['status']=='CANCELLED' and not new.get('candidate') and not new.get('appliedRevision')
    assert current['revision']==original['revision'] and current['config']==original['config'] and current['publication']==original['publication']
    def evidence(op):
        return [i['key'] for i in op['progress']['recoverableInventory']['entries']]
    assert len(evidence(before)) and set(evidence(new))==set(evidence(before))
    r.event('comprobar conservación',opid,revision=current['revision'],evidencias=len(evidence(new)))
    second=action(e,'@crLoadGenerationHistory','/generation/history','GET')
    assert next(i for i in second['items'] if i['id']==opid)['status']=='CANCELLED'
    assert [i for i in h['items'] if i['id']!=opid]==[i for i in second['items'] if i['id']!=opid]
    e.test(186,'Cancelar generación fallida de una revisión anterior','Se cerró la primera confirmación sin cancelar. Al confirmar la segunda, se verificó el estado cancelado y la conservación del borrador, las demás operaciones y '+str(len(evidence(new)))+' entradas del historial de recuperación.',sum(a['op']=='POST' and a['target']==url+'/cancel' for a in r.events)==1)

if __name__=='__main__':
    args=argparse.ArgumentParser()
    args.add_argument('operation_id',choices=['aop_190f7bc4-4b1f-469f-b7dc-1ddb5266c924'])
    args.add_argument('--confirmar',action='store_true')
    x=args.parse_args()
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        r=Record(b,'D','docente')
        try:
            for path in sorted(r.folder.glob('D[0-9][0-9][0-9].json')):
                from recorrido import HEAD
                row=json.loads(path.read_text(encoding='utf8'))
                r.rows[row['id']]={k:row[k] for k in HEAD}
            run(r,x.operation_id,x.confirmar)
        except Exception as problem:
            r.bad('cancelacion',problem)
            raise
        finally:b.close()
