# VS Code extension (Flink SQL)

[client/vscode/](../client/vscode) runs Flink SQL from VS Code against two backends through one internal interface (`SqlBackend`):

| Backend type | Server | Tested against |
|---|---|---|
| `cmf-rest-sql` | Confluent Manager for Apache Flink, Statements API `/cmf/api/v1` ([CMF endpoints](cmf-rest-sql-api.md)) | CMF 2.5.1 (local cluster, recorded fixtures, live end-to-end run) |
| `flink-sql-gateway` | Apache Flink SQL Gateway REST API v1–v4 | Mock gateway built from Flink's OpenAPI specs and serializers; for a self-run gateway (not part of this setup), not tested live |

The UI is German and follows the Flink SQL Studio prototype: sidebar **Flink SQL** with *Verbindungen*, *Katalog*, *Laufende Jobs*; results panel *Ergebnisse / Ausgabe / Abfrageplan* at the bottom.

## Prerequisites

Node.js 22+ and npm, VS Code 1.100+. Only the extension needs these; the cluster setup doesn't.

## Commands

| Command | Notes |
|---|---|
| Flink SQL: Add Connection | Opens the connection editor (form in an editor tab) |
| Flink SQL: Edit Connection | Same editor for an existing connection (also the pencil in *Verbindungen*); renaming moves its secrets |
| Flink SQL: Select Active Connection | Also via the status bar item `CMF REST SQL · production-eu` / `SQL Gateway · local-flink` |
| Flink SQL: Test Connection | CMF: system-information, environment, compute pool phase. Gateway: API version + Flink version |
| Flink SQL: Execute Statement (Ctrl/Cmd+Enter) | Selection, else statement at cursor, else whole document; several statements run one after another, stopping at the first error |
| Flink SQL: Execute Selection | Only the selection |
| Flink SQL: Cancel Operation | Explicit cancel on the server (CMF: `spec.stopped`, Gateway: `/cancel`); also the *Abbrechen* button and the progress notification's cancel |
| Flink SQL: Explain Statement | Prefixes `EXPLAIN`; plan in *Abfrageplan*. Disabled on CMF (see limitations) |
| Flink SQL: Query Table (SELECT *) | Double-click a table in *Katalog* (or its ▶ / context menu): opens a query tab for that table (SQL editor on top, results below) with `SELECT * FROM \`catalog\`.\`database\`.\`table\` LIMIT 100;` in the editor. Nothing runs until you click *Ausführen* or press Ctrl/Cmd+Enter (selection only, if any). One tab per table, bound to the connection it was opened on; a new run or closing the tab cancels a still running query |
| Flink SQL: Refresh Catalog | Catalog and job views |
| Flink SQL: Open Query Results | Pick one of the last 20 results |
| Flink SQL: Remove Connection | Removes settings entry and its secrets |

## Connections

**Connection editor:** a form (sections *Allgemein*, *CMF* / *SQL Gateway*, *Authentifizierung*, *TLS*) with *Verbindung testen* and *Speichern*. The test runs with the typed secrets in memory; saving validates the connection, writes the settings entry and stores secrets in SecretStorage. The editor never receives stored secret values, only whether one exists ("gespeichert – leer lassen zum Beibehalten"); secrets no longer needed by the chosen authentication are deleted.

The editor writes the setting `flinkSql.connections` (user settings only, never secrets):

```json
{
  "name": "production-eu",
  "backendType": "cmf-rest-sql",
  "baseUrl": "https://example.internal/api",
  "authenticationType": "bearerToken",
  "requestTimeout": 30000,
  "cmf": { "environment": "prod", "computePool": "shared", "catalog": "cloud", "database": "kafka" }
}
```

| Field | Values |
|---|---|
| `backendType` | `cmf-rest-sql`, `flink-sql-gateway` |
| `baseUrl` | CMF: URL under which `/cmf/api/v1` is served (a trailing `/cmf/api/v1` is accepted). Gateway: endpoint, e.g. `http://host:8083`. http/https only, no credentials, no query |
| `restApiUrl` | Optional Flink REST API (JobManager) for *Laufende Jobs* with the SQL Gateway |
| `authenticationType` | `none`, `basic` (+ `username`), `bearerToken`, `customHeaders` (`[{ "name", "secret": true }]` or non-secret `{ "name", "secret": false, "value" }`) |
| `requestTimeout` | 1000–600000 ms (default 30000) |
| `tls` | `rejectUnauthorized`, `caFile`, `clientCertFile` + `clientKeyFile` (PEM, unencrypted key) |
| `cmf` | `environment`, `computePool` (required); `catalog`, `database`, `flinkConfiguration`, `properties`, `statementNamePrefix` (default `vscode`), `deleteStatementsOnClose` (default true) |
| `gateway` | `apiVersion` (`auto` default, `v1`–`v4`), `sessionName`, `sessionProperties`, `heartbeatIntervalMs` (default 60000) |

Other settings: `flinkSql.results.maxRows` (default 1000, the *Limit* in the panel), `flinkSql.results.pageSize` (100), `flinkSql.execution.statusTimeoutMs` (300000). The active connection is kept in `globalState`.

**Secrets** (passwords, bearer tokens, secret headers) live only in VS Code SecretStorage (`flinkSql/<connection>/<kind>`). Settings with secret-looking keys (`password`, `token`, …) are rejected. Secrets are never logged, shown in errors or sent to the webview: log lines and error messages pass a redactor that knows every secret value read at runtime, auth headers and common secret patterns; server error bodies are redacted before they are parsed. Credentials over plain `http://` to non-loopback hosts and disabled TLS verification produce a warning.

## Execution and results

- Status polling with exponential backoff (300 ms → 5 s, jitter), timeout `statusTimeoutMs`, one polling loop per operation, all loops stopped on deactivate. Progress in a cancellable notification.
- Results are fetched incrementally. Bounded results stop at the row limit (*Mehr laden* continues); unbounded (streaming) results keep the newest `maxRows` rows and count dropped ones. The webview only receives the visible page, at most every 150 ms.
- Closing the panel or pausing only stops fetching; the operation is cancelled only by an explicit cancel.
- Changelog results show the row kind (`+I`, `-U`, `+U`, `-D`). CSV/JSON export is written by the extension from its own buffer (CSV with formula-injection protection).
- Webview: CSP `default-src 'none'`, script nonce, no network (`connect-src 'none'`), local resources from `media/` only, all messages validated (`core/webviewProtocol.ts`), data rendered as text only.
- Sessions are opened lazily per connection (one for queries, one for the catalog explorer), kept alive (gateway heartbeat), reopened once if the server lost them, and closed on deactivate. Nothing is persisted, so nothing is restored after a restart.

## Capabilities

| Capability | CMF REST SQL | SQL Gateway |
|---|---|---|
| sessions (server-side) | no – emulated: `USE`, `USE CATALOG`, `SET`, `RESET` change a client-side context | yes |
| cancelOperation | yes (`PUT` `spec.stopped: true`) | yes |
| pagination | yes (`page-token`) | yes (result tokens) |
| catalogs / tableSchemas | yes (REST + `SHOW TABLES`, `DESCRIBE`) | yes (`SHOW …`, `DESCRIBE`) |
| explain | **no** (CMF 2.5.1: "Statement type not supported yet.") | yes |
| jobManagement | yes (`GET …/statements`) | only with `restApiUrl` (`/jobs/overview`) |
| streamingResults | yes | yes |

Unsupported features are hidden or disabled (context keys `flinkSql.cap.*`), the status bar tooltip lists them, and calling them shows e.g. „Dieses Backend unterstützt EXPLAIN-Statements nicht.“

## Supported API versions

- **CMF:** 2.5.1 (`/cmf/api/v1`); other versions work if the endpoints in [cmf-rest-sql-api.md](cmf-rest-sql-api.md) are unchanged; *Test Connection* notes a version other than 2.5.x.
- **SQL Gateway:** REST API V1 (Flink 1.16), V2 (1.17–1.19), V3 (1.20), V4 (2.0+). `auto` picks the highest version offered by `GET /api_versions`; V2+ sends `rowFormat=JSON`. Catalog listing uses `SHOW DATABASES FROM` on Flink ≥ 1.19 and `USE CATALOG` + `SHOW DATABASES` (restoring the catalog) before.

## Known limitations

- CMF has no server sessions: each statement is a separate resource; `SET` keys starting with `sql.` go to `spec.properties`, all others to `spec.flinkConfiguration`.
- CMF rejects `EXPLAIN` (2.5.1). Streaming `INSERT` needs `execution.checkpointing.interval` (HTTP 400 otherwise). Running non-SELECT statements (e.g. `INSERT` jobs) show as „Als Job gestartet“ and are kept when the session closes; SELECT and finished statements are deleted. `DELETE` of a stopping statement is asynchronous (HTTP 202).
- If VS Code crashes, CMF statements of that session remain; they show up under *Laufende Jobs*.
- SQL Gateway support is verified with mocks only. Gateway jobs listed via `restApiUrl` cannot be cancelled from the jobs view.
- Statement splitting is lexical (strings, quoted identifiers, comments); `BEGIN STATEMENT SET … END` blocks must be selected as a whole.
- The VS Code UI layer (commands, views, webview) has no automated tests yet; core, adapters and the results protocol do.
- No SQL completion or diagnostics; `.fsql`/`.flinksql` files use the built-in SQL grammar.

## Code layout

| Path | Content |
|---|---|
| `src/core/` | Backend-neutral model (`types.ts`, `backend.ts` = `SqlBackend`), errors, redaction, config validation, auth/secrets, HTTP client, polling, executor, result stream, session manager, export, webview protocol. No `vscode` import (ESLint-enforced) |
| `src/backends/cmf/` | CMF adapter: `api.ts` wire types, `mapping.ts` translation layer (status, schema, data types, pagination, errors), `backend.ts` |
| `src/backends/flinkSqlGateway/` | Gateway adapter: `api.ts`, `versions.ts` (version/feature mapping), `mapping.ts`, `backend.ts` |
| `src/backends/factory.ts` | `SqlBackendFactory` – the only place that knows the adapters |
| `src/vscode/` | Commands, connection store and editor, explorer, status bar, execution service, results view; must not import adapter code (ESLint-enforced) |
| `media/` | Webviews: results (`results.*`), connection editor (`connection.*`), icon |
| `test/` | Unit tests (`node:test`), mock HTTP server, fixtures ([test/fixtures/README.md](../client/vscode/test/fixtures/README.md)) |

## Build, test, run

```bash
cd client/vscode
npm install
npm run compile     # out/
npm run typecheck && npm run lint && npm test
```

Press F5 in the repo root (launch config *Flink SQL extension (watch)* in [.vscode/launch.json](../.vscode/launch.json)): it starts `npm run watch` in `client/vscode` as a background task (`tsc -watch`, errors in *Problems*) and an Extension Development Host. After a save, *Developer: Reload Window* in the host picks up the change. Opening `client/vscode` itself and pressing F5 also works (one-off compile). For the local cluster: *Add Connection* → backend CMF REST SQL, `http://<minikube ip>:30080`, environment `catalog`, pool `shared`, catalog `_env_catalog`, database `default`.
