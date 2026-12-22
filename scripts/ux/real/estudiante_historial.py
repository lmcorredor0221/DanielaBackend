"""Aula adicional real, solo en la institución local de prueba y por operaciones ordinarias."""
import json, argparse
from recorrido import ROOT, Record, sync_playwright, now
from estudiante_publicar import SUITE, api
OUT=ROOT/SUITE/'laboratorio'
SUB='ux3_mecanica'
SEC='ux3_seccion_mec'
CID='ux3_c_masa'
ACTORS=['E1','E2','E3']
ACA='/api/v1/academic/'
def setup(admin,do_check):
    def create(path,data):
        current=api(admin,'get',ACA+path)[path]
        if any(item['id']==data['id'] for item in current):return
        result=api(admin,'post',ACA+path,data)
        assert result.get('success')
        print('Creado',data['id'])
    create('subjects',dict(id=SUB,code='MEC23',name='Mecánica de laboratorio',facultyId='fac_1',credits=3,gradeLevel='Pregrado'))
    create('sections',dict(id=SEC,subjectId=SUB,groupName='LAB',teacherId='usr_D',periodId='sem_1',capacity=10))
    def register(actor):
        data=dict(id='ux3_enr_mec_'+actor,subjectId=SUB,studentId='usr_'+actor,sectionId=SEC)
        create('enrollments',data)
        row=next(e for e in api(admin,'get',ACA+'enrollments')['enrollments'] if e['id']==data['id'])
        assert row['subject_id']==SUB and row['student_id']==data['studentId']
        return row
    if do_check:
        probe=register('E5')
        if probe['section_id']==SEC:
            api(admin,'put',ACA+'enrollments/'+probe['id']+'/section',dict(sectionId=None))
        after=register('E5')
        assert not after['section_id']
        print('Matrícula tras retirar del grupo de prueba:',after['status'])
        return dict(enrollment=after['id'],previousSection=after['previous_section_id'],status=after['status'],section=None)
    rows=[register(actor) for actor in ACTORS]
    assert all(row['status']=='ACTIVE' and row['section_id']==SEC for row in rows)
    return dict(active=[row['id'] for row in rows])
def curriculum(d):
    url=ACA+'subjects/'+SUB+'/curriculum'
    comps=api(d,'get',url)['competencies']
    if not any(c['id']==CID for c in comps):
        assert api(d,'post',url+'/competencies',dict(id=CID,name='Medir masas por comparación',description='Despejar la masa de un conjunto de elementos idénticos en una balanza.'))['competency']['id']==CID
    return dict(competency=CID)
def run():
    p=argparse.ArgumentParser()
    p.add_argument('action',choices=['check','open','curriculum'])
    args=p.parse_args()
    OUT.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        try:
            actor='D' if args.action=='curriculum' else 'admin'
            r=Record(b,actor,SUITE)
            if actor=='admin':r.role='admin'
            try:r.login()
            except Exception:
                if not (actor=='admin' and r.p.locator('#side a.navl').count() and '/admin/' in r.p.url):raise
            evidence=curriculum(r) if actor=='D' else setup(r,args.action=='check')
            print(evidence)
            (OUT/(args.action+'.json')).write_text(json.dumps(dict(at=now(),events=r.events,**evidence),ensure_ascii=False,indent=2),'utf8')
        finally:b.close()
if __name__=='__main__':run()
