"""E041 en la segunda instancia, desconectada antes de iniciar el envío."""
import recorrido
import arranque as replica

def main():
    replica.OUT=recorrido.ROOT/'turnos'
    replica.OUT.mkdir(exist_ok=True)
    with replica.reserve() as s:
        port=s.getsockname()[1]
    recorrido.BASE=origin='http://127.0.0.1:'+str(port)
    perfiles=[]
    proceso=replica.launch_api(port,origin)
    try:
        replica.ready(proceso,port)
        with recorrido.sync_playwright() as pw:
            b=pw.chromium.launch()
            for role in ('E1','E2','E3'):
                r=recorrido.Record(b,role,'turnos')
                perfiles.append(r)
                replica.track(r)
                r.login()
                r.tab('tutor')
                r.click('[data-act=estTutorOpen][data-id=sub_math]')
                from estudiante_publicar import api
                r.wait('#est-tutor-select')
                options=api(r,'get','/api/v1/tutor/subjects/sub_math/tutors')['tutors']
                selected=next(o for o in options if o['type']=='SUBJECT')
                r.select('#est-tutor-select',selected['id'])
                r.wait('#sub-chat-inp')
                r.p.wait_for_load_state('networkidle')
                r.fill('#sub-chat-inp','¿Qué representa la constante de proporcionalidad?')
                assert r.p.url.startswith(origin+'/')
            proceso.terminate()
            proceso.wait(timeout=12)
            replica.log('api','/readyz','detenida',pid=proceso.pid)
            for r in perfiles:
                assert proceso.poll() is not None
                r.click('@estTutorSend')
                r.p.locator('[data-act=estTutorRecover]').last.wait_for(timeout=18000)
                r.see('Se perdió la conexión')
                r.snap('pendiente')
                assert any(e['op']=='fallo de transporte' and e['target'].endswith('/tutor/subject/chat') for e in r.events)
            proceso=replica.launch_api(port,origin)
            replica.ready(proceso,port)
            for r in perfiles:
                button=r.p.locator('[data-act=estTutorRecover]').last
                turn=button.get_attribute('data-request-id')
                with r.p.expect_response(lambda res: '/turns/'+turn in res.url) as res:
                    r.click(button)
                print(r.actor,res.value.status,res.value.json().get('code'),flush=True)
                assert res.value.status==404 and res.value.json()['code']=='TURN_NOT_FOUND'
                r.see('No se reenvió')
                assert not any(e['op']=='POST' and e['target'].endswith('/tutor/subject/chat') for e in r.events)
                r.ok(41,'Consultar el estado de un turno tras un corte real','La réplica estaba detenida al enviar. Al recuperarse, la consulta del mismo identificador devolvió HTTP 404 y TURN_NOT_FOUND. La pantalla advirtió que no se reenvió la consulta.')
            b.close()
    finally:
        if proceso.poll() is None:
            proceso.terminate()
            proceso.wait(timeout=12)
if __name__=='__main__':main()
