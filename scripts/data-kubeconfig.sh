#!/usr/bin/env bash
# Creates the data login for one namespace of a source or target cluster: a service account that
# lets the engine copy that namespace's volumes with pv-migrate (see deploy/kubernetes/data-rbac.yaml
# for exactly what it can do). Writes a kubeconfig whose context is "<context>-data-<namespace>",
# which the engine finds by that name.
#
# Usage:  scripts/data-kubeconfig.sh <context> <namespace> <source|target> [output-file] [--allow-pod-security]
# --allow-pod-security also lets the login change this namespace's labels, which a copy needs to relax
# Pod Security while it runs (see deploy/kubernetes/data-rbac-pod-security.yaml). Running the script again
# for an existing login only updates its permissions; the kubeconfig written before stays valid.
# The namespace must already exist (the copy keeps the source namespace name on the target).
set -euo pipefail

usage="Usage: $0 <context> <namespace> <source|target> [output-file] [--allow-pod-security]"
allow_psa=no; args=()
for a in "$@"; do if [ "$a" = --allow-pod-security ]; then allow_psa=yes; else args+=("$a"); fi; done
set -- "${args[@]}"
ctx="${1:?$usage}"
namespace="${2:?$usage}"
side="${3:?$usage}"
case "$side" in source|target) ;; *) echo "$usage" >&2; exit 1;; esac
sa_ns=vks-migration-studio-data
k() { kubectl --context "$ctx" "$@"; }

case "$ctx" in *[!A-Za-z0-9._@:/-]*|-*) echo "Context name '$ctx' has unusual characters; rename it with kubectl config rename-context first." >&2; exit 1;; esac
[[ "$namespace" =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] || { echo "'$namespace' is not a valid namespace name." >&2; exit 1; }
name="vks-migration-studio-data-$namespace"
pilot="$ctx-data-$namespace"
out="${4:-$pilot.kubeconfig}"
[ -e "$out" ] && { echo "$out already exists; choose another file name." >&2; exit 1; }
k get namespace "$namespace" >/dev/null 2>&1 || { echo "Namespace $namespace does not exist on $ctx. Create it with the labels, quotas and policies it needs first." >&2; exit 1; }

here="$(cd "$(dirname "$0")" && pwd)"
rbac="$here/../deploy/kubernetes/data-rbac.yaml"
[ -f "$rbac" ] || rbac="$here/data-rbac.yaml"
[ -f "$rbac" ] || { echo "data-rbac.yaml not found next to this script or in deploy/kubernetes/." >&2; exit 1; }
# Lines marked for the other side are left out: a source login cannot create claims, Deployments or Services.
other=target; [ "$side" = target ] && other=source
manifest=$(sed -e "/# $other-only[[:space:]]*\$/d" -e "s/__NAMESPACE__/$namespace/g" -e "s/__NAME__/$name/g" "$rbac")
if printf '%s\n' "$manifest" | grep -v '^#' | grep -q "# $other-only"; then echo "Could not prepare the $side rules from $rbac; nothing was applied." >&2; exit 1; fi
printf '%s\n' "$manifest" | k apply -f -
if [ "$allow_psa" = yes ]; then
  psa="$(dirname "$rbac")/data-rbac-pod-security.yaml"
  [ -f "$psa" ] || { echo "data-rbac-pod-security.yaml not found next to data-rbac.yaml." >&2; exit 1; }
  sed -e "s/__NAMESPACE__/$namespace/g" -e "s/__NAME__/$name/g" "$psa" | k apply -f -
fi

echo "Waiting for the token…"
token=""
for _ in $(seq 1 30); do
  token=$(k -n "$sa_ns" get secret "$name-token" -o jsonpath='{.data.token}' 2>/dev/null || true)
  [ -n "$token" ] && break
  sleep 1
done
[ -n "$token" ] || { echo "The service account token was not issued. Check the cluster's token controller." >&2; exit 1; }

server=$(kubectl config view --minify --context "$ctx" -o jsonpath='{.clusters[0].cluster.server}')
[ -n "$server" ] || { echo "Could not read the API server address for context $ctx." >&2; exit 1; }
ca=$(k -n "$sa_ns" get secret "$name-token" -o jsonpath='{.data.ca\.crt}')

umask 077
cat > "$out" <<KUBECONFIG
apiVersion: v1
kind: Config
clusters:
  - name: $pilot
    cluster:
      server: $server
      certificate-authority-data: $ca
users:
  - name: $pilot
    user:
      token: $(printf '%s' "$token" | base64 --decode)
contexts:
  - name: $pilot
    context: { cluster: $pilot, user: $pilot, namespace: $namespace }
current-context: $pilot
KUBECONFIG

echo "Wrote $out with context $pilot ($side data login for namespace $namespace). Keep it private."
echo "Add it to the engine's kubeconfig. The engine finds it by the context name; remove the login when the copies are done."
