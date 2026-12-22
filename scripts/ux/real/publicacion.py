"""A real ungraded assignment for each valid representation of absent curricular links."""
import time, json
from recorrido import execute
from estudiante_publicar import api, content


def publicar(r):
    r.login()
    for explicit in [False,True]:
        kind="explícitas" if explicit else "omitidas"
        inp=content("Pregrado",int(time.time()*1000)+86400000*7)
        inp["publication"].update(weight=0,isGraded=False,targetSectionIds=["ux_section_3"])
        cfg=inp["config"]
        inp["title"]=cfg["title"]="Asociaciones "+kind+" · práctica de masas"
        for phase in cfg['phases']:
            for item in phase["items"]:
                for field in ('conceptIds','learningObjectiveIds','curriculumCriterionIds'):
                    if explicit:item['curriculum'][field]=[]
                    else:item['curriculum'].pop(field,None)
        path='/api/v1/authoring/drafts'
        d=api(r,'post',path,inp)['draft']
        path+='/'+d['id']
        for stage,params in [('pedagogical-welcome/manual',dict(opening='Verifica la masa de cada grupo de objetos mediante la operación inversa.')),('review',dict(method='TEACHER',teacherConfirmed=True)),('prepare-publication',{}),('approve',{}),('publish',{})]:
            if stage=='approve':params.update(contentHash=d['contentHash'])
            res=api(r,'post',path+'/'+stage,dict(expectedRevision=d['revision'],**params))
            d=res.get("draft",res)
            print(kind,stage,d.get('status'),flush=True)
        assert d['status']=='PUBLISHED' and d['assignedSectionsCount']==1
        (r.folder/('publicacion-'+kind+'.json')).write_text(json.dumps(dict(estado=d['status'],id=d["workshopId"],acciones=r.events),indent=2),encoding='utf8')


if __name__=='__main__':
    execute('contrato',['D'],[publicar])
