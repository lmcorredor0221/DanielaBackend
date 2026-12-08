# Daniela Backend

API, background worker, domain packages and database migrations for Daniela. The frontend is maintained independently in [danielaFrontEnd](https://github.com/lmcorredor0221/danielaFrontEnd). No production credentials or tenant data belong in this repository.

## Canonical repositories and coordinated frontend releases

This repository is the canonical source for the backend, workers, shared packages, migrations and server tests. The browser application is edited and versioned in [danielaFrontEnd](https://github.com/lmcorredor0221/danielaFrontEnd); `mockup/` is only the pinned submodule consumed for integrated builds and E2E. Publish the frontend commit first, then update the backend gitlink to that exact commit and validate the combined checkout. Ruwa Studio is an independent repository. Do not make product edits in the historical AgenteTT archive or copy its monorepo lockfile/configuration over this package. See [`docs/release/CONTRIBUTING-BASELINE.md`](docs/release/CONTRIBUTING-BASELINE.md) and [`docs/release/BASELINE-PACKAGING-MAP.json`](docs/release/BASELINE-PACKAGING-MAP.json).

## Requirements

- Node.js 22 or later (the repository pins the major version in `.nvmrc`).
- PostgreSQL 18 for the validated baseline and clean installations.
- Docker Compose is optional.

## Local configuration

Copy `.env.example` to `.env`, then replace the local placeholders with unique values. For a host-run API, set `DATABASE_URL` to your local PostgreSQL host. For Docker Compose, use the Compose service name `db`. Set `PLATFORM_DATABASE_URL` explicitly for global administration and `PLATFORM_JWT_SECRET` to a unique random value of at least 32 bytes; do not reuse tenant JWT/session secrets. Set `TEST_DATABASE_URL` only to a separate disposable database before running database or E2E tests. Test commands refuse to use an implicit database. Keep `.env` out of version control.

The example defaults to simulated AI and blank provider credentials. Configure tenant credentials through the platform's protected administration flow; never add API keys to this repository.

## Install and run

```powershell
npm ci
npm run build
npm run db:migrate
npm run start:api
```

Run the integrated local application with `npm run demo:local`. It reads `.env`, starts the institutional API at `PORT` (3000 by default), and starts the global control-plane API on loopback only when both `PLATFORM_DATABASE_URL` and `PLATFORM_JWT_SECRET` are configured. The browser keeps the institutional origin at `http://localhost:3000`; `/api/v1/platform/*` is proxied to the control-plane process (3001 by default). The supervisor does not run migrations or create credentials. To operate the services separately, use `npm run start:api`, `npm run start:worker`, and `npm run platform:local` in separate terminals. See [`docs/runbooks/platform-admin-poc.md`](docs/runbooks/platform-admin-poc.md) for database, bootstrap and safety steps.

Create the first global platform administrator only after the platform database and control schema have been provisioned. Supply `PLATFORM_BOOTSTRAP_USERNAME` and `PLATFORM_BOOTSTRAP_PASSWORD` to the process environment for this one-time command, then remove them from the shell environment. The script creates or resets a username/password administrator and does not enable MFA:

```powershell
$env:PLATFORM_BOOTSTRAP_USERNAME = 'platform-admin'
$env:PLATFORM_BOOTSTRAP_PASSWORD = Read-Host 'Initial platform-admin password'
npm run platform:bootstrap
Remove-Item Env:PLATFORM_BOOTSTRAP_USERNAME, Env:PLATFORM_BOOTSTRAP_PASSWORD
```

Operational checks are available as `npm run platform:preflight`, `npm run platform:smoke`, and `npm run monitoring`. Review their target URLs and environment before running them.

Docker Compose orchestrates PostgreSQL 18, one-shot migrations/provisioning, the institutional API, the global platform API through the existing loopback proxy, and a tenant-scoped worker. It uses separate runtime roles, project-owned volumes and a dynamic loopback HTTP port by default; PostgreSQL has no host port. Follow [`docs/runbooks/BASELINE-INSTALLATION.md`](docs/runbooks/BASELINE-INSTALLATION.md) for secrets, role URLs, bootstrap, startup and the isolated artifact/restore smoke. Set `DANIELA_HTTP_PORT=3000` for interactive local use. Existing POC data is not migrated or purged by the baseline checks.

## Tests

The optional local embedding service is included in `scripts/embeddings/server.py`.
It needs Python 3.11 or later and `pip install -r scripts/embeddings/requirements.txt`.
Set `DANIELA_EMBEDDING_MODEL_DIR` to provisioned E5 model/tokenizer artifacts and
`DANIELA_EMBEDDING_SECRET` to a private value of at least 32 characters before
enabling hybrid retrieval. The service verifies the artifact hashes and never
downloads models implicitly. Model weights and secrets are not included here.

Regression content extracted from recorded synthetic workshops lives in
`test/fixtures/authoring/`. Its manifest records source and fixture hashes.
Only test-consumed fields are retained; these files are not operational backups
or approval of a workshop. `db/datasets/andina/` contains synthetic seed inputs
used by the isolated E2E suite; no seed runs during install, build or startup.

```powershell
npm run test:email-transport
$env:TEST_DATABASE_URL = 'postgresql://.../a_disposable_test_database'
$env:DATABASE_URL = $env:TEST_DATABASE_URL
npm test
```

The email transport test uses a loopback SMTP server with an ephemeral in-memory TLS key and sends no real email. Database tests and Playwright E2E require both variables to point to the same disposable database; the safety guard rejects other targets before SQL.

E2E and Docker packaging also need the frontend working tree at `mockup/`. Clone with submodules enabled:

```powershell
git clone --recurse-submodules https://github.com/lmcorredor0221/DanielaBackend.git
cd DanielaBackend
npx playwright install chromium
npm run test:e2e:pilot-access
```

## Layout

- `apps/api`: HTTP API, worker, integration and API tests.
- `packages`: contracts, domain, agents, AI gateway and integrations.
- `db/migrations`: ordered schema migrations.
- `e2e`: browser and service-level end-to-end tests.
- `mockup/`: frontend submodule used by Docker packaging and E2E.

## Baseline test catalog and operational runbooks

The release test inventory and exact prerequisites are maintained in
[`docs/release/BASELINE-TEST-CATALOG.json`](docs/release/BASELINE-TEST-CATALOG.json).
It distinguishes safe source-only checks from tests that require the isolated
PostgreSQL harness, a clean build, or Playwright. Do not run database tests with
the POC database: set identical `DATABASE_URL` and `TEST_DATABASE_URL` values
to the temporary loopback database created by the baseline harness.

Operational guidance for tenant setup and rollback is in
[`docs/runbooks/MT-RUNBOOK.md`](docs/runbooks/MT-RUNBOOK.md); pilot access
transition is described in
[`docs/runbooks/MT-PILOT-ACCESS-RUNBOOK.md`](docs/runbooks/MT-PILOT-ACCESS-RUNBOOK.md).
These runbooks contain no credentials, and none of their steps trigger real
email or AI-provider calls by themselves.
