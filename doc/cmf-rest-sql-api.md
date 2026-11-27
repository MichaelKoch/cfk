# CMF 2.5.1 REST SQL API (as used by the VS Code extension)

Sources: the CMF OpenAPI spec `apispec-v1.yml` ([REST API docs](https://docs.confluent.io/cp-flink/current/clients-api/rest.html)) and responses recorded from the local CMF 2.5.1 on 2026-11-27 ([fixtures](../client/vscode/test/fixtures/README.md)). Base path `/cmf/api/v1`; errors are `{"errors":[{"message":"…"}]}`.

## Endpoints used

| Purpose | Request | Notes (verified on 2.5.1) |
|---|---|---|
| Version | `GET /system-information` | `status.version` = `"2.5.1"` |
| Environment exists | `GET /environments/{env}` | 404 → configuration error |
| Pool phase | `GET /environments/{env}/compute-pools/{pool}` | `status.phase`; statements need `RUNNING` on a SHARED pool |
| Submit | `POST /environments/{env}/statements` | Body `Statement`: `metadata.name` (DNS name, generated `vscode-<ts>-<rand>`), `metadata.labels`, `spec.statement`, `spec.computePoolName`, `spec.properties` (`sql.current-catalog`, `sql.current-database`, …), `spec.flinkConfiguration`. 409 if the name exists (adapter retries), 400 for validation errors |
| Status | `GET /environments/{env}/statements/{name}` | `status.phase`, `status.detail`, `status.traits.{sqlKind,isBounded,isAppendOnly,schema}`; inline `result` for SHOW/DESCRIBE |
| Results | `GET /environments/{env}/statements/{name}/results[?page-token=…]` | Only SELECT (400 otherwise). Rows `{op, row[]}`; `metadata.annotations.nextPageToken`: `""` = end; follow-ups without token → 400; repeating a token returns the same page; invalid token → 400; 410 = results gone |
| Cancel | `PUT /environments/{env}/statements/{name}` with `spec.stopped: true` | Body must not contain `metadata` timestamps (422 "Statement update timestamp cannot be set."). Phase goes RUNNING → PENDING → STOPPED |
| Close | `DELETE /environments/{env}/statements/{name}` | 204, or 202 (asynchronous, e.g. while stopping) |
| Job list | `GET /environments/{env}/statements?page=&size=` | `StatementsPage`; filter `phase` (lower case) available |
| Catalogs | `GET /environments/{env}/catalog`, `GET /catalogs/kafka` | Environment catalog `{name, databases[]}`; Kafka catalogs filtered by `status.environmentsWithAccess` |
| Databases | `GET /catalogs/kafka/{cat}/databases` | Environment catalog databases come from `/environments/{env}/catalog` |
| Tables, schema | Statements `SHOW TABLES`, `DESCRIBE \`c\`.\`d\`.\`t\`` | Inline result; statement deleted afterwards |

## Translation (adapter `src/backends/cmf/mapping.ts`)

| CMF | Common model |
|---|---|
| Phase `PENDING` / `RUNNING` / `COMPLETED` / `STOPPED` / `FAILING`,`FAILED` / `DELETING` | `pending` / `running` / `finished` / `cancelled` / `failed` / `closed` |
| `RUNNING` + `sqlKind: SELECT` | results available while running (streaming) |
| `RUNNING` + other `sqlKind` (e.g. `INSERT_INTO`), no `result` | `detached` (background job) |
| `op` 0 / 1 / 2 / 3 | `+I` / `-U` / `+U` / `-D` |
| `traits.schema.columns[].type` (`type`, `nullable`, `length`, `precision`, `scale`, `elementType`, `keyType`, `valueType`, `fields`) | `FlinkDataType` rendered as Flink SQL (`STRING`, `DECIMAL(10, 2)`, `TIMESTAMP(3)` …) |
| `nextPageToken` | opaque page token (empty → end) |
| HTTP 401 / 403 / 404 env / 404 / 400,409,410,422 / 5xx | `AuthenticationError` / `AuthorizationError` / `InvalidConfigurationError` / `StatementExecutionError` / `StatementExecutionError` / `BackendError` |

Row values arrive as strings (also for numbers); they are shown and exported as received.

## Open points

Not covered by the spec or not observable on the local (unauthenticated, `authorizationMode: NONE`) cluster:

- Error bodies and status codes with authentication/RBAC enabled (401/403 shapes) – recorded examples needed.
- Exact authentication schemes CMF accepts (mTLS, OAuth bearer) – the extension supports bearer, basic, custom headers and mTLS generically.
- Result retention: when `/results` answers 410 and how long rows of a finished SELECT are kept.
- `sqlKind` values other than `SELECT`, `SHOW_CATALOGS`, `SHOW_TABLES`, `DESCRIBE`, `CREATE_TABLE`, `INSERT_INTO` (e.g. `STATEMENT_SET`, `SET`) and their phases.
- Whether a future CMF version supports `EXPLAIN` (capability is static `false` today).
