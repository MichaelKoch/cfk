# Artifacts: filesystem and JDBC tables

> **Customer code, not supported by Confluent.** CMF 2.5.1 SQL supports only its built-in connectors (Kafka, test connectors, Schema Registry formats; [sql-gateway.md](sql-gateway.md#catalogs)). Everything here uses open-source Apache Flink connectors through CMF's documented custom-connector mechanism plus [three workarounds](#cmf-251-workarounds); recheck them on every CMF upgrade.

CMF ships neither a `filesystem` nor a `jdbc` connector. They come as **CMF artifacts** (JARs per environment in the [artifact store](#artifact-store), an in-cluster Azurite) and are used as tables in `_env_catalog`.`default`. Mechanism: [Confluent custom connectors](https://docs.confluent.io/cp-flink/current/jobs/sql-statements/custom-connectors.html) (CMF 2.4+).

```sql
CREATE TABLE sales (id INT, msg STRING) WITH ('connector' = 'filesystem', 'format' = 'parquet',  -- csv | json | parquet
  'path' = 'abfs://data@<account>.dfs.core.windows.net/sales');
CREATE TABLE pg_customers (id INT, name STRING, PRIMARY KEY (id) NOT ENFORCED) WITH ('connector' = 'jdbc',
  'url' = 'jdbc:postgresql://<host>:5432/<db>', 'table-name' = 'public.customers', 'username' = '<user>', 'password' = '<pw>');
INSERT OVERWRITE sales SELECT ...;   -- BATCH
SELECT * FROM pg_customers;          -- BATCH: bounded scan
```

## Artifact store

CMF attaches a statement's artifacts to its job, and the session cluster downloads them **for each statement**; CMF has no cache for that (`cmf.artifacts.cache` is ignored since 2.5) and rejects `pipeline.jars` / `user.artifacts.*` in statements. So the store sits in the cluster: [Azurite](https://github.com/Azure/Azurite) 3.38.0 ([azurite.yaml](../control-plane/azurite.yaml), `confluent-control-plane`, 2Gi PVC). The 58 MB `flink-parquet.jar` then takes well under a second instead of ~10 s from Azure ([performance](#performance)).

| What | Where |
|---|---|
| Azurite (Blob only), Service `cmfartifacts:80`, account `cmfartifacts`, container `cmf` (created by a `postStart` hook: the wasb client does not create it) | [azurite.yaml](../control-plane/azurite.yaml) |
| Secret `cmf-artifact-store` (`account-key`, random, generated once) → Azurite `AZURITE_ACCOUNTS`, CMF env `ARTIFACT_STORE_KEY` | `deploy`; [cmf.yaml](../control-plane/cmf.yaml) `extraEnv` |
| `cmf.artifacts`: `basePath: wasb://cmf@cmfartifacts.confluent-control-plane.svc.cluster.local/artifacts`, key `fs.azure.account.key.<host>`; adds the compile worker `cmf-compile-worker` | [cmf.yaml](../control-plane/cmf.yaml) |
| Pool key `fs.azure.account.key.<host>` | chart value `artifactStore` (key filled by `deploy` from the Secret) |
| Upload of artifacts that are missing or not `READY` from Maven Central (checked against Maven's `.sha1`) | `CMF_ARTIFACTS` in [minikube.sh](../local/minikube.sh) |

- **`wasb://`, not `abfs://`:** Azurite has no ADLS Gen2 (`dfs`) endpoint. Both schemes come from the same Flink plugin `azure-fs-hadoop`.
- **The Service name is the storage account:** wasb uses the host after `@` as the endpoint (`http`, port 80) and its first label as the account; Azurite reads the account from the first label of the `Host` header.
- **Lost or changed store** (new PVC, other base path): CMF reports the artifacts as `FILE_MISSING`; `deploy` deletes and uploads them again. Compiled plans of statements live there too.
- **Outside minikube:** an Azure storage account in the cluster's region is fast enough; set `cmf.artifacts.basePath` / `configuration` to `abfs://…` and the pool key through `azureStorage`.

## Azure storage for filesystem tables

`azure-storage.txt` (repo root, git-ignored): the storage account's connection string. The account needs a hierarchical namespace (ADLS Gen2); any container can hold table files (the e2e test uses `cmf`, folder `data`). Without the file there are no filesystem tables on Azure (JDBC tables still work). `deploy` passes the key to the pool: `fs.azure.account.key.<account>.dfs.core.windows.net` (chart value `azureStorage`, generated).

Both keys are not in git, but they are in the pool spec (CMF API, FlinkComputePool, Flink ConfigMap). Rotate the Azure key: new key into `azure-storage.txt`, rerun `deploy`.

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
| Bundled `azure-fs-hadoop` plugin lacks `jackson-core`: every access to the artifact store fails (`NoClassDefFoundError: com/fasterxml/jackson/core/JsonParseException`) | Init container `azure-fs-plugin` copies the plugin of the `cp-flink-sql` image to `cmf.artifacts.extraPluginsDir` ([cmf.yaml](../control-plane/cmf.yaml)) |
| `filesystem` artifact alone fails at runtime (`NoClassDefFoundError: …BulkReaderFormatFactory`): `flink-csv` / `flink-json` in the image's `lib` implement its interfaces, `org.apache.flink.*` loads parent-first | `computePool.libJars` adds `flink-connector-files` to the pool's `lib` (init containers, no custom image) |
| Reading Parquet fails to compile (`NoClassDefFoundError: org/w3c/dom/Node`): CMF's class allowlist blocks the JDK XML API that Hadoop needs | `cmf.sql.classAllowlist` += `org\.w3c\.dom\..*`, `org\.xml\.sax\..*` |

## Performance

`SELECT *` on a small Parquet table on Azure (3 rows), BATCH, end to end through CMF (submit until `COMPLETED`), JobManager 2 CPU, minikube on WSL 2:

| Artifact store | Total |
|---|---|
| Azure Blob (`abfs://`, before) | 31–35 s |
| Azurite in the cluster (`wasb://`) | 17–18 s (27 s for the first statement after a pool restart) |

The rest is building the job from the 58 MB `flink-parquet.jar` (~9 s) and the Flink job itself (~8 s); a CSV query (small artifacts) took 13–14 s before the change. With a 0.5 CPU JobManager job building was throttled: a Parquet query took 49 s.

## Limits

- **Postgres tables in this setup:** `sales_productmgmt_internal_productfeed_channelpilot` (71 columns, ~2 M rows) and `sales_productmgmt_internal_style_pda` (88 columns, ~0.9 M rows) from database `pda` on Azure Database for PostgreSQL 18.6 (`sslmode=require`). DDL generated from `information_schema` (`text`/`jsonb` → `STRING`, `double precision` → `DOUBLE`, `timestamp` → `TIMESTAMP(6)`, primary key `NOT ENFORCED`); credentials in the git-ignored `postgres.env`, not in the repo. `SELECT … LIMIT 5` ~30 s; `LIMIT` is pushed down to Postgres, but full scans read millions of rows.
- **No JDBC catalog:** one `CREATE TABLE` per Postgres table ([gap](catalogs.md#gap-jdbc--postgres-catalog-in-cmf)). JDBC reads are bounded scans, no change capture.
- **Credentials are table options** (stored by CMF, masked in errors); CMF Secrets cannot be used for connector options. Use a read-only Postgres user. TaskManagers connect to Postgres, not CMF.
- **No partitioned filesystem tables:** reads fail to compile (the compile worker cannot list `abfs://`). Keep the partition value as a column.
- **BATCH only** for filesystem writes (no checkpointing). `DROP TABLE` keeps the files.
- Artifacts always resolve to their latest version; they belong to the environment (`deploy` re-uploads after a rename).
- Support: see the note at the top ([supported features](https://docs.confluent.io/cp-flink/current/jobs/applications/supported-features.html)).
