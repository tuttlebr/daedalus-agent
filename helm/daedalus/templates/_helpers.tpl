{{- define "daedalus.name" -}}
{{- default .Chart.Name .Values.global.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "daedalus.fullname" -}}
{{- if .Values.global.fullnameOverride -}}
{{- .Values.global.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.global.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "daedalus.labels" -}}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "daedalus.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion }}
app.kubernetes.io/managed-by: Helm
{{- end -}}

{{- define "daedalus.nodePlacement" -}}
{{- $allowedNodes := .Values.global.nodePlacement.allowedNodes -}}
{{- $globalAllowedArchitectures := .Values.global.nodePlacement.allowedArchitectures | default (list) -}}
{{- $allowedArchitectures := .allowedArchitectures | default $globalAllowedArchitectures -}}
{{- if or $allowedNodes $allowedArchitectures }}
affinity:
  nodeAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
      nodeSelectorTerms:
        - matchExpressions:
            {{- if $allowedNodes }}
            - key: kubernetes.io/hostname
              operator: In
              values:
              {{- range $allowedNodes }}
                - {{ . | quote }}
              {{- end }}
            {{- end }}
            {{- if $allowedArchitectures }}
            - key: kubernetes.io/arch
              operator: In
              values:
              {{- range $allowedArchitectures }}
                - {{ . | quote }}
              {{- end }}
            {{- end }}
{{- end }}
{{- end -}}

{{- /*
Render an image by immutable digest when configured, otherwise fall back to
the explicit tag. Call with: include "daedalus.image" .Values.images.backend
*/ -}}
{{- define "daedalus.image" -}}
{{- if .digest -}}
{{- printf "%s@%s" .repository .digest -}}
{{- else -}}
{{- printf "%s:%s" .repository .tag -}}
{{- end -}}
{{- end -}}

{{- define "daedalus.redisSecretName" -}}
{{- .Values.redis.auth.existingSecret | default (printf "%s-redis-auth" (include "daedalus.fullname" .)) -}}
{{- end -}}

{{- define "daedalus.contentCredentialsEnv" -}}
{{- $c := .Values.contentCredentials -}}
{{- if not (has $c.mode (list "off" "local")) -}}
{{- fail "contentCredentials.mode must be off or local" -}}
{{- end -}}
- name: C2PA_SIGNING_MODE
  value: {{ $c.mode | quote }}
{{- if ne $c.mode "off" }}
{{- $_ := required "contentCredentials.existingSecret is required for signing" $c.existingSecret }}
- name: C2PA_CREATOR_NAME
  value: {{ required "contentCredentials.creatorName is required" $c.creatorName | quote }}
- name: C2PA_CERTIFICATE_FILE
  value: /etc/c2pa/chain.pem
- name: C2PA_SIGNING_ALGORITHM
  value: {{ $c.signingAlgorithm | quote }}
- name: C2PA_PRIVATE_KEY_FILE
  value: /etc/c2pa/key.pem
{{- end }}
{{- end -}}

{{- define "daedalus.contentCredentialsMount" -}}
{{- if ne .Values.contentCredentials.mode "off" -}}
- name: content-credentials
  mountPath: /etc/c2pa
  readOnly: true
{{- end -}}
{{- end -}}

{{- define "daedalus.contentCredentialsVolume" -}}
{{- $c := .Values.contentCredentials -}}
{{- if ne $c.mode "off" -}}
- name: content-credentials
  secret:
    secretName: {{ $c.existingSecret | quote }}
    defaultMode: 0440
    items:
      - key: {{ $c.certificateKey | quote }}
        path: chain.pem
      - key: {{ $c.privateKeyKey | quote }}
        path: key.pem
{{- end -}}
{{- end -}}

{{- define "daedalus.redisTlsSecretName" -}}
{{- required "redis.tls.existingSecret is required when redis.tls.enabled=true" .Values.redis.tls.existingSecret -}}
{{- end -}}

{{- /*
Restart Redis and every in-chart client when the ACL configuration changes:
Helm-managed values or, for redis.auth.existingSecret, the Secret's stored
version, read at upgrade time. Redis ignores forceRedeploy, so this is what
rolls it through a credential rotation.
*/ -}}
{{- define "daedalus.redisAuthConfigChecksum" -}}
{{- $version := include "daedalus.secretVersion" (dict "context" . "name" .Values.redis.auth.existingSecret) -}}
{{- if $version -}}
{{- dict "auth" .Values.redis.auth "existingSecretVersion" $version | toJson | sha256sum -}}
{{- else -}}
{{- toJson .Values.redis.auth | sha256sum -}}
{{- end -}}
{{- end -}}

{{- /*
The stored version (UID and resourceVersion) of a Secret the chart doesn't
own; empty when the name is unset or the Secret can't be read, as when
rendering without a cluster. Any write changes it, so rotating the Secret rolls
its consumers without hashing its content.
*/ -}}
{{- define "daedalus.secretVersion" -}}
{{- with .name -}}
{{- $secret := lookup "v1" "Secret" $.context.Release.Namespace . -}}
{{- if $secret -}}
{{- printf "%s/%s" $secret.metadata.uid $secret.metadata.resourceVersion -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "daedalus.redisTlsSecretVersion" -}}
{{- if .Values.redis.tls.enabled -}}
{{- include "daedalus.secretVersion" (dict "context" . "name" (include "daedalus.redisTlsSecretName" .)) -}}
{{- end -}}
{{- end -}}

{{- define "daedalus.documentObjectSecretName" -}}
{{- .Values.documentObjectStorage.auth.existingSecret | default (printf "%s-document-objects" (include "daedalus.fullname" .)) -}}
{{- end -}}

{{- define "daedalus.documentObjectNetworkMode" -}}
{{- $mode := .Values.documentObjectStorage.networkPolicy.mode | default "inCluster" -}}
{{- if not (has $mode (list "inCluster" "external")) -}}
{{- fail "documentObjectStorage.networkPolicy.mode must be inCluster or external" -}}
{{- end -}}
{{- $mode -}}
{{- end -}}

{{- define "daedalus.documentObjectRequestTimeoutMs" -}}
{{- $timeout := int (.Values.documentObjectStorage.requestTimeoutMs | default 300000) -}}
{{- if or (lt $timeout 100) (gt $timeout 900000) -}}
{{- fail "documentObjectStorage.requestTimeoutMs must be between 100 and 900000" -}}
{{- end -}}
{{- $timeout -}}
{{- end -}}

{{/* The UI and scheduler must agree on who can opt in. Preserve the original
     primary account override for installations that already set it. */}}
{{- define "daedalus.autonomousAccounts" -}}
{{- $settings := .Values.autonomousAgent -}}
{{- $primary := $settings.userId | toString | trim -}}
{{- if hasKey $settings.env.overrides "AUTONOMOUS_USER_ID" -}}
{{- $primary = get $settings.env.overrides "AUTONOMOUS_USER_ID" | toString | trim -}}
{{- end -}}
{{- if hasKey $settings.env.overrides "AUTONOMOUS_PERSONAL_USERS" -}}
{{- fail "Use autonomousAgent.personalUsers to configure additional accounts" -}}
{{- end -}}
{{- $accounts := list -}}
{{- if hasKey $settings "personalUsers" -}}
{{- $accounts = $settings.personalUsers -}}
{{- end -}}
{{- if or (not (kindIs "slice" $accounts)) (gt (len $accounts) 8) (gt (len (toJson $accounts)) 120000) -}}
{{- fail "autonomousAgent.personalUsers requires a list of up to 8 accounts and at most 120000 JSON bytes" -}}
{{- end -}}
{{- $seen := dict $primary true -}}
{{- range $account := $accounts -}}
{{- if or (not (kindIs "map" $account)) (ne (len $account) 2) (not (kindIs "string" $account.userId)) (not (regexMatch "^[A-Za-z0-9_.@-]{1,128}$" $account.userId)) (hasKey $seen $account.userId) -}}
{{- fail "Each personal account needs a distinct userId separate from the primary account" -}}
{{- end -}}
{{- $_ := set $seen $account.userId true -}}
{{- $tools := $account.allowedTools -}}
{{- if or (not (kindIs "slice" $tools)) (not $tools) (gt (len $tools) 100) (ne (len $tools) (len (uniq $tools))) -}}
{{- fail "Each personal account needs 1 to 100 distinct allowedTools" -}}
{{- end -}}
{{- range $tool := $tools -}}
{{- if or (not (kindIs "string" $tool)) (not (regexMatch "^[A-Za-z0-9_.:-]{1,200}$" $tool)) -}}
{{- fail "Use exact tool names in autonomousAgent.personalUsers" -}}
{{- end -}}
{{- end -}}
{{- end -}}
- name: AUTONOMOUS_USER_ID
  value: {{ $primary | quote }}
- name: AUTONOMOUS_PERSONAL_USERS
  value: {{ $accounts | toJson | quote }}
{{- end -}}
