import copy
import importlib.util
import unittest
from pathlib import Path

spec=importlib.util.spec_from_file_location("publisher",Path(__file__).with_name("release_runtime.py"))
publisher=importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)

class ReleaseTests(unittest.TestCase):
    def fixture(self):
        env={"AZURE_SUBSCRIPTION_ID":"s","AZURE_RESOURCE_GROUP":"g","AZURE_CONTAINER_APP_NAME":"a","AZURE_CONTAINER_APPS_ENVIRONMENT":"e","AZURE_REGISTRY_NAME":"registry","SOURCE_REF":"b"*40,"EFFECTIVE_FRONTEND":"f"*40,"GITHUB_RUN_ID":"42","COMPONENT":"backend","IMAGE_DIGEST":"registry.azurecr.io/daniela@sha256:"+"a"*64}
        prefix="/subscriptions/s/resourceGroups/g/providers/Microsoft.App/"
        ident="/subscriptions/s/resourceGroups/g/providers/Microsoft.ManagedIdentity/userAssignedIdentities/runtime"
        api=[{"name":k,"value":v} for k,v in {"NODE_ENV":"production","AI_MODE":"live","ENABLE_DEMO_ENDPOINTS":"false","PUBLIC_AUTH_ORIGIN":"https://daniela.ruwastudio.co","PG_BOSS_CREATE_SCHEMA":"false"}.items()]
        keys=("APP_DATABASE_URL","PG_BOSS_DATABASE_URL","JWT_SECRET","SESSION_SECRET","APP_KEK","AUTH_ACCESS_HMAC_KEYS_JSON")
        api += [{"name":k,"secretRef":k.lower()} for k in keys]
        app={"id":prefix+"containerApps/a","identity":{"userAssignedIdentities":{ident:{}}},"tags":{"ruwaBackendSha":"b"*40},"properties":{"environmentId":prefix+"managedEnvironments/e","workloadProfileName":"Consumption","configuration":{"ingress":{"external":True,"allowInsecure":False,"targetPort":3000},"identitySettings":[{"identity":ident,"lifecycle":"None"}],"secrets":[{"name":k.lower()} for k in keys]},"template":{"scale":{"minReplicas":1,"maxReplicas":1},"containers":[{"name":"api","image":"old-api","env":api},{"name":"platform","image":"old-platform","env":[{"name":"PLATFORM_HOST","value":"127.0.0.1"}]},{"name":"worker","image":"old-worker"}]}}}
        return app,env
    def test_frontend_retains_other_images(self):
        app,env=self.fixture();env["COMPONENT"]="frontend"
        patch=publisher.prepare(app,env)
        images={c["name"]:c["image"] for c in patch["properties"]["template"]["containers"]}
        self.assertEqual(images,{"api":env["IMAGE_DIGEST"],"platform":"old-platform","worker":"old-worker"})
        self.assertEqual(app["properties"]["template"]["containers"][0]["image"],"old-api")
    def test_frontend_cannot_change_backend(self):
        app,env=self.fixture();env["COMPONENT"]="frontend";env["SOURCE_REF"]="c"*40
        with self.assertRaises(AssertionError):publisher.prepare(app,env)
    def test_privileged_credentials_rejected(self):
        app,env=self.fixture()
        app["properties"]["template"]["containers"][0]["env"].append({"name":"PLATFORM_DATABASE_URL","secretRef":"platform"})
        with self.assertRaises(AssertionError):publisher.prepare(app,env)
    def test_shared_identity_endpoint_rejected(self):
        app,env=self.fixture();app["properties"]["configuration"]["identitySettings"][0]["lifecycle"]="All"
        with self.assertRaises(AssertionError):publisher.prepare(app,env)
    def test_other_registry_rejected(self):
        app,env=self.fixture();env["IMAGE_DIGEST"]="other.azurecr.io/daniela@sha256:"+"a"*64
        with self.assertRaises(AssertionError):publisher.prepare(app,env)
    def test_backend_updates_all_required_processes(self):
        app,env=self.fixture();patch=publisher.prepare(app,env)
        self.assertTrue(all(c["image"]==env["IMAGE_DIGEST"] for c in patch["properties"]["template"]["containers"]))
    def test_backend_replaces_tenant_pin_with_bounded_transversal_worker_config(self):
        app,env=self.fixture()
        worker=next(c for c in app["properties"]["template"]["containers"] if c["name"]=="worker")
        worker["env"]=[{"name":"OUTBOX_TENANT_ID","value":"inst_andina"},{"name":"OUTBOX_EVENT_TYPES","value":"authoring_generation,document_ingestion,reinforcement_validation_ready,roster_import,academic_rollover,knowledge_embedding"},{"name":"OUTBOX_QUEUE_PREFIX","value":"andina_authoring_"}]
        app["properties"]["template"]["containers"].append({"name":"probe","image":"old-probe","env":[{"name":"PLATFORM_PROBE_WORKER","value":"true"}]})
        patch=publisher.prepare(app,env)
        containers={c["name"]:c for c in patch["properties"]["template"]["containers"]}
        worker_env={item["name"]:item["value"] for item in containers["worker"]["env"]}
        self.assertNotIn("OUTBOX_TENANT_ID",worker_env)
        self.assertIn("evaluate_evidence",worker_env["OUTBOX_EVENT_TYPES"].split(","))
        self.assertIn("curriculum_import",worker_env["OUTBOX_EVENT_TYPES"].split(","))
        self.assertEqual((worker_env["DB_POOL_MAX"],worker_env["PG_BOSS_POOL_MAX"],worker_env["WORKER_LOCAL_CONCURRENCY"]),("3","2","2"))
        self.assertEqual({item["name"]:item.get("value") for item in containers["api"]["env"]}["STUDENT_INTERACTION_POOL_MAX"],"2")
        self.assertEqual({item["name"]:item.get("value") for item in containers["probe"]["env"]}["DB_POOL_MAX"],"1")
    def test_frontend_release_keeps_worker_tenant_configuration(self):
        app,env=self.fixture();env["COMPONENT"]="frontend"
        worker=next(c for c in app["properties"]["template"]["containers"] if c["name"]=="worker")
        worker["env"]=[{"name":"OUTBOX_TENANT_ID","value":"inst_andina"}]
        original=copy.deepcopy(worker["env"])
        patch=publisher.prepare(app,env)
        deployed=next(c for c in patch["properties"]["template"]["containers"] if c["name"]=="worker")
        self.assertEqual(deployed["env"],original)
    def test_embeddings_retained_unless_explicitly_packaged(self):
        app,env=self.fixture()
        app["properties"]["template"]["containers"].append({"name":"embeddings","image":"old-embeddings"})
        self.assertEqual(publisher.prepare(app,env)["properties"]["template"]["containers"][-1]["image"],"old-embeddings")
        env["EMBEDDINGS_IMAGE_DIGEST"]="registry.azurecr.io/daniela-embeddings@sha256:"+"e"*64
        self.assertEqual(publisher.prepare(app,env)["properties"]["template"]["containers"][-1]["image"],env["EMBEDDINGS_IMAGE_DIGEST"])
        env["COMPONENT"]="frontend"
        self.assertEqual(publisher.prepare(app,env)["properties"]["template"]["containers"][-1]["image"],"old-embeddings")

    def test_notifications_require_explicit_activation_and_keep_secret_reference(self):
        app,env=self.fixture()
        worker=next(c for c in app["properties"]["template"]["containers"] if c["name"]=="worker")
        worker["env"]=[{"name":"OUTBOX_EVENT_TYPES","value":"evaluate_evidence,notify"}]
        with self.assertRaises(AssertionError): publisher.prepare(app,env)
        worker["env"] += [{"name":key,"value":value} for key,value in {
            "NOTIFICATION_MAIL_ENABLED":"true","SMTP_HOST":"smtp-relay.brevo.com","SMTP_PORT":"587",
            "SMTP_USER":"fixture","SMTP_FROM":"Daniela <contacto@example.test>",
            "NOTIFICATION_EMAIL_NOT_BEFORE":"2026-12-11T00:00:00Z"}.items()]
        with self.assertRaises(AssertionError): publisher.prepare(app,env)
        worker["env"].append({"name":"SMTP_PASSWORD","secretRef":"brevo-smtp-key"})
        patch=publisher.prepare(app,env)
        values={v["name"]:v for c in patch["properties"]["template"]["containers"] if c["name"]=="worker" for v in c["env"]}
        self.assertEqual(values["SMTP_PASSWORD"],{"name":"SMTP_PASSWORD","secretRef":"brevo-smtp-key"})
        self.assertIn("notify",values["OUTBOX_EVENT_TYPES"]["value"].split(","))

if __name__=="__main__":unittest.main()

