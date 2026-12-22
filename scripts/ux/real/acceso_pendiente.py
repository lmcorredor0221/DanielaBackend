"""D009 y E009. Consulta tras caída de una segunda instancia de la misma instalación."""
import json
import subprocess
import recorrido
import arranque as replica
from invitaciones import node

def main():
    salida=recorrido.ROOT/'concesion'
    salida.mkdir(exist_ok=True)
    replica.OUT=salida
    with replica.reserve() as s:
        port=s.getsockname()[1]
    recorrido.BASE=origin='http://127.0.0.1:'+str(port)
    perfiles=[]
    proceso=replica.launch_api(port,origin)
    try:
        replica.ready(proceso,port)
        with recorrido.sync_playwright() as pw:
            b=pw.chromium.launch()
            for role in ('D','E1','E2','E3'):
                grant=json.loads(subprocess.run([node,'scripts/ux/real/apoyo.cjs','pase',role],check=True,capture_output=True).stdout)['pilot']
                assert grant['status']=='ISSUED',grant['status']
                r=recorrido.Record(b,role,'concesion')
                perfiles.append(r)
                replica.track(r)
                r.goto('login?tenant=inst_andina&invitationId='+grant['invitationId']+'&purpose=POC_LOGIN')
                r.wait('form[data-submit=pilotGrantRedeem]')
                r.fill('form[data-submit=pilotGrantRedeem] input[name=email]',r.account['email'])
                r.fill('form[data-submit=pilotGrantRedeem] input[name=token]',grant['token'])
            proceso.terminate()
            proceso.wait(timeout=12)
            replica.log('api','/readyz','detenida',pid=proceso.pid)
            for r in perfiles:
                r.submit('pilotGrantRedeem')
                r.wait('@pilotGrantCheck')
                r.snap('pendiente')
                assert any(e['op']=='fallo de transporte' and e['target'].endswith('/pilot-grants/redeem') for e in r.events)
            proceso=replica.launch_api(port,origin)
            replica.ready(proceso,port)
            for r in perfiles:
                with r.p.expect_response(lambda response: response.url.endswith('/auth/me')) as res:
                    r.click('@pilotGrantCheck')
                assert res.value.status==401
                r.see('El acceso no fue confirmado')
                assert not r.loc('form[data-submit=pilotGrantRedeem]').count()
                assert sum(e['target'].endswith('/pilot-grants/redeem') for e in r.events)==1
                r.ok(9,'Consultar el resultado de un canje sin confirmación','Tras la parada de una réplica, el navegador detectó la interrupción real. Al volver el servicio, la consulta de sesión devolvió 401 y se pidió una nueva concesión sin repetir el código. El canje satisfactorio figura en el otro recibo.')
            b.close()
    finally:
        if proceso.poll() is None:
            proceso.terminate()
            proceso.wait(timeout=12)

if __name__=='__main__':
    main()
