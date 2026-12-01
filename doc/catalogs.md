# CMF vs. open-source Flink

This setup (CMF 2.5.1, Flink 2.3) compared with open-source Flink 2.3, as of 2026-12. A **catalog** discovers tables from the source; a **table** is one `CREATE TABLE … WITH ('connector' = …)`.

| Feature | This setup (CMF 2.5.1) | Open-source Flink 2.3 |
|---|---|---|
| Kafka + Schema Registry **catalog** | ✅ `cloud`.`kafka` (Confluent only) | ❌ one `CREATE TABLE` per topic |
| `filesystem` tables, `csv` / `json` / `parquet` | ✅ via artifacts + pool `lib` JAR ([artifacts.md](artifacts.md)); not partitioned, BATCH writes | ✅ built in (`parquet` with Hadoop) |
| `jdbc` tables (Postgres) | ✅ via merged artifact | ✅ `flink-connector-jdbc` 4.1.0-2.2 (no 2.3 build) |
| JDBC / Postgres **catalog** | ❌ ([gap](#gap-jdbc--postgres-catalog-in-cmf)) | ✅ `CREATE CATALOG … ('type' = 'jdbc')` |
| `CREATE CATALOG` | ❌ "Statement type not supported yet" | ✅ |
| Connector credentials | plain table options only | table options |

## Gap: JDBC / Postgres catalog in CMF

Decision briefing incl. mitigation patterns: [cmf-vs-oss-operator.md](cmf-vs-oss-operator.md).

CMF has no JDBC catalog and none is announced:

- The CMF REST API has one catalog type: `/cmf/api/v1/catalogs/kafka` (`kind: KafkaCatalog`; API spec in the CMF 2.5.1 image).
- `CREATE CATALOG` is rejected; custom catalog implementations cannot be registered ([CMF catalogs](https://docs.confluent.io/platform/current/flink/configure/catalog.html)).
- "`JdbcCatalog` supported" in Confluent's [supported features](https://docs.confluent.io/platform/current/flink/jobs/applications/supported-features.html) applies to Flink **applications** (Java Table API jobs), not SQL statements.
- PostgreSQL as CMF's own database (`cmf.database.type: jdbc`) stores CMF metadata, not queryable data.

| Workaround | Result | Confluent support |
|---|---|---|
| **JDBC tables in `_env_catalog`** (this setup) | Interactive, joinable with Kafka and Azure tables; one table each | mechanism yes, JDBC connector "customer code" |
| Generated JDBC tables | Script creates them from Postgres' `information_schema`; rerun on schema changes | as above |
| Flink application with `JdbcCatalog` | Real catalog in a Java job; not interactive | yes |
| Open-source Flink SQL Gateway | Real catalog, interactive; outside CMF | no |
