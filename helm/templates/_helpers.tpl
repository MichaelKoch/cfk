{{- define "sql-shared.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/* metadata of a CR: name (.name), release namespace, labels */}}
{{- define "sql-shared.metadata" -}}
metadata:
  name: {{ .name }}
  namespace: {{ .root.Release.Namespace }}
  labels: {{- include "sql-shared.labels" .root | nindent 4 }}
  {{- with .annotations }}
  annotations: {{- toYaml . | nindent 4 }}
  {{- end }}
{{- end -}}

{{- define "sql-shared.cmfRestClassRef" -}}
cmfRestClassRef:
  name: {{ .Values.cmfRestClass.name }}
  namespace: {{ .Release.Namespace }}
{{- end -}}

{{/* Kubernetes namespace of the Flink pods */}}
{{- define "sql-shared.namespace" -}}
{{- .Values.environment.kubernetesNamespace | default .Release.Namespace -}}
{{- end -}}

{{/* Pod template of the session cluster: computePool.podTemplate plus the chart's tolerations and nodeSelector */}}
{{/* Pool flinkConfiguration plus the prewarm minimum of slots (an explicit slotmanager.number-of-slots.min wins) */}}
{{- define "sql-shared.poolFlinkConfiguration" -}}
{{- $pool := .Values.computePool -}}
{{- $conf := deepCopy ($pool.flinkConfiguration | default dict) -}}
{{- $tms := int ((($pool.prewarm | default dict).taskManagers) | default 0) -}}
{{- if and (gt $tms 0) (not (hasKey $conf "slotmanager.number-of-slots.min")) -}}
{{- $slots := int (get $conf "taskmanager.numberOfTaskSlots" | default 1) -}}
{{- $_ := set $conf "slotmanager.number-of-slots.min" (mul $tms $slots | toString) -}}
{{- end -}}
{{- with .Values.azureStorage -}}
{{- if and .accountName .accountKey -}}
{{/* abfs:// for filesystem tables */}}
{{- $_ := set $conf (printf "fs.azure.account.key.%s.dfs.core.windows.net" .accountName) .accountKey -}}
{{- end -}}
{{- end -}}
{{- with .Values.artifactStore -}}
{{- if and .host .accountKey -}}
{{/* wasb:// for CMF artifacts (connector/format JARs) on Azurite */}}
{{- $_ := set $conf (printf "fs.azure.account.key.%s" .host) .accountKey -}}
{{- end -}}
{{- end -}}
{{- toYaml $conf -}}
{{- end -}}

{{- define "sql-shared.poolPodTemplate" -}}
{{- $pt := deepCopy (.Values.computePool.podTemplate | default dict) -}}
{{- $spec := get $pt "spec" | default dict -}}
{{- with .Values.tolerations -}}
{{- $_ := set $spec "tolerations" (concat (get $spec "tolerations" | default list) .) -}}
{{- end -}}
{{- with .Values.nodeSelector -}}
{{- $_ := set $spec "nodeSelector" (merge (get $spec "nodeSelector" | default dict) .) -}}
{{- end -}}
{{- with .Values.computePool.libJars -}}
{{/* /opt/flink/lib = the image's lib + these JARs: init containers fill an emptyDir mounted over it (JobManager and
     TaskManagers). Classes in lib load parent-first, unlike job JARs (CMF connector artifacts) */}}
{{- $cmds := list "set -e" "cd /lib-out" -}}
{{- range . -}}
{{- $cmds = append $cmds (printf "curl -fsSL --retry 3 -o %s %s" (base . | quote) (. | quote)) -}}
{{- end -}}
{{- $mount := dict "name" "flink-lib" "mountPath" "/lib-out" -}}
{{- $res := dict "requests" (dict "cpu" "50m" "memory" "64Mi") "limits" (dict "cpu" "500m" "memory" "256Mi") -}}
{{- $init := list
      (dict "name" "copy-lib" "image" $.Values.computePool.image "command" (list "sh" "-c" "cp /opt/flink/lib/* /lib-out/") "resources" $res "volumeMounts" (list $mount))
      (dict "name" "download-jars" "image" $.Values.computePool.downloadImage "command" (list "sh" "-c" (join "\n" $cmds)) "resources" $res "volumeMounts" (list $mount)) -}}
{{- $_ := set $spec "initContainers" (concat (get $spec "initContainers" | default list) $init) -}}
{{- $_ := set $spec "volumes" (append (get $spec "volumes" | default list) (dict "name" "flink-lib" "emptyDir" dict)) -}}
{{- $main := dict "name" "flink-main-container" "volumeMounts" (list (dict "name" "flink-lib" "mountPath" "/opt/flink/lib")) -}}
{{- $_ := set $spec "containers" (append (get $spec "containers" | default list) $main) -}}
{{- end -}}
{{- if $spec -}}
{{- $_ := set $pt "spec" $spec -}}
{{- end -}}
{{- toYaml $pt -}}
{{- end -}}

{{/* Fail early when the Confluent Cloud catalog is enabled without credentials */}}
{{- define "sql-shared.validate" -}}
{{- $cc := .Values.confluentCloud -}}
{{- if $cc.enabled -}}
{{- range $what, $c := dict "kafka" $cc.kafka "schemaRegistry" $cc.schemaRegistry -}}
{{- if not (or $c.existingSecret (and $c.apiKey $c.apiSecret)) -}}
{{- fail (printf "confluentCloud.enabled needs confluentCloud.%s.apiKey/apiSecret (-f helm/secrets.yaml, format helm/secrets.example.yaml) or confluentCloud.%s.existingSecret; or set confluentCloud.enabled=false" $what $what) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
