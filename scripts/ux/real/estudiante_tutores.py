"""Asignaciones pedagógicas reales. No se envían mensajes ni se inicia una vista previa de IA."""
import json,uuid,argparse
from recorrido import ROOT, Record, sync_playwright
from estudiante_publicar import SUITE,api,SUBJECT,SECTION
OUT=ROOT/SUITE/'serie'
path='/api/v1/tutor/subjects/'+SUBJECT+'/tutors'
name='Práctica de comprobación'
def library(r):
    return api(r,'get','/api/v1/tutor/library?subjectId='+SUBJECT)['tutors']
def check(r):
    for row in library(r):
        viewers=api(r,'get',path+'/'+row['id']+'/assignments')['assignments']
        print(row['id'],row['name'],row['status'],row.get('type'),[(v['studentId'],v['status'],v.get('sourcePlanId')) for v in viewers])
def active(r,profile_id):
    url=path+'/'+profile_id
    info=api(r,'get',url+'/draft')
    if info['profile']['status']=='ACTIVE':return
    draft=info.get('draft')
    if not info.get('exists'):
        config=draft['config']
        if info['profile']['name']==name:
            config=dict(config,objective='Comprobar una igualdad por sustitución del valor obtenido sin anticipar la solución al alumno.')
        draft=api(r,'put',url+'/draft',dict(config=config,expectedRevision=0,expectedBaseVersionNumber=info['profile']['currentVersionNumber']))['draft']
    response=api(r,'post',url+'/activate',dict(expectedRevision=draft['revision'],requestId=uuid.uuid4().hex))
    assert response.get('activated') and response['profile']['status']=='ACTIVE'
def second(r):
    existing=next((t for t in library(r) if t['name']==name),None)
    profile=existing or api(r,'post',path,dict(name=name,audienceScope='SELECTED_STUDENTS'))['profile']
    active(r,profile['id'])
    url=path+'/'+profile['id']+'/assignments'
    wanted={'usr_E1','usr_E2','usr_E3'}
    assigned=lambda:{a['studentId'] for a in api(r,'get',url)['assignments'] if a['status'] in ('ASSIGNED','IN_PROGRESS')}
    missing=wanted-assigned()
    if missing:api(r,'post',url,dict(sectionId=SECTION,studentIds=sorted(missing)))
    assert assigned()>=wanted
    print('Segundo perfil activo',profile['id'])
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('--second',action='store_true')
    p.add_argument('--activate',nargs='*',default=[])
    args=p.parse_args()
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        try:
            d=Record(b,'D',SUITE)
            d.login()
            check(d)
            if args.second:second(d)
            for aid in args.activate:
                assert any(a['id']==aid and a['type']=='REINFORCEMENT' for a in library(d))
                active(d,aid)
                for row in api(d,'get',path+'/'+aid+'/assignments')['assignments']:
                    if row['status']=='PENDING_REVIEW' and row['studentId'] in ('usr_E2','usr_E3') and row.get('sourcePlanId') and row['sectionId']==SECTION:
                        api(d,'patch','/api/v1/tutor/subjects/'+SUBJECT+'/tutor-assignments/'+row['id'],
                            dict(status='ASSIGNED',expectedUpdatedAt=int(row['updatedAt'])))
            check(d)
            OUT.mkdir(parents=True,exist_ok=True)
            dest=OUT/('aceptacion.json' if args.activate else 'segundo-tutor.json')
            dest.write_text(json.dumps(d.events,ensure_ascii=False,indent=2),'utf8')
        finally:
            b.close()
