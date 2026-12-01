# AGENTS.md

Shared instructions for AI coding agents (Claude Code, GitHub Copilot, and others) working in this repository. This file is the single source of truth; tool-specific files (`CLAUDE.md`, `.github/copilot-instructions.md`) only point here.

## Project overview

See [README.md](README.md) for what this project is, how to install it, and how to use it. Read it before making changes.

## Repository layout

- `control-plane/` – values for Confluent's upstream Helm charts (CP Flink Kubernetes Operator, CMF, Confluent for Kubernetes with only the Flink/CMF controllers), the CMF NodePort manifest and Azurite (`azurite.yaml`, in-cluster store of CMF's artifacts); namespace `confluent-control-plane`
- `helm/` – Helm chart `sql-shared`: the shared SQL gateway (Environment, SHARED ComputePool, Confluent Cloud Kafka catalog/database, CMF Secrets and secret mappings) as CFK custom resources, synced to CMF by CFK, plus the pool's extra `lib` JARs and the keys of the artifact store and of Azure for filesystem/JDBC tables ([doc/artifacts.md](doc/artifacts.md)); namespace `confluent-sql-shared`; see [doc/helm-chart.md](doc/helm-chart.md)
- `helm/secrets.yaml` (git-ignored; format `helm/secrets.example.yaml`) and `api-key-*.txt` (repo root, git-ignored) – Confluent Cloud API keys; `azure-storage.txt` (repo root, git-ignored) – Azure connection string of the storage account of the filesystem tables ([doc/artifacts.md](doc/artifacts.md)); `postgres.env` (repo root, git-ignored) – PostgreSQL connection for the JDBC tables. Never commit them or copy their values into tracked files
- `local/` – setup script for the default minikube cluster (`minikube.sh`): check, up, deploy, test, status, resize, delete; pins the chart versions; `merge-jars.py` builds the merged JDBC and Parquet artifacts for CMF
- `doc/` – compact feature documentation, including the architecture diagram (`doc/architecture.svg`)
- `tests/` – end-to-end tests against the deployed cluster (`tests/cmf-rest-e2e/`)
- `client/vscode/` – VS Code extension for Flink SQL (TypeScript) with two backends behind one `SqlBackend` interface: CMF REST SQL and the Apache Flink SQL Gateway; see [doc/vscode-extension.md](doc/vscode-extension.md) and [doc/cmf-rest-sql-api.md](doc/cmf-rest-sql-api.md)

## Setup

Prerequisites (tools, versions, host size) are listed in [doc/local-cluster.md](doc/local-cluster.md#prerequisites); `local/minikube.sh check` verifies them. `deploy` adds the Helm repo `confluentinc` (`https://packages.confluent.io/helm`) itself.

Keep the prerequisites table, `check`, and the script in sync when adding a dependency (tool, image registry, chart repo, manifest URL). Every container image and version change updates [doc/images.md](doc/images.md).

## Build, test, and lint

```bash
local/minikube.sh check                  # prerequisites, node size
local/minikube.sh all                    # up + deploy + test on the default minikube
local/minikube.sh up | deploy | test | status | use | resize | stop | delete   # single steps (delete keeps minikube)
CMF_URL=http://$(minikube ip):30080 tests/cmf-rest-e2e/run.sh        # shared SQL gateway e2e (CMF REST, SHARED pool)
helm lint helm -f helm/secrets.example.yaml                           # Helm chart for the shared SQL gateway
(cd client/vscode && npm install && npm run compile)                  # VS Code extension build; F5 (repo root or client/vscode) runs it
(cd client/vscode && npm run typecheck && npm run lint && npm test)  # extension checks (unit tests with mock servers, no cluster)
```

## Code style and conventions

- Match the style, naming, and idioms of the surrounding code.
- Keep changes focused; don't refactor unrelated code.
- Add or update tests alongside behavior changes.

## Documentation

- Always document features as compact Markdown files in the `doc/` folder (one file per feature or topic, short and to the point).
- No drift between features and docs: every change that adds, changes, or removes a feature updates the matching file in `doc/` in the same change. A feature change without a matching doc update is incomplete.
- The architecture diagram [doc/architecture.svg](doc/architecture.svg) (described in [doc/architecture.md](doc/architecture.md)) must always match `control-plane/`, `helm/` and `local/`. No drift allowed: any change to components, namespaces/instances, per-environment toggles, versions, ports, or connections between components updates the SVG (and `architecture.md` if its table is affected) in the same change. Keep it a hand-written landscape SVG, check it renders without overlapping text, and treat a change that leaves the diagram stale as incomplete.

## Git and pull requests

- Don't commit or push unless asked.
- Use clear, imperative commit messages.
- Run tests and lint before proposing a PR.

## Things to avoid

- Never commit secrets, credentials, or `.env` files.
- Don't edit generated files by hand.
