# Images and versions

| Image | Version | Used by | Set in |
|---|---|---|---|
| `confluentinc/cp-flink-kubernetes-operator` | 1.16.1-cp2 | Flink operator | chart 1.161.2 (`FLINK_OPERATOR_CHART`) |
| `confluentinc/confluent-operator` | 0.2038.24 (CFK 3.4.1) | CFK | chart 0.2038.24 (`CFK_CHART`) |
| `confluentinc/cp-cmf` | 2.5.1 | CMF, its Flink 2.3 compiler container, compile worker | chart 2.5.1 (`CMF_CHART`) |
| `confluentinc/cp-flink-sql` | 2.3-cmf2.5-cp2 (Flink 2.3) | Session cluster + init `copy-lib`; CMF init `azure-fs-plugin` | `computePool.image` in [helm/values.yaml](../helm/values.yaml); `initContainers` in [cmf.yaml](../control-plane/cmf.yaml) (keep equal) |
| `mcr.microsoft.com/azure-storage/azurite` | 3.38.0 | Azurite, CMF's artifact store | [azurite.yaml](../control-plane/azurite.yaml) |
| `curlimages/curl` | 8.11.1 | Pool init `download-jars` | `computePool.downloadImage` |
| cert-manager | v1.21.2 | Operator webhook certificate | `CERT_MANAGER_VERSION` |
| Kubernetes / minikube images | v1.37.0 / v1.39.0 | Cluster | `K8S_VERSION` / minikube |

JARs from Maven Central: pool `lib` `flink-connector-files` 2.3.0 (`computePool.libJars`); CMF artifacts as listed in [artifacts.md](artifacts.md#connector-and-format-artifacts) (`CMF_ARTIFACTS` in `local/minikube.sh`).

Check what runs:

```bash
kubectl --context minikube get pods -A -o json | jq -r '.items[].spec | (.initContainers // [])[].image, .containers[].image' | sort -u
```

Update this file and [architecture.svg](architecture.svg) with every version change.
