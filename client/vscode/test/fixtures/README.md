# Test fixtures

No production systems and no real secrets are used.

## `cmf/` – recorded from CMF 2.5.1

Recorded on 2026-11-27 from a local CMF 2.5.1 (`/cmf/api/v1/system-information` → `"version": "2.5.1"`,
shared compute pool, Flink 2.3, see `doc/sql-gateway.md`) with `curl`. Anonymised: resource `uid`s,
the git revision, page tokens (replaced by synthetic base64 tokens), Confluent Cloud host names
(`*.example.invalid`) and the compute pool's pod template. Result pages were truncated to a few rows.
Derived (not a single recorded response): `statements-page.json` (two recorded statements put into the
recorded `StatementsPage` envelope).

Notable recorded behaviour the adapter relies on:

| Fixture | Behaviour |
|---|---|
| `statement-show-catalogs.json` | SHOW/DESCRIBE rows are inline in `.result`, `/results` answers 400 (`error-400-not-select.json`) |
| `results-changelog.json` | `op` 0/1/2/3 = +I/-U/+U/-D |
| `results-select.json` | bounded result: `nextPageToken: ""` = end |
| `results-streaming-page1.json` | unbounded result: non-empty `nextPageToken`; a follow-up request without token is rejected (`error-400-token-required.json`) |
| `statement-explain-failed.json` | CMF 2.5.1 rejects `EXPLAIN` (`FAILED`, "Statement type not supported yet.") |
| `statement-insert-running.json` | `INSERT_INTO` stays `RUNNING` without results (detached job) |
| `statement-stopped.json` | `PUT` with `spec.stopped: true` → `STOPPED`; timestamps in `metadata` → 422 (`error-422-update-timestamp.json`) |

## `gateway/` – constructed from the Flink sources

No SQL Gateway was available. The bodies follow the OpenAPI specs `docs/static/generated/rest_v{1..4}_sql_gateway.yml`
and the serializers in `flink-table/flink-sql-gateway/.../rest/serde` (`FetchResultsResponseBodySerializer`,
`ResultInfoSerializer`, `LogicalTypeJsonSerializer`) and `FetchResultsHeaders.buildNextUri` of Apache Flink.
Replace them with recorded responses once a gateway is available.
