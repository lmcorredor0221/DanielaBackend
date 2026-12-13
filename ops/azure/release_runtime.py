#!/usr/bin/env python3
"""Publish an image to an already configured runtime. No provisioning or SQL."""
import argparse
import copy
import hashlib
import json
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path

def az(*args):
    p = subprocess.run(["az", *args, "--output", "json", "--only-show-errors"], capture_output=True, text=True)
    if p.returncode:
        # Never echo a remote response that might include configuration values.
        raise RuntimeError("Azure command failed: " + " ".join(args[:2]))
    return json.loads(p.stdout) if p.stdout.strip() else {}

def validate(app, env):
    props = app["properties"]
    expected = "/subscriptions/" + env["AZURE_SUBSCRIPTION_ID"] + "/resourceGroups/" + env["AZURE_RESOURCE_GROUP"]
    assert app["id"].lower() == (expected + "/providers/Microsoft.App/containerApps/" + env["AZURE_CONTAINER_APP_NAME"]).lower(), "Unexpected app"
    actual_environment = props.get("environmentId") or props.get("managedEnvironmentId", "")
    assert actual_environment.lower() == (expected + "/providers/Microsoft.App/managedEnvironments/" + env["AZURE_CONTAINER_APPS_ENVIRONMENT"]).lower(), "Unexpected environment"
    assert props.get("workloadProfileName") in (None, "Consumption"), "Consumption required"
    config = props["configuration"]
    ingress = config.get("ingress") or {}
    assert ingress.get("external") and not ingress.get("allowInsecure") and ingress.get("targetPort") == 3000, "HTTPS ingress required"
    identities = app.get("identity", {}).get("userAssignedIdentities") or {}
    restrictions = {s["identity"].lower():s["lifecycle"] for s in config.get("identitySettings", [])}
    assert identities and all(restrictions.get(i.lower()) == "None" for i in identities), "Runtime must not retrieve other process credentials through managed identity"
    assert 1 <= props["template"]["scale"]["minReplicas"] <= props["template"]["scale"]["maxReplicas"] <= 2, "Unexpected scale"
    containers = {c["name"]:c for c in props["template"]["containers"]}
    assert {"api", "platform"} <= containers.keys(), "API and platform required"
    assert set(containers) <= {"api", "platform", "worker", "probe", "embeddings"}, "Unknown runtime process"
    settings = {c:{v["name"]:v for v in data.get("env", [])} for c,data in containers.items()}
    api = settings["api"]
    for key,value in {"NODE_ENV":"production","AI_MODE":"live","ENABLE_DEMO_ENDPOINTS":"false","PUBLIC_AUTH_ORIGIN":"https://daniela.ruwastudio.co","PG_BOSS_CREATE_SCHEMA":"false"}.items():
        assert api.get(key, {}).get("value") == value, "Missing runtime setting: " + key
    secrets = {s["name"] for s in config.get("secrets", [])}
    for key in ("APP_DATABASE_URL","PG_BOSS_DATABASE_URL","JWT_SECRET","SESSION_SECRET","APP_KEK","AUTH_ACCESS_HMAC_KEYS_JSON"):
        assert api.get(key, {}).get("secretRef") in secrets, "Missing secret reference: " + key
    assert not ({"PLATFORM_DATABASE_URL","PLATFORM_JWT_SECRET","MIGRATION_DATABASE_URL"} & api.keys()), "Institutional API has privileged credentials"
    assert settings["platform"].get("PLATFORM_HOST", {}).get("value") == "127.0.0.1", "Platform must remain loopback"
    if env["COMPONENT"] == "frontend":
        assert app.get("tags", {}).get("ruwaBackendSha") == env["SOURCE_REF"], "Frontend release cannot silently change backend"
    assert re.fullmatch(r"[a-z0-9]+\.azurecr\.io/daniela@sha256:[0-9a-f]{64}",env["IMAGE_DIGEST"]), "Immutable private registry image required"
    assert env["IMAGE_DIGEST"].startswith(env["AZURE_REGISTRY_NAME"]+".azurecr.io/"), "Unexpected registry"
    return containers

def prepare(app, env):
    containers = validate(app, env)
    template = copy.deepcopy(app["properties"]["template"])
    updated = {"api"} if env["COMPONENT"] == "frontend" else set(containers) - {"embeddings"}
    for c in template["containers"]:
        c.get("resources", {}).pop("ephemeralStorage", None)
        if c["name"] in updated:
            c["image"] = env["IMAGE_DIGEST"]
        if c["name"] == "embeddings" and env["COMPONENT"] == "backend" and env.get("EMBEDDINGS_IMAGE_DIGEST"):
            digest = env["EMBEDDINGS_IMAGE_DIGEST"]
            assert re.fullmatch(re.escape(env["AZURE_REGISTRY_NAME"])+r"\.azurecr\.io/daniela-embeddings@sha256:[0-9a-f]{64}", digest), "Unexpected embeddings image"
            c["image"] = digest
    if env["COMPONENT"] == "backend":
        for c in template["containers"]:
            if c["name"] == "worker":
                prepare_institutional_worker(c)
            elif c["name"] == "probe":
                set_container_env(c,"DB_POOL_MAX","1")
                set_container_env(c,"PG_BOSS_POOL_MAX","2")
            elif c["name"] == "api":
                set_container_env(c,"DB_POOL_MAX","3")
                set_container_env(c,"STUDENT_INTERACTION_POOL_MAX","2")
    template["revisionSuffix"] = ("r"+env["GITHUB_RUN_ID"]+"-"+env["COMPONENT"])[:64]
    tags = dict(app.get("tags") or {})
    tags.update(ruwaBackendSha=env["SOURCE_REF"],ruwaFrontendSha=env["EFFECTIVE_FRONTEND"],ruwaRunId=env["GITHUB_RUN_ID"])
    return {"properties":{"template":template},"tags":tags}

def public_state(app):
    p=app["properties"]
    return {"revision":p.get("latestRevisionName"),"readyRevision":p.get("latestReadyRevisionName"),"images":{c["name"]:c["image"] for c in p["template"]["containers"]},"tags":app.get("tags",{})}

def set_container_env(container, name, value):
    values=container.setdefault("env",[])
    match=next((item for item in values if item.get("name")==name),None)
    if match is None:
        values.append({"name":name,"value":value})
    else:
        match.pop("secretRef",None)
        match["value"]=value

def prepare_institutional_worker(container):
    # Atomically remove the fixed first-tenant pin as the transversal dispatcher ships.
    container["env"]=[item for item in container.get("env",[]) if item.get("name")!="OUTBOX_TENANT_ID"]
    values={item.get("name"):item for item in container.get("env",[])}
    event_types=[item.strip() for item in values.get("OUTBOX_EVENT_TYPES",{}).get("value","").split(",") if item.strip()]
    allowed={"evaluate_evidence","authoring_generation","document_ingestion","curriculum_import","reinforcement_validation_ready","roster_import","academic_rollover","knowledge_embedding","notify"}
    assert set(event_types)<=allowed, "Unexpected institutional worker event type"
    if "notify" in event_types:
        assert values.get("NOTIFICATION_MAIL_ENABLED",{}).get("value")=="true", "Notification mail must be explicitly enabled"
        assert values.get("SMTP_PASSWORD",{}).get("secretRef"), "Notification SMTP key must use a secret reference"
        for key in ("SMTP_HOST","SMTP_PORT","SMTP_USER","SMTP_FROM","NOTIFICATION_EMAIL_NOT_BEFORE"):
            assert values.get(key,{}).get("value"), "Missing notification mail configuration: "+key
    for required in ("evaluate_evidence","curriculum_import"):
        if required not in event_types:
            event_types.append(required)
    set_container_env(container,"OUTBOX_EVENT_TYPES",",".join(event_types))
    set_container_env(container,"DB_POOL_MAX","3")
    set_container_env(container,"PG_BOSS_POOL_MAX","2")
    set_container_env(container,"WORKER_LOCAL_CONCURRENCY","2")

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--apply",action="store_true")
    parser.add_argument("--receipt",required=True)
    args=parser.parse_args()
    env=os.environ
    assert env.get("DEPLOYMENT_ENABLED")=="true" and env.get("RUNTIME_READY")=="true", "Deployment gates are closed"
    app=az("containerapp","show","-g",env["AZURE_RESOURCE_GROUP"],"-n",env["AZURE_CONTAINER_APP_NAME"])
    patch=prepare(app,env)
    receipt={"before":public_state(app),"status":"PREPARED","backend":env["SOURCE_REF"],"frontend":env["EFFECTIVE_FRONTEND"],"digest":env["IMAGE_DIGEST"],"physicalCoupling":"All containers in this app restart with a revision, including retained images"}
    destination=Path(args.receipt)
    destination.write_text(json.dumps(receipt,indent=2))
    if not args.apply:
        return
    body=destination.with_suffix(".patch.json")
    url="https://management.azure.com"+app["id"]+"?api-version=2025-01-01"
    try:
        body.write_text(json.dumps(patch))
        az("rest","--method","patch","--url",url,"--body","@"+str(body))
        receipt["status"]="DEPLOYED_UNVERIFIED"
        destination.write_text(json.dumps(receipt,indent=2))
        deadline=time.monotonic()+600
        while time.monotonic()<deadline:
            current=az("containerapp","show","-g",env["AZURE_RESOURCE_GROUP"],"-n",env["AZURE_CONTAINER_APP_NAME"])
            p=current["properties"]
            if p.get("provisioningState")=="Failed":
                raise RuntimeError("Azure revision provisioning failed")
            if p.get("latestReadyRevisionName")==p.get("latestRevisionName") and p.get("latestRevisionName"):
                host=p["configuration"]["ingress"]["fqdn"]
                try:
                    with urllib.request.urlopen("https://"+host+"/readyz",timeout=15) as response:
                        if response.status==200:
                            receipt.update(status="RUNTIME_READY_SMOKE_PENDING",after=public_state(current))
                            destination.write_text(json.dumps(receipt,indent=2))
                            return
                except Exception:
                    pass
            time.sleep(15)
        raise RuntimeError("Runtime readiness timed out; reconcile Azure before retry")
    except Exception as error:
        receipt.update(status="FAILED",error=str(error),recovery="Previous immutable images recorded; reconcile remote state and schema compatibility before rollback")
        destination.write_text(json.dumps(receipt,indent=2))
        raise
    finally:
        body.unlink(missing_ok=True)

if __name__=="__main__":
    main()

