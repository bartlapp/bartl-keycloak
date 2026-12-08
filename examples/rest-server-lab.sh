#!/usr/bin/env bash
# Disposable single-node qualification receiver, not independent backup storage.
# Select the deployment through its approved direnv selector, then invoke with
# Bash from this repository root. Supply BACKUP_HOST with DNS pointing at this
# cluster's kube-system Traefik ingress; trust stays confined to fixture clients.
set -euo pipefail
: "${VALUES:?Select the retained installation context first}" "${DEPLOYMENT:?}"
: "${WORK_DIR:?}" "${BACKUP_HOST:?Supply the fixture ingress hostname}"
command -v yq >/dev/null
command -v htpasswd >/dev/null
export DEPLOYMENT
INSTANCE=$(yq -er '.deployments[strenv(DEPLOYMENT)].instance' "$VALUES")
CLUSTER_ID=$(yq -er '.deployments[strenv(DEPLOYMENT)].cluster' "$VALUES")
NS=$(yq -er '.deployments[strenv(DEPLOYMENT)].namespace' "$VALUES")
export CLUSTER_ID
KUBE_CONTEXT=$(yq -er '.clusters[strenv(CLUSTER_ID)].kubeconfig.context' "$VALUES")
KUBECONFIG=${KUBECONFIG:-"$WORK_DIR/clusters/$CLUSTER_ID/base/kubeconfig"}
export KUBECONFIG
kubectl --kubeconfig "$KUBECONFIG" config get-contexts "$KUBE_CONTEXT" -o name |
  jq -Rse --arg context "$KUBE_CONTEXT" 'split("\n") | index($context) != null' >/dev/null
INSTALL_DIR="$WORK_DIR/clusters/$CLUSTER_ID/applications/$INSTANCE"
if [ "$DEPLOYMENT" != "$INSTANCE" ]; then INSTALL_DIR="$INSTALL_DIR/deployments/$DEPLOYMENT"; fi
BACKUP_NS=${BACKUP_NS:-keycloak-repository}
TARGET_DEPLOYMENT=${TARGET_DEPLOYMENT:-keycloak-recovery}
export TARGET_DEPLOYMENT
yq -i '
  .deployments[strenv(TARGET_DEPLOYMENT)] = ({
    "instance": .deployments[strenv(DEPLOYMENT)].instance,
    "cluster": .deployments[strenv(DEPLOYMENT)].cluster,
    "namespace": "keycloak-green",
    "release": .deployments[strenv(DEPLOYMENT)].release,
    "package": .deployments[strenv(DEPLOYMENT)].package
  } * (.deployments[strenv(TARGET_DEPLOYMENT)] // {}))
' "$VALUES"
test "$(yq -er '.deployments[strenv(TARGET_DEPLOYMENT)].cluster' "$VALUES")" = "$CLUSTER_ID"
test "$(yq -er '.deployments[strenv(TARGET_DEPLOYMENT)].instance' "$VALUES")" = "$INSTANCE"
LAB="$INSTALL_DIR/receiver-lab"
REPOSITORY_INPUTS="$INSTALL_DIR/repository"
HOST=$BACKUP_HOST
WORKER=ghcr.io/bartlapp/bartl-keycloak-backup@sha256:c770a00be0eb661c4c10eefe5dbebe9ab755f7a2650398cd9172d9aa6f4897d7
KC_INSTANCE=$INSTANCE
REPOSITORY="rest:https://$HOST/keycloak/"
export KC_INSTANCE REPOSITORY
# Refuse to repoint retained inputs. mkdir below also prevents regeneration.
yq -e '
  .services[strenv(KC_INSTANCE)].backup as $backup |
  ($backup.endpoint == null) and
  ($backup.repository == null or $backup.repository == strenv(REPOSITORY)) and
  (.resolved.backup.bindings[strenv(KC_INSTANCE)] == null)
' "$VALUES" >/dev/null
umask 077
mkdir "$LAB"
mkdir "$REPOSITORY_INPUTS"
printf '%s' "$(openssl rand -hex 32)" > "$REPOSITORY_INPUTS/password"
printf keycloak > "$REPOSITORY_INPUTS/username"
printf '%s' "$(openssl rand -hex 32)" > "$REPOSITORY_INPUTS/restPassword"
# Native rest-server authentication requires bcrypt; the username owns /keycloak/.
htpasswd -niB keycloak < "$REPOSITORY_INPUTS/restPassword" > "$LAB/htpasswd"
openssl req -x509 -newkey rsa:3072 -nodes -days 7 \
  -keyout "$LAB/tls.key" -out "$LAB/tls.crt" -subj "/CN=$HOST" \
  -addext "subjectAltName=DNS:$HOST" -addext 'basicConstraints=critical,CA:TRUE' \
  2> "$LAB/certificate-generation.log"
cp "$LAB/tls.crt" "$REPOSITORY_INPUTS/ca.crt"
kubectl --context "$KUBE_CONTEXT" create namespace "$BACKUP_NS"
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" create secret tls receiver-tls \
  --cert="$LAB/tls.crt" --key="$LAB/tls.key"
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" create secret generic receiver-auth --from-file="$LAB/htpasswd"
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" create secret generic keycloak-backup --from-file="$REPOSITORY_INPUTS/"
cat > "$LAB/receiver.yaml" <<EOF
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: repository
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 10Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: backup-store
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels: {app: backup-store}
  template:
    metadata:
      labels: {app: backup-store}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: rest-server
          image: docker.io/restic/rest-server@sha256:d2aff06f47eb38637dff580c3e6bce4af98f386c396a25d32eb6727ec96214a5
          command: [rest-server]
          args: [--path, /data, --listen, ':8000', --htpasswd-file, /auth/htpasswd, --private-repos, --append-only]
          ports: [{containerPort: 8000}]
          readinessProbe:
            tcpSocket: {port: 8000}
          volumeMounts:
            - {name: data, mountPath: /data}
            - {name: auth, mountPath: /auth, readOnly: true}
      volumes:
        - name: data
          persistentVolumeClaim: {claimName: repository}
        - name: auth
          secret: {secretName: receiver-auth}
---
apiVersion: v1
kind: Service
metadata:
  name: backup-store
spec:
  selector: {app: backup-store}
  ports: [{port: 8000, targetPort: 8000}]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: backup-store
spec:
  ingressClassName: traefik
  tls:
    - hosts: ["$HOST"]
      secretName: receiver-tls
  rules:
    - host: "$HOST"
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: backup-store
                port: {number: 8000}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: receiver
spec:
  podSelector:
    matchLabels: {app: backup-store}
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: kube-system}
          podSelector:
            matchLabels: {app.kubernetes.io/name: traefik}
      ports: [{protocol: TCP, port: 8000}]
EOF
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" apply -f "$LAB/receiver.yaml"
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" rollout status deployment/backup-store --timeout=5m
cat > "$LAB/init.yaml" <<EOF
apiVersion: batch/v1
kind: Job
metadata:
  name: repository-init
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 300
  template:
    spec:
      automountServiceAccountToken: false
      restartPolicy: Never
      securityContext: {runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532}
      initContainers:
        - name: wait-for-https
          image: docker.io/curlimages/curl:8.12.1
          command: [/bin/sh, -ec]
          args:
            - |
              status=\$(curl --silent --show-error --retry 20 --retry-connrefused \\
                --retry-delay 1 --retry-max-time 45 --max-time 3 \\
                --cacert /access/ca.crt \\
                --user "\$(cat /access/username):\$(cat /access/restPassword)" \\
                --output /dev/null --write-out '%{http_code}' "https://$HOST/keycloak/config")
              test "\$status" = 404
          volumeMounts:
            - {name: access, mountPath: /access, readOnly: true}
      containers:
        - name: restic
          image: $WORKER
          command: [/bin/sh, -ec]
          args:
            - |
              export RESTIC_PASSWORD="\$(cat /access/password)"
              export RESTIC_REST_USERNAME="\$(cat /access/username)"
              export RESTIC_REST_PASSWORD="\$(cat /access/restPassword)"
              restic --cacert /access/ca.crt -r rest:https://$HOST/keycloak/ init
          volumeMounts:
            - {name: access, mountPath: /access, readOnly: true}
      volumes:
        - name: access
          secret: {secretName: keycloak-backup}
EOF
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" apply -f "$LAB/init.yaml"
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" wait --for=condition=complete job/repository-init --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" logs job/repository-init
cat > "$LAB/probe.yaml" <<EOF
apiVersion: batch/v1
kind: Job
metadata:
  name: repository-permissions
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 300
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      containers:
        - name: probe
          image: docker.io/curlimages/curl:8.12.1
          command: [/bin/sh, -ec]
          args:
            - |
              probe() {
                method=\$1 path=\$2 expected=\$3
                set --
                if [ "\$method" = HEAD ]; then set -- --head; fi
                if [ "\$method" = POST ]; then set -- --data-binary permission-probe; fi
                actual=\$(curl --silent --show-error --cacert /access/ca.crt \\
                  --user "\$(cat /access/username):\$(cat /access/restPassword)" \\
                  "\$@" --request "\$method" --output /tmp/body --write-out '%{http_code}' \\
                  "https://$HOST/\$path")
                test "\$actual" = "\$expected" || { echo "\$method \$path: expected \$expected, got \$actual"; exit 1; }
              }
              probe GET keycloak/config 200
              probe HEAD keycloak/config 200
              probe POST other/config 403
              probe DELETE keycloak/config 403
              # SHA-256 of the POST body "permission-probe".
              object=83ede0da0e897b63bca6c60bf2210b412c581acca2682d3e4628f30a7edfb55e
              probe POST keycloak/data/\$object 200
              probe POST keycloak/data/\$object 403
              probe DELETE keycloak/data/\$object 403
              probe POST keycloak/locks/\$object 200
              probe GET keycloak/locks/\$object 200
              probe DELETE keycloak/locks/\$object 200
              probe GET keycloak/config 200
          volumeMounts:
            - {name: access, mountPath: /access, readOnly: true}
      volumes:
        - name: access
          secret: {secretName: keycloak-backup}
EOF
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" apply -f "$LAB/probe.yaml"
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" wait --for=condition=complete job/repository-permissions --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$BACKUP_NS" logs job/repository-permissions
printf 'BACKUP_NS=%q\nTARGET_DEPLOYMENT=%q\nREPOSITORY=%q\n' \
  "$BACKUP_NS" "$TARGET_DEPLOYMENT" "$REPOSITORY" > "$LAB/connection.env"
yq -i '
  .services[strenv(KC_INSTANCE)].backup = ({
    "repository": strenv(REPOSITORY),
    "readerSecret": "keycloak-backup",
    "writerSecret": "keycloak-backup",
    "schedule": "0 2 * * *",
    "timeZone": "Etc/UTC",
    "suspend": true
  } * (.services[strenv(KC_INSTANCE)].backup // {}))
' "$VALUES"
