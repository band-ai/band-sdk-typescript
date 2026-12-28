{{- define "band.selectorLabels" -}}
app: {{ .Release.Name }}
{{- end }}

{{- define "band.labels" -}}
{{ include "band.selectorLabels" . }}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}
