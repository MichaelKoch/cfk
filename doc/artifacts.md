# Artifacts: filesystem and JDBC tables

> **Customer code, not supported by Confluent.** CMF 2.5.1 SQL supports only its built-in connectors (Kafka, test connectors, Schema Registry formats; [sql-gateway.md](sql-gateway.md#catalogs)). Everything here uses open-source Apache Flink connectors through CMF's documented custom-connector mechanism plus [three workarounds](#cmf-251-workarounds); recheck them on every CMF upgrade.

CMF ships neither a `filesystem` nor a `jdbc` connector. They come as **CMF artifacts** (JARs per environment in Azure Blob) and are used as tables in `_env_catalog`.`default`. Mechanism: [Confluent custom connectors](https://docs.confluent.io/cp-flink/current/jobs/sql-statements/custom-connectors.html) (CMF 2.4+).

```sql
CREATE TABLE sales (id INT, msg STRING) WITH ('connector' = 'filesystem', 'format' = 'parquet',  -- csv | json | parquet
  'path' = 'abfs://data@<account>.dfs.core.windows.net/sales');
CREATE TABLE pg_customers (id INT, name STRING, PRIMARY KEY (id) NOT ENFORCED) WITH ('connector' = 'jdbc',
  'url' = 'jdbc:postgresql://<host>:5432/<db>', 'table-name' = 'public.customers', 'username' = '<user>', 'password' = '<pw>');
INSERT OVERWRITE sales SELECT ...;   -- BATCH
SELECT * FROM pg_customers;          -- BATCH: bounded scan
```

## Setup

`azure-storage.txt` (repo root, git-ignored): the storage account's connection string. The account needs a hierarchical namespace (ADLS Gen2) and a container `cmf`; any other container of the account can hold table files (e.g. `data`). Without the file, artifacts stay off. `local/minikube.sh deploy` then:

| What | Where |
|---|---|
| Secret `cmf-azure-storage` → CMF env `AZURE_STORAGE_KEY` | `confluent-control-plane`, [cmf.yaml](../control-plane/cmf.yaml) `extraEnv` |
| `cmf.artifacts`: `basePath: abfs://cmf@<account>.dfs.core.windows.net/artifacts`, key via `${AZURE_STORAGE_KEY}`; adds the compile worker `cmf-compile-worker` | generated CMF values |
| Pool key `fs.azure.account.key.<account>.dfs.core.windows.net` | chart value `azureStorage` (generated) |
| Upload of missing artifacts from Maven Central (checked against Maven's `.sha1`) | `CMF_ARTIFACTS` in [minikube.sh](../local/minikube.sh) |

The key is not in git, but it is in the pool spec (CMF API, FlinkComputePool, Flink ConfigMap). Rotate: new key into `azure-storage.txt`, rerun `deploy`.

## Connector and format artifacts

Labels `cmf.confluent.io/sql-artifact-type` (`connector` / `format`) and `cmf.confluent.io/sql-artifact-identifier` (the `connector` / `format` option). One artifact per identifier; names end in `.jar` with at most one dot.

| Artifact | Type / identifier | JARs |
|---|---|---|
| `flink-connector-files.jar` | connector `filesystem` | `flink-connector-files` 2.3.0 |
| `flink-csv.jar` | format `csv` | `flink-csv` 2.3.0 |
| `flink-json.jar` | format `json` | `flink-json` 2.3.0 |
| `flink-parquet.jar` | format `parquet` | merged: `flink-sql-parquet` 2.3.0 + `hadoop-client-api` / `-runtime` 3.3.6 |
| `flink-connector-jdbc.jar` | connector `jdbc` | merged: `flink-connector-jdbc-core` + `-postgres` 4.1.0-2.2 (Flink 2.2 build), `postgresql` 42.7.15, `openlineage-sql-java` + `openlineage-java` 1.32.0 |

Merged by [merge-jars.py](../local/merge-jars.py) (first file wins, `META-INF/services` concatenated): CMF loads only the one artifact per identifier, so dialect, driver and Hadoop must be inside it.

## CMF 2.5.1 workarounds

| Problem | Fix |
|---|---|
| Bundled `azure-fs-hadoop` plugin lacks `jackson-core`: every `abfs://` access fails (`NoClassDefFoundError: com/fasterxml/jackson/core/JsonParseException`) | Init container `azure-fs-plugin` copies the plugin of the `cp-flink-sql` image to `cmf.artifacts.extraPluginsDir` ([cmf.yaml](../control-plane/cmf.yaml)) |
| `filesystem` artifact alone fails at runtime (`NoClassDefFoundError: …BulkReaderFormatFactory`): `flink-csv` / `flink-json` in the image's `lib` implement its interfaces, `org.apache.flink.*` loads parent-first | `computePool.libJars` adds `flink-connector-files` to the pool's `lib` (init containers, no custom image) |
| Reading Parquet fails to compile (`NoClassDefFoundError: org/w3c/dom/Node`): CMF's class allowlist blocks the JDK XML API that Hadoop needs | `cmf.sql.classAllowlist` += `org\.w3c\.dom\..*`, `org\.xml\.sax\..*` |

## Performance

Same query (`SELECT * … WHERE name LIKE '%83%' LIMIT 100`, 1,000 rows on Azure), end to end through CMF, JobManager 2 CPU:

| Format | Total | Until the job starts | Flink job |
|---|---|---|---|
| CSV | 13–14 s | 2 s | 7 s |
| Parquet | 31–34 s | 19–21 s (download of the 60 MB `flink-parquet.jar` ~10 s + building the job ~9 s) | 8.5 s |

The JobManager downloads every artifact a statement uses from Azure for each statement. With 0.5 CPU it was throttled during job building: the same Parquet query took 49 s.

## Limits

- **Postgres tables in this setup:** `sales_productmgmt_internal_productfeed_channelpilot` (71 columns, ~2 M rows) and `sales_productmgmt_internal_style_pda` (88 columns, ~0.9 M rows) from database `pda` on Azure Database for PostgreSQL 18.6 (`sslmode=require`). DDL generated from `information_schema` (`text`/`jsonb` → `STRING`, `double precision` → `DOUBLE`, `timestamp` → `TIMESTAMP(6)`, primary key `NOT ENFORCED`); credentials in the git-ignored `postgres.env`, not in the repo. `SELECT … LIMIT 5` ~30 s; `LIMIT` is pushed down to Postgres, but full scans read millions of rows.
- **No JDBC catalog:** one `CREATE TABLE` per Postgres table ([gap](catalogs.md#gap-jdbc--postgres-catalog-in-cmf)). JDBC reads are bounded scans, no change capture.
- **Credentials are table options** (stored by CMF, masked in errors); CMF Secrets cannot be used for connector options. Use a read-only Postgres user. TaskManagers connect to Postgres, not CMF.
- **No partitioned filesystem tables:** reads fail to compile (the compile worker cannot list `abfs://`). Keep the partition value as a column.
- **BATCH only** for filesystem writes (no checkpointing). `DROP TABLE` keeps the files.
- Artifacts always resolve to their latest version; they belong to the environment (`deploy` re-uploads after a rename).
- Support: see the note at the top ([supported features](https://docs.confluent.io/cp-flink/current/jobs/applications/supported-features.html)).
