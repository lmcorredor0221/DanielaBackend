"""Arranque escalonado de los archivos de producción y una réplica local de API.

El host inicial sirve el índice y sus dependencias directas (incluido login.js).
Los módulos del manifiesto se suministran desde otro servidor HTTP del mismo dist.
Los destinos apagados originan errores TCP auténticos, sin respuestas sustitutas.
"""
import os,sys,json,tempfile,subprocess,socket,threading,time,shutil
from pathlib import Path
from urllib.parse import urlsplit,unquote
from http.client import HTTPConnection
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
import recorrido
from recorrido import Record,ROOT,SERVER,now,sync_playwright

LOCAL='127.0.0.1'
DIST=Path('dist').resolve(strict=True)
TMP=Path(tempfile.gettempdir())/'daniela-ux3-class'
OUT=ROOT/'arranque'
OUT.mkdir(parents=True,exist_ok=True)
LOG=[]
LOCK=threading.Lock()
IDX='/js/role-manifest.json'
MANIFEST=json.loads((DIST/IDX[1:]).read_text('utf8'))
def modulepath(v):
    return '/'+(v if isinstance(v,str) else v['path'])
MODULES={IDX}
for arr in [MANIFEST['shared'],*MANIFEST['roles'].values()]:
    MODULES.update(modulepath(v) for v in arr)
assert '/js/views/auth/login.js' not in MODULES
assert all((DIST/path[1:]).is_file() for path in MODULES)

def log(service,path,status,**metadata):
    with LOCK:
        LOG.append(dict(at=now(),service=service,path=path,status=status,**metadata))
        (OUT/'servicios.json').write_text(json.dumps(LOG,ensure_ascii=False,indent=1),encoding='utf8')

def reserve():
    sock=socket.socket()
    sock.bind((LOCAL,0))
    return sock

class FileHandler(SimpleHTTPRequestHandler):
    def __init__(self,*args):
        super().__init__(*args,directory=str(DIST))
    def log_message(self,*args):
        pass
    def do_GET(self):
        path=unquote(urlsplit(self.path).path)
        if not (path or '/').startswith('/') or '\\' in path or any(p.startswith('.') for p in path.split('/')):
            self.close_connection=True
            return
        if path=='/':path='/index.html'
        disk=(DIST/path.lstrip('/')).resolve()
        if not disk.is_relative_to(DIST) or disk.is_dir():
            self.close_connection=True
            return
        super().do_GET()

class Origin(FileHandler):
    def forward(self,dest,port):
        addr=urlsplit(self.path)
        assert not addr.scheme and not addr.hostname
        headers={k:v for k,v in self.headers.items() if k.lower() not in ('connection','proxy-connection','keep-alive','transfer-encoding')}
        payload=self.rfile.read(int(self.headers.get('content-length','0')))
        client=HTTPConnection(LOCAL,port,timeout=12)
        try:
            client.request(self.command,self.path,payload or None,headers)
            resp=client.getresponse()
            data=resp.read()
            self.send_response_only(resp.status,resp.reason)
            for key,value in resp.getheaders():
                if key.lower() not in ('connection','keep-alive','transfer-encoding','content-length'):
                    self.send_header(key,value)
            self.send_header('Content-Length',str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            log(dest,addr.path,resp.status,puerto=port)
        except ConnectionRefusedError as error:
            log(dest,addr.path,'ECONNREFUSED',puerto=port,errno=error.errno)
            self.close_connection=True
        except (ConnectionResetError,BrokenPipeError,ConnectionAbortedError) as error:
            log(dest,addr.path,type(error).__name__,puerto=port)
            self.close_connection=True
        finally:
            client.close()
    def do_GET(self):
        path=urlsplit(self.path).path
        if path.startswith('/api/'):
            self.forward('api',self.server.apiport)
        elif path in MODULES:
            self.forward('vistas',self.server.viewsport)
        else:
            super().do_GET()
    def do_POST(self):
        assert urlsplit(self.path).path.startswith('/api/')
        self.forward('api',self.server.apiport)
    do_PUT=do_PATCH=do_DELETE=do_OPTIONS=do_POST

def launch_http(server):
    t=threading.Thread(target=server.serve_forever,daemon=True)
    t.start()

def launch_api(port,origin):
    state=json.loads((TMP/'session.json').read_text('utf8'))
    env=state['env']
    for key in ['DATABASE_URL','APP_DATABASE_URL','PG_BOSS_DATABASE_URL']:
        db=urlsplit(env[key])
        assert db.hostname==LOCAL and db.path=='/ux3'
    assert env['HOST']==LOCAL and env['NODE_ENV']=='production' and env['AUTH_MODE']=='local'
    assert str(port)!=str(env['PORT']) and origin!=state['url']
    blank=TMP/'replica-no-env'
    assert not blank.exists()
    env.update(PORT=str(port),ALLOWED_ORIGINS=origin,PUBLIC_AUTH_ORIGIN=origin,DOTENV_CONFIG_PATH=str(blank))
    names='path userprofile localappdata windir systemroot temp tmp appdata comspec pathext psmodulepath programdata programfiles username'.split()
    light={k:v for k,v in os.environ.items() if k.lower() in names}
    return subprocess.Popen([shutil.which('node'),'apps/api/dist/server.js'],env={**light,**env},
        creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0),
        stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)

def ready(api,port):
    for _ in range(100):
        assert api.poll() is None,'La réplica no arrancó'
        conn=HTTPConnection(LOCAL,port,timeout=2)
        try:
            conn.request('GET','/readyz')
            res=conn.getresponse()
            if res.status==200:
                log('api','/readyz',200,puerto=port,pid=api.pid)
                return
        except (ConnectionError,TimeoutError):pass
        finally:conn.close()
        time.sleep(.3)
    raise RuntimeError('Réplica sin disponibilidad')

def track(r):
    def failed(req):
        path=urlsplit(req.url).path
        r.event('fallo de transporte',path,error=req.failure)
    def response(res):
        path=urlsplit(res.url).path
        if path in MODULES:r.event('módulo',path,status=res.status)
    r.p.on('requestfailed',failed)
    r.p.on('response',response)

def start(r):
    track(r)
    r.goto('login?tenant=inst_andina')
    r.p.locator('[data-act=authRetry]').first.wait_for(state='visible',timeout=25000)
    assert any(event['op']=='fallo de transporte' and event['target']=='/api/v1/auth/me' for event in r.events)
    assert not r.loc('#side').count()
    r.snap(r.actor[0]+'011-antes')

def sign_in(r):
    r.event('servicio iniciado','réplica API')
    r.click('@authRetry')
    r.p.wait_for_load_state('networkidle')
    r.wait('@loginManualMode')
    assert not r.loc('@authRetry').count(),r.text()[:580]
    assert any(v['target']=='/api/v1/auth/me' and v.get('status')==401 for v in r.events)
    r.click('@loginManualMode')
    r.fill('input[name=tenant]',SERVER['tenant'])
    r.submit('loginTenant')
    r.wait('form[data-submit=loginLocal]')
    r.fill('input[name=email]',r.account['email'])
    r.fill('input[name=password]',r.account['password'])
    with r.p.expect_response(lambda resp:resp.url.endswith('/auth/local/login')) as result:
        r.submit('loginLocal')
    assert result.value.ok,result.value.status
    r.wait('@routeViewsRetry')
    if r.p.get_by_role('button',name='Explorar por mi cuenta').is_visible():
        r.click(r.p.get_by_role('button',name='Explorar por mi cuenta'))
    r.wait('@routeViewsRetry')
    assert any(v['target']=='/api/v1/auth/me' and v.get('status')==200 for v in r.events)
    assert any(v['op']=='fallo de transporte' and v['target']==IDX for v in r.events)
    assert '/'+r.role+'/' in r.p.url
    r.ok(11,'Reintentar la inicialización después de iniciar el servicio de acceso','Se ejercitó el reintento tras la conexión fallida a auth/me. La API reconoció la sesión vacía, aceptó las credenciales de prueba y confirmó el perfil. Las vistas seguían pendientes.')
    r.snap(r.actor[0]+'014-antes')

def views(r):
    r.event('servicio iniciado','módulos del manifiesto')
    r.click('@routeViewsRetry')
    r.wait('#side a.navl')
    assert not r.loc('@routeViewsRetry').count()
    loaded={v['target'] for v in r.events if v['op']=='módulo' and v['status']==200}
    expected={IDX}|{modulepath(v) for v in MANIFEST['shared']+MANIFEST['roles'][r.role]}
    assert expected==loaded,(expected-loaded,loaded-expected)
    assert r.p.url.endswith('/'+r.role+'/'+('sections' if r.actor=='D' else 'subjects'))
    assert len(r.p.locator('#side [data-go^="'+r.role+'/"]').all())>1
    r.ok(14,'Reintentar la carga de la navegación','Se recuperó el manifiesto tras iniciar el servicio de vistas y se cargaron los '+str(len(loaded)-1)+' módulos compartidos y del perfil '+r.role+'. El menú se habilitó sin nueva autenticación.')

def run():
    with reserve() as a,reserve() as v,ThreadingHTTPServer((LOCAL,0),Origin) as origin:
        port=origin.apiport=a.getsockname()[1]
        viewsport=origin.viewsport=v.getsockname()[1]
        recorrido.BASE='http://'+LOCAL+':'+str(origin.server_port)
        replica=server=None
        launch_http(origin)
        log('estático','/index.html','iniciado',puerto=origin.server_port)
        try:
            with sync_playwright() as pw:
                browser=pw.chromium.launch()
                records=[Record(browser,actor,'arranque') for actor in ('D','E1','E2','E3')]
                try:
                    for r in records:
                        print('Estático',r.actor,flush=True)
                        start(r)
                    assert any(v['service']=='api' and v['status']=='ECONNREFUSED' for v in LOG)
                    a.close()
                    replica=launch_api(port,recorrido.BASE)
                    ready(replica,port)
                    for r in records:
                        print('Acceso',r.actor,flush=True)
                        sign_in(r)
                    assert any(v['service']=='vistas' and v['status']=='ECONNREFUSED' for v in LOG)
                    v.close()
                    server=ThreadingHTTPServer((LOCAL,viewsport),FileHandler)
                    launch_http(server)
                    log('vistas',IDX,'iniciado',puerto=viewsport)
                    for r in records:
                        print('Navegación',r.actor,flush=True)
                        views(r)
                except Exception as exc:
                    r.bad('arranque',exc)
                    raise
                finally:browser.close()
        finally:
            if server:
                server.shutdown()
                server.server_close()
            if replica:
                if replica.poll() is None:replica.terminate()
                replica.wait(timeout=10)
            origin.shutdown()
            log('réplica','/','apagada',api=port,estatico=origin.server_port,vistas=viewsport)

if __name__=='__main__':run()
