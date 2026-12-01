# CMF 2.5.1 vs. OSS Flink Kubernetes Operator

**Briefing:** Confluent Manager for Apache Flink (CMF) 2.5.1 delivers an enterprise-ready, multi-cluster control plane that cuts platform engineering overhead and unifies Confluent governance. Enterprise Architecture must account for the custom catalog restriction when integrating PostgreSQL ([catalogs.md](catalogs.md#gap-jdbc--postgres-catalog-in-cmf)).

## Executive overview (VP Engineering)

- **Time to market:** CMF abstracts Kubernetes behind a Web UI, CLI, REST API and MCP server. Teams deploy Flink SQL and JAR workloads on shared compute pools instead of maintaining Flink manifests.
- **Operational and security risk:** instead of building multi-cluster management, a SQL gateway and patching in-house, CMF brings Confluent RBAC, secret isolation, custom deployment validators and vendor-backed CVE patches.
- **Commercial trade-off:** CMF needs a Confluent Enterprise license and ties SQL orchestration to Confluent's control plane. The OSS Flink Kubernetes Operator is license-free, at the cost of more platform engineering.

## Architectural assessment (Enterprise Architecture)

| Domain | CMF 2.5.1 | OSS Flink Operator |
|---|---|---|
| Control plane | Central multi-cluster fleet management on top of the operator | One operator per cluster, managed via GitOps / YAML |
| Metadata and schemas | Native Schema Registry integration and Kafka catalogs | Schema Registry and SQL gateway wired by hand |
| Catalogs | SQL API limited to the built-in Kafka and environment catalogs | Any catalog: `JdbcCatalog`, Hive, Iceberg, … |
| Security | Enterprise RBAC, credentials as CMF Secrets, policy validators | Kubernetes RBAC, Secrets mounted by hand |

## Constraint: custom catalogs and PostgreSQL

CMF's SQL Statements API cannot register catalog plugins such as a PostgreSQL `JdbcCatalog` or a Hive Metastore. SQL is limited to Kafka catalogs (synced with Schema Registry) and one writable environment catalog per environment.

- **Impact:** Postgres schemas cannot be browsed or queried through CMF SQL out of the box; relational schemas are not federated automatically.
- **Pattern 1: explicit JDBC DDL in the environment catalog** (SQL). One `CREATE TABLE … 'connector' = 'jdbc'` per Postgres table to read, enrich against or write to Postgres. Needs the JDBC connector as a CMF artifact: customer code, not supported by Confluent; built in this setup ([artifacts.md](artifacts.md)).
- **Pattern 2: JARs as CMF Applications** (dynamic catalogs). Java or PyFlink jobs register a `JdbcCatalog` themselves and run as CMF Applications, with full upstream catalog flexibility under CMF lifecycle and RBAC. Supported by Confluent; not interactive SQL.
- **Pattern 3: CDC via Kafka** (high volume). Kafka Connect (Debezium) streams Postgres into Kafka, and CMF SQL reads the topics through the Kafka catalog (`*-debezium-registry` formats are built in).

## Fact check against this setup (CMF 2.5.1, 2026-12)

| Statement | Verified |
|---|---|
| Web UI, CLI, REST API, MCP server | UI and REST used here; MCP server present in CMF 2.5.1 (`io.confluent.cmf.mcp`) |
| Multi-cluster, custom validators, RBAC | In the CMF chart (kubeconfigs, `customValidators`, MDS/RBAC); validators are **preview** in 2.5.0. Not used here (no auth) |
| No custom catalogs in SQL | ✅ API has only `catalogs/kafka`; `CREATE CATALOG` rejected |
| "Kafka catalogs read-only" | ❌ corrected above: `CREATE` / `DROP TABLE` work in `cloud`.`kafka` for `ddlEnvironments` (creates/deletes topic + subjects; e2e step 4) |
| Pattern 1 "with the Flink JDBC connector" | ⚠️ not built into CMF: works only as an uploaded, merged connector artifact (customer code); tested against Azure Database for PostgreSQL 18.6 (2 tables, 71 / 88 columns, `jsonb` as `STRING`) |
| "Credential isolation via Flink Secrets" | ✅ for Kafka / Schema Registry; ❌ for JDBC (password is a plain table option) |
| `JdbcCatalog` in Applications (Pattern 2) | Listed as supported for Flink applications ([supported features](https://docs.confluent.io/platform/current/flink/jobs/applications/supported-features.html)); not tested here |
| Licensing | Not verified here; this setup runs CMF with the trial license |
