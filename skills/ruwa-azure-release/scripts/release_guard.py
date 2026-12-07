#!/usr/bin/env python3
"""Local-only release preflight. No cloud SDK, network, builds, SQL or shell eval."""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

REPOS = {"backend": "lmcorredor0221/DanielaBackend", "frontend": "lmcorredor0221/danielaFrontEnd", "ruwa": "lmcorredor0221/RuwaLanding"}
SHA = re.compile(r"^[0-9a-f]{40}$")
HASH = re.compile(r"^[0-9a-f]{64}$")

def require(condition, message):
    if not condition:
        raise ValueError(message)

def git(repo, *args):
    p = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, check=False)
    require(p.returncode == 0, "Git failed: " + " ".join(args[:2]))
    return p.stdout.decode("utf-8", errors="strict").strip()

def repo_name(url):
    # No token-bearing remotes are accepted or emitted.
    m = re.fullmatch(r"(?:https://github\.com/|git@github\.com:)([^/]+/[^/]+?)(?:\.git)?", url)
    require(m is not None, "Remote must be canonical GitHub HTTPS/SSH without embedded credentials")
    return m.group(1)

def inspect(repo, component, candidate, previous=None):
    for ref in filter(None, (candidate, previous)):
        require(SHA.fullmatch(ref), "Use full lowercase commit SHA, not a branch/tag")
        require(git(repo, "rev-parse", ref + "^{commit}") == ref, "Commit not found")
    remote = repo_name(git(repo, "remote", "get-url", "origin"))
    require(remote == REPOS[component], "Repository/component mismatch")
    dirty = bool(git(repo, "status", "--porcelain", "--untracked-files=normal"))
    raw = git(repo, "diff", "--name-only", "--no-renames", previous, candidate, "--") if previous else git(repo, "ls-tree", "-r", "--name-only", candidate)
    paths = raw.splitlines() if raw else []
    documentation_only = bool(paths) and all(p.startswith("docs/") or p in ("README.md", "AGENTS.md") for p in paths)
    risks = []
    if any(p.startswith("db/migrations/") for p in paths): risks.append("database-compatibility-and-recovery")
    if any(p.startswith(".github/") or p.startswith("ops/") or p in ("Dockerfile", ".dockerignore", "package.json", "package-lock.json") for p in paths): risks.append("pipeline-or-runtime-contract")
    if any(any(s in p.lower() for s in ("auth", "security", "pool", "config", "platform")) for p in paths): risks.append("authentication-isolation-config")
    action = "no-op" if not paths or documentation_only else {"backend": "review-impact", "frontend": "integrated-api-release", "ruwa": "static-site-release"}[component]
    result = {"component": component, "repository": remote, "candidate": candidate, "previous": previous, "dirty": dirty, "changedPaths": paths, "decision": action, "riskReview": risks, "blockers": ["dirty-checkout"] if dirty else [], "cloudReadiness": "NOT_CHECKED", "authorization": "NOT_INFERRED"}
    if component == "backend":
        entry = git(repo, "ls-tree", candidate, "mockup").split()
        require(len(entry) >= 3 and entry[0] == "160000", "Backend mockup gitlink missing")
        result["frontendGitlink"] = entry[2]
        result["migrationTree"] = git(repo, "rev-parse", candidate + ":db/migrations")
    return result

def check_tasks(path):
    tasks = [json.loads(line) for line in Path(path).read_text(encoding="utf-8-sig").splitlines() if line.strip()]
    required = ("id", "package", "objective", "prerequisites", "dependsOn", "action", "readSet", "writeSet", "acceptance", "evidence", "rollback", "stopOn", "effects", "authorization", "maxMinutes", "status")
    ids = [t["id"] for t in tasks]
    require(len(ids) == len(set(ids)), "Duplicate task IDs")
    index = {t["id"]: t for t in tasks}
    for t in tasks:
        require(all(k in t for k in required), "Missing fields: " + t["id"])
        require(t["action"] and t["acceptance"] and t["evidence"], "Empty executable task: " + t["id"])
        require(all(d in index for d in t["dependsOn"]), "Unknown dependency: " + t["id"])
        require(t["maxMinutes"] > 0, "Missing timeout")
    done, ordered = set(), []
    while len(done) < len(tasks):
        ready = [i for i in ids if i not in done and set(index[i]["dependsOn"]) <= done]
        require(ready, "Dependency cycle")
        done.update(ready)
        ordered.extend(ready)
    return {"valid": True, "taskCount": len(tasks), "topologicalOrder": ordered, "completed": [t["id"] for t in tasks if t["status"] == "PASS"]}

def check_receipt(path):
    r = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    require(r.get("schemaVersion") == 1, "Unsupported receipt version")
    state = r.get("status")
    require(state in ("DRAFT", "PREPARED", "ARTIFACT_READY", "DEPLOYED_UNVERIFIED", "VERIFIED", "FAILED", "ROLLED_BACK"), "Unknown receipt status")
    require(r.get("component") in REPOS, "Unknown component")
    require(r.get("environment") and r.get("releaseId"), "Release/environment required")
    # DRAFT is structurally usable, never authorization or readiness.
    if state in ("PREPARED", "ARTIFACT_READY", "DEPLOYED_UNVERIFIED", "VERIFIED", "ROLLED_BACK"):
        needed = ("ruwa",) if r["component"] == "ruwa" else ("backend", "frontend")
        require(all(SHA.fullmatch(r.get("sources", {}).get(k) or "") for k in needed), "Missing exact source SHA")
        require(HASH.fullmatch(r.get("environmentMapSha256") or "") and r.get("baselineEvidence"), "Environment/baseline evidence required")
        require(r.get("units") and r.get("checks"), "Units and checks required")
    if state in ("ARTIFACT_READY", "DEPLOYED_UNVERIFIED", "VERIFIED", "ROLLED_BACK"):
        require(r.get("artifacts") and all(HASH.fullmatch(a.get("sha256") or "") and a.get("sourceRun") for a in r["artifacts"]), "Immutable artifact and producer required")
    if state in ("DEPLOYED_UNVERIFIED", "VERIFIED", "ROLLED_BACK"):
        require(r.get("authorization", {}).get("reference") and r["authorization"].get("scope"), "Authorization evidence required")
        require(r.get("before") is not None and r.get("after") is not None, "Before/after state required; first deploy uses empty lists")
        require(r.get("deploymentRun"), "Deployment run evidence required")
    if state in ("VERIFIED", "ROLLED_BACK"):
        checks = r["checks"]
        required = [c for c in checks if c.get("required") is True]
        hashes = {a["sha256"] for a in r["artifacts"]}
        require(required and all(c.get("result") == "PASS" and c.get("evidence") and c.get("at") and c.get("artifactSha256") in hashes for c in required), "Required checks incomplete or target another artifact")
        if state == "ROLLED_BACK": require(r.get("rollback", {}).get("result") == "PASS", "Rollback evidence required")
    return {"valid": True, "status": state, "deployAuthorizedByValidator": False}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("inspect")
    p.add_argument("--repo", required=True)
    p.add_argument("--component", choices=REPOS, required=True)
    p.add_argument("--candidate", required=True)
    p.add_argument("--previous")
    for name in ("tasks", "receipt"):
        sub.add_parser(name).add_argument("path")
    args = parser.parse_args()
    try:
        if args.command == "inspect":
            result = inspect(args.repo, args.component, args.candidate, args.previous)
        else:
            result = (check_tasks if args.command == "tasks" else check_receipt)(args.path)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 2 if result.get("blockers") else 0
    except (ValueError, KeyError, OSError) as e:
        print(json.dumps({"valid": False, "error": str(e)}, ensure_ascii=False))
        return 2

if __name__ == "__main__":
    sys.exit(main())
