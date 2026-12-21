"""Extracto de resultados reales del ejecutor, incluyendo los primeros fallos si hubo reintentos."""
import csv
import hashlib
import json
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT/"output/ux2/estudiante"
RECOVERY = ROOT/"test-results/recovery/ux2-estudiante"
SHOTS = ["H23-turno.jpg","H23-recarga.jpg","E048-guia.jpg","E049-historial.jpg","E069-comentario.jpg"]


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def capture_runs():
    runs = []
    latest = {}
    for receipt in sorted(RECOVERY.glob("*/run.json")):
        report=json.loads(receipt.read_text("utf8"))
        dest=OUT/"conectada"/report["runId"]
        dest.mkdir(exist_ok=True,parents=True)
        data={k:report.get(k) for k in ("runId","startedAt","finishedAt","status","cleanupState","specs","outputRoot","before","after")}
        data["sha256"]=sha(receipt)
        data["fingerprint"]=report["inputFingerprint"]["value"]
        data["compilacion_estable"]=(report["before"]==report.get("after")) if report.get("before") else None
        data["specifications"]=[]
        for spec in report.get("completedSpecs",[]):
            log=ROOT/spec["reporterPath"]
            events=[json.loads(line) for line in log.read_text("utf8").splitlines()]
            finished=[dict(titulo=r["titlePath"][-1],estado=r["status"],ms=r["durationMs"])
                      for r in events if r["type"]=="case_finished"]
            evidence={}
            for name in SHOTS:
                for shot in log.parent.rglob(name):
                    shutil.copyfile(shot,dest/name)
                    evidence[(dest/name).relative_to(OUT.parent).as_posix()]=sha(shot)
            check=dict(spec=spec["spec"],exit=spec["exitCode"],reporter=spec["reporterPath"],
                       sha256=sha(log),esperados=events[0]["expectedTests"],terminales=finished,capturas=evidence)
            latest[spec["spec"]]=check
            data["specifications"].append(check)
        runs.append(data)
    extract={"ejecuciones":runs,"ultimas_por_archivo":{}}
    for spec, data in latest.items():
        extract["ultimas_por_archivo"][spec]=dict(esperados=data["esperados"],
            aprobados=sum(row["estado"]=="passed" for row in data["terminales"]),salida=data["exit"])
    assert runs
    (OUT/"conectada/recibo.json").write_text(json.dumps(extract,ensure_ascii=False,indent=2),"utf8")
    print(json.dumps(extract["ultimas_por_archivo"],ensure_ascii=False,indent=2))
    assert all(r["cleanupState"]=="verified-by-withCluster" for r in runs)
    for run in runs:
        if run["compilacion_estable"] is False:
            print(run["runId"],"no válido como cierre por cambio de compilación")
            assert run["status"]=="FAIL"
    assert runs[-1]["status"]=="PASS" and runs[-1]["compilacion_estable"] is True
    assert set(latest)=={s["spec"] for s in runs[-1]["specifications"]}
    assert len(latest)==6 and sum(s["esperados"] for s in latest.values())==21
    assert set(latest)=={s for r in runs for s in r["specs"]}
    assert all(s["salida"]==0 and s["esperados"]==s["aprobados"] for s in extract["ultimas_por_archivo"].values())
    assert {Path(name).name for check in latest.values() for name in check["capturas"]}==set(SHOTS)


def validate_ui():
    rows=list(csv.DictReader((OUT/"casos.csv").open(encoding="utf-8-sig"),delimiter=";"))
    assert len(rows)==141
    assert {(r["agente"],r["id"]) for r in rows}=={(u,f"E{i:03}") for u in ["E1","E2","E3"] for i in range(27,74)}
    shots=0
    for row in rows:
        source=OUT.parent/row["evidencia"]
        detail=json.loads(source.read_text("utf8"))
        assert detail["estado"]==row["estado"]=="OK" and not detail["incidencias"]
        assert detail["agente"]==row["agente"] and detail["id"]==row["id"]
        paths=[source.parent/a[1] for a in detail["acciones_y_comprobaciones"] if a[0]=="captura"]
        assert paths and all(p.stat().st_size>1000 for p in paths)
        shots+=len(paths)
    print(len(rows),"casos UI simulada,",shots,"capturas comprobadas")


if __name__=="__main__":
    validate_ui()
    capture_runs()
