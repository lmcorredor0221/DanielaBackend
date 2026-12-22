"""Real API contract at the editor boundary. Use the authenticated browser's cookies."""
from recorrido import execute, BASE
from estudiante_publicar import content, api
from time import time


def validar(r):
    r.login()
    path='/api/v1/authoring/drafts'

    def send(method,url,body):
        with r.p.expect_response(lambda res:res.request.method==method and res.url==BASE+url) as op:
            try:
                api(r,method.lower(),url,body)
            except RuntimeError:
                pass
        response=op.value
        data=response.json()
        print(method,response.status,data.get("code"),str(data.get("issues",""))[:168],flush=True)
        return response.status,data

    def entrada():
        payload=content("Pregrado",int(time()*1000)+86400000*7)
        payload["title"]=payload["config"]["title"]="Geometría de validación · "+str(int(time()))
        return payload

    def invalid(payload):
        panel=payload["config"]["phases"][1]["items"][0]["supportPlan"]["graph"]["panels"][0]
        panel["parameters"]["a"]=0

    bad=entrada()
    invalid(bad)
    for method in ['POST','PUT']:
        if method=='PUT':
            good=entrada()
            st,data=send('POST',path,good)
            assert st in (200,201)
            item=data["draft"]
            path+='/'+item["id"]
            bad['expectedRevision']=item["revision"]
        st,data=send(method,path,bad)
        assert st==422 and data["issues"] and "parábola" in data["issues"][0]["message"]
    refreshed=api(r,'get',path)["draft"]
    assert refreshed["revision"]==item["revision"] and refreshed["config"]==item["config"]
    good.update(expectedRevision=refreshed["revision"])
    good["title"]=good["config"]["title"]="Geometría verificada"
    st,data=send('PUT',path,good)
    assert st==200 and data['draft']['revision']>item['revision']
    assert api(r,'get',path)["draft"]["title"]=="Geometría verificada"
    (r.folder/'regresion.json').write_text(__import__('json').dumps(r.events,indent=2),encoding='utf8')


if __name__=="__main__":
    execute("guardado",["D"],[validar])
