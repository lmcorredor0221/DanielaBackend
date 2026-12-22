"""Browser trace and case ledger for the production build with isolated test accounts."""
import csv, tempfile
import json
import re
import sys
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

ROOT = Path("output/ux3")
SERVER = json.loads((Path(tempfile.gettempdir()) / "daniela-ux3-class/runtime.json").read_text())
BASE = SERVER["url"]
assert urlsplit(BASE).hostname == "127.0.0.1"
HEAD = ("id", "agente", "tipo", "estado", "objetivo", "observado", "evidencia")


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


class Record:
    def __init__(self, browser, actor, suite):
        self.actor = actor
        self.role = "docente" if actor == "D" else "estudiante"
        self.folder = ROOT / suite / actor
        self.folder.mkdir(parents=True, exist_ok=True)
        self.account = SERVER["accounts"][actor]
        self.events = []
        self.errors = []
        self.rows = {}
        self.b = browser
        self.c = None
        self.group = ""
        self.session = None
        self.new()

    def new(self):
        if self.c:
            self.c.close()
        self.c = self.b.new_context(locale="es-CO", viewport={"width": 1440, "height": 960},
                                    reduced_motion="reduce")
        self.p = self.c.new_page()
        self.p.set_default_timeout(8500)
        self.p.on("pageerror", lambda err: self.errors.append(str(err)[:180]))
        self.p.on("dialog", lambda d: (self.event("confirmar", d.message[:95]), d.accept()))
        self.p.on("response", self.response)

    def response(self, res):
        url = urlsplit(res.url)
        if url.path.startswith("/api/"):
            self.event(res.request.method, url.path, status=res.status, request_id=res.headers.get("x-request-id"))

    def event(self, op, element, **kwargs):
        self.events.append(dict(at=now(), op=op, target=element, **kwargs))

    def goto(self, hashpath, hard=False):
        self.event("abrir", hashpath.split("?")[0])
        if hard:
            self.p.goto("about:blank")
        self.p.goto(BASE + "/#/" + hashpath, wait_until="domcontentloaded")
        self.p.wait_for_timeout(250)

    def loc(self, what):
        if not isinstance(what, str):
            return what
        if what.startswith("@"):
            what = '[data-act="' + what[1:] + '"]'
        return self.p.locator(what).filter(visible=True).first

    def click(self, what, delay=180):
        loc = self.loc(what)
        self.event("clic", str(what)[:130])
        loc.click()
        self.p.wait_for_timeout(delay)

    def fill(self, what, value):
        self.event("escribir", str(what)[:110])
        self.loc(what).fill(value)

    def select(self, what, value):
        self.event("seleccionar", str(what)[:110], value=value)
        self.loc(what).select_option(value)
        self.p.wait_for_timeout(160)

    def submit(self, key):
        self.click(f'form[data-submit="{key}"] [type="submit"]')

    def wait(self, what):
        self.loc(what).wait_for(state="visible", timeout=8000)

    def see(self, text):
        self.p.get_by_text(text, exact=False).filter(visible=True).first.wait_for(timeout=6000)

    def text(self):
        return self.p.locator("body").inner_text()

    def act(self):
        return self.p.locator('button:visible,select:visible,input:visible,textarea:visible,a:visible').evaluate_all(
            """es=>es.map(e=>[e.tagName,e.dataset.act||e.dataset.go||e.name||e.id||'',
            (e.innerText||e.title||e.placeholder||'').slice(0,52),e.disabled?'off':''].join(' ')).join('\\n')""")

    def tab(self, route):
        self.click(f'#side [data-go="{self.role}/{route}"]')
        self.p.wait_for_url("**/#/" + self.role + "/" + route + "**")
        self.p.wait_for_timeout(400)

    def bad(self, name, exc):
        print(self.actor, name, type(exc).__name__, str(exc)[:240], flush=True)
        print(self.events[-5:],self.errors,flush=True)
        traceback.print_exc(limit=3)
        try:
            self.snap("incidente_" + name)
            print(self.act()[-1800:], flush=True)
        except Exception:
            pass

    def snap(self, name):
        self.p.wait_for_timeout(130)
        self.p.screenshot(path=self.folder / (name + ".jpg"), quality=82)
        (self.folder / (name + ".txt")).write_text(self.text(), encoding="utf8")

    def ok(self, n, goal, result, mode="Navegador sobre producción local"):
        code = self.actor[0] + str(n).zfill(3)
        self.snap(code)
        receipt = self.folder / (code + ".json")
        record = dict(id=code, agente=self.actor, tipo=mode, estado="OK", objetivo=goal,
                      observado=result, evidencia=receipt.relative_to(ROOT).as_posix())
        if self.errors: raise RuntimeError(self.errors)
        receipt.write_text(json.dumps(dict(**record, at=now(), ruta=self.p.url.split("#")[-1].split("?")[0],
            pantalla=code + ".jpg", texto=code + ".txt", navegador=self.b.version, acciones=self.events,
            excepciones=self.errors), ensure_ascii=False, indent=1), encoding="utf8")
        self.rows[code] = record
        print(self.actor, code, result[:75], flush=True)
        self.flush()

    def flush(self):
        with (self.folder / "casos.csv").open("w", encoding="utf-8-sig", newline="") as f:
            w = csv.DictWriter(f, fieldnames=HEAD, delimiter=";")
            w.writeheader()
            w.writerows(self.rows.values())

    def login(self, capture=False):
        reused = bool(self.session and not capture)
        if reused:
            self.c.add_cookies(self.session)
            self.goto(self.role+("/sections" if self.actor=="D" else "/subjects"), True)
        else:
            self.goto("login?tenant=inst_andina", True)
            self.wait("@loginManualMode")
            self.p.wait_for_load_state("networkidle")
            self.click("@loginManualMode")
            self.fill('input[name="tenant"]', SERVER["tenant"])
            self.submit("loginTenant")
            self.wait("form[data-submit=loginLocal]")
            if capture:
                self.ok(4, "Elegir la institución", "Se ofrece el formulario institucional local para el aula solicitada.")
            self.fill("input[name=email]", self.account["email"])
            for attempt in range(4):
                self.fill("input[name=password]", self.account["password"])
                with self.p.expect_response(lambda resp: resp.url.endswith('/auth/local/login')) as op:
                    self.submit("loginLocal")
                if op.value.status!=429:
                    assert op.value.ok, op.value.status
                    break
                wait=int(op.value.headers.get('retry-after','60'))
                self.p.wait_for_timeout((wait+1)*1000)
            if not capture:
                self.session = self.c.cookies()
        self.wait("#side")
        if reused:
            self.wait("#side a.navl")
            self.p.wait_for_timeout(500)
            if not self.p.get_by_role("button", name="Explorar por mi cuenta").count():return
        self.see("Explorar por mi cuenta")
        if capture:
            self.ok(5, "Iniciar con contraseña", "Se abrió la bienvenida y el área de " + self.role + ".")
        self.click(self.p.get_by_role("button", name="Explorar por mi cuenta"))
        self.wait("#side a.navl")
        if capture:
            assert self.role in self.p.url and "Explorar por mi cuenta" not in self.text()
            self.ok(17, "Elegir exploración autónoma", "La bienvenida se cerró y dejó la navegación disponible.")


def execute(suite, actors, jobs):
    errors = []
    with sync_playwright() as pw:
        b = pw.chromium.launch()
        for actor in actors:
            r = Record(b, actor, suite)
            for job in jobs:
                if sys.argv[1:] and job.__name__ not in sys.argv[1:]:
                    continue
                r.events = []
                r.errors = []
                r.new()
                try:
                    job(r)
                except Exception as exc:
                    errors.append(actor+" "+job.__name__)
                    r.bad(job.__name__, exc)
            r.c.close()
        b.close()
    if errors:
        raise SystemExit(", ".join(errors))
