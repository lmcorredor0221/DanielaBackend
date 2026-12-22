"""E037. Matrícula, apertura, cierre administrativo y consulta de la misma conversación."""
import json, tempfile, argparse
from pathlib import Path
from recorrido import Record, ROOT, SERVER, BASE, sync_playwright, now
from estudiante_publicar import SUITE, api
import estudiante_tutores as tut

CYCLE=json.loads((Path(tempfile.gettempdir())/'daniela-ux3-class/ciclo.json').read_text('utf8'))
assert CYCLE['tenant']=='inst_ciclo' and CYCLE['url']==BASE
OUT=ROOT/SUITE/'ciclo'
SUB='cycle_fis'
STUDENTS=('E7','E8','E9')
API='/api/v1/academic/'
TUTOR='/api/v1/tutor/subjects/'
class Session(Record):
    def goto(self,hashpath,hard=False):
        super().goto(hashpath.replace('tenant=inst_andina','tenant=inst_ciclo'),hard)

def login(browser,actor):
    r=Session(browser,actor,SUITE)
    r.p.set_default_timeout(35000)
    r.p.set_default_navigation_timeout(35000)
    if actor=='admin':r.role='admin'
    try:r.login()
    except Exception:
        if not (actor=='admin' and r.p.locator('#side a.navl').count() and '/admin/' in r.p.url):raise
    return r
def register(admin):
    def create(path,data):
        existing=api(admin,'get',API+path)[path]
        if not any(item['id']==data['id'] for item in existing):
            assert api(admin,'post',API+path,data)['success']
    for i in (1,2):
        common=dict(expectedOfferingRevision=1,offeringId=SUB+'_'+str(i),subjectId=SUB)
        section='cycle_section_'+str(i)
        create('sections',dict(**common,id=section,groupName='C'+str(i),teacherId='cycle_D',periodId='cycle_sem_'+str(i),capacity=8))
        for user in STUDENTS:
            create('enrollments',dict(**common,id='cycle_enr_'+str(i)+user,studentId='cycle_'+user,sectionId=section))
    print('Altas',len(api(admin,'get',API+'enrollments')['enrollments']))
def enable(d):
    tut.path=TUTOR+SUB+'/tutors'
    for i in (1,2):
        offer=SUB+'_'+str(i)
        name='Tutor de física · ciclo '+str(i)
        profiles=api(d,'get','/api/v1/tutor/library?subjectId='+SUB+'&offeringId='+offer)['tutors']
        profile=next((row for row in profiles if row['name']==name),None)
        if not profile:profile=api(d,'post',tut.path,dict(name=name,audienceScope='ALL_SUBJECT',offeringId=offer))['profile']
        tut.active(d,profile['id'])
        print(name,'activo')
def openchat(r):
    r.goto('estudiante/tutor',True)
    r.click('[data-act=estTutorOpen][data-offering-id=cycle_fis_1]')
    r.wait('#sub-chat-inp')
    path=TUTOR+SUB+'/messages?offeringId=cycle_fis_1'
    before=api(r,'get',path)
    if not before.get('conversationId'):
        r.click('@estTutorNew',550)
        r.wait('#sub-chat-inp')
        before=api(r,'get',path)
    assert before.get('conversationId') and before.get('offeringId')=='cycle_fis_1'
    assert not before['messages']
    r.snap('antes-cierre')
    proof=dict(actor=r.actor,conversationId=before['conversationId'],offeringId=before['offeringId'],messages=len(before['messages']),events=r.events)
    (r.folder/'antes-cierre.json').write_text(json.dumps(proof,indent=1,ensure_ascii=False),'utf8')
    print('Conversación',r.actor,before['conversationId'])
def close(admin):
    for actor in STUDENTS:
        assert (ROOT/SUITE/actor/'antes-cierre.json').exists()
    result=api(admin,'patch',API+'periods/cycle_sem_1/lifecycle',dict(status='CLOSED',expectedRevision=1,reason='Fin del primer ciclo académico del laboratorio de física.'))['period']
    assert result['lifecycleStatus']=='CLOSED',result
    (OUT/'cierre.json').write_text(json.dumps(dict(period=result,at=now(),events=admin.events),indent=1,ensure_ascii=False),'utf8')
def check(r):
    r.goto('estudiante/tutor',True)
    old='[data-act=estTutorOpen][data-offering-id=cycle_fis_1]'
    current='[data-act=estTutorOpen][data-offering-id=cycle_fis_2]'
    r.wait(old)
    r.wait(current)
    assert r.loc(old).inner_text().strip()=='Consultar historial'
    r.snap('dos-ediciones')
    receipt=r.folder/'turno-documental.json'
    prior=json.loads((receipt if receipt.exists() else r.folder/'antes-cierre.json').read_text('utf8'))
    with r.p.expect_response(lambda res: '/cycle_fis/messages?' in res.url) as op:r.click(old)
    r.wait('[data-testid=tutor-readonly]')
    history=op.value.json()
    assert op.value.ok and history['conversationId']==prior['conversationId'] and history['offeringId']==prior['offeringId']
    assert r.loc('#sub-chat-inp').is_disabled() and r.loc('@estTutorSend').is_disabled() and not r.loc('@estTutorNew').count()
    r.event('historial anterior',prior['conversationId'],messages=len(history['messages']),offeringId=history['offeringId'])
    r.snap('historial')
    r.goto('estudiante/tutor',True)
    r.click(current)
    r.wait('#sub-chat-inp')
    assert r.loc('#sub-chat-inp').is_editable() and not r.loc('[data-testid=tutor-readonly]').count()
    r.fill('#sub-chat-inp','Consulta nueva del ciclo vigente')
    r.snap('vigente')
    r.fill('#sub-chat-inp','')
    r.goto('estudiante/tutor',True)
    r.click(old)
    r.wait('[data-testid=tutor-readonly]')
    if prior.get('question'):
        assert len(history['messages'])>=2
        r.see(prior['question'])
        r.see(prior['answer'])
        r.ok(37,'Consultar la conversación histórica y volver al ciclo vigente','Se conservaron la consulta y el rechazo por falta de fuentes. El primer período no admite escritura ni otra conversación. La edición vigente sí permite editar.')
    else:
        r.snap('solo-lectura-sin-turnos')
def main():
    p=argparse.ArgumentParser()
    p.add_argument('action',choices=['setup','test','check'])
    a=p.parse_args()
    OUT.mkdir(exist_ok=True,parents=True)
    SERVER.clear()
    SERVER.update(CYCLE)
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        try:
            if a.action=='setup':
                admin=login(b,'admin')
                register(admin)
                d=login(b,'D')
                enable(d)
                (OUT/'apertura.json').write_text(json.dumps(dict(admin=admin.events,teacher=d.events),indent=1,ensure_ascii=False),'utf8')
                return
            actors=[]
            if a.action=='test':admin=login(b,'admin')
            for actor in STUDENTS:
                r=login(b,actor)
                actors.append(r)
                if a.action=='test':
                    try:openchat(r)
                    except Exception as exc:r.bad('inicio-ciclo',exc);raise
            if a.action=='test':close(admin)
            for r in actors:
                try:check(r)
                except Exception as exc:r.bad('historial',exc);raise
        finally:b.close()
if __name__=='__main__':main()
