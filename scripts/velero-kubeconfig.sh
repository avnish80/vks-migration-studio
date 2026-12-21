#!/usr/bin/env bash
# Creates the Velero login for a source or target cluster: a service account that lets the engine
# move an application group's volumes with Velero (see deploy/kubernetes/velero-rbac.yaml for exactly
# what it can do). Writes a kubeconfig whose context is "<context>-velero", which the engine finds by
# that name.
#
# Usage:  scripts/velero-kubeconfig.sh <context> <source|target> [output-file] [velero-namespace]
#         scripts/velero-kubeconfig.sh <context> <source|target> --refresh [velero-namespace]
#
# --refresh brings an existing login's permissions up to date after an upgrade of the Studio. It
# applies the rules again and writes no file: the token does not change, so the kubeconfig the
# engine already has stays valid.
set -euo pipefail
usage="Usage: $0 <context> <source|target> [output-file] [velero-namespace]   or   $0 <context> <source|target> --refresh [velero-namespace]"
refresh=no
args=()
for a in "$@"; do if [ "$a" = "--refresh" ]; then refresh=yes; else args+=("$a"); fi; done
set -- "${args[@]:-}"
ctx="${1:?$usage}"
side="${2:?$usage}"
case "$side" in source|target) ;; *) echo "$usage" >&2; exit 1;; esac
name="$ctx-velero"
if [ "$refresh" = yes ]; then out=""; vns="${3:-velero}"; else out="${3:-$name.kubeconfig}"; vns="${4:-velero}"; fi
sa_ns=vks-migration-studio-velero
sa=vks-migration-studio-velero
here="$(cd "$(dirname "$0")" && pwd)"
if [ "$refresh" = no ] && [ -e "$out" ]; then
  echo "$out already exists. To bring the permissions of this login up to date, run: $0 $ctx $side --refresh" >&2; exit 1
fi
k() { kubectl --context "$ctx" "$@"; }
k get namespace "$vns" >/dev/null 2>&1 || { echo "Namespace $vns does not exist on $ctx. Enable Velero (data protection) there first, or pass its namespace." >&2; exit 1; }
rbac="$here/../deploy/kubernetes/velero-rbac.yaml"
[ -f "$rbac" ] || rbac="$here/velero-rbac.yaml"
[ -f "$rbac" ] || { echo "velero-rbac.yaml not found next to this script or in deploy/kubernetes." >&2; exit 1; }
other=target; [ "$side" = target ] && other=source
manifest=$(sed -e "/# $other-only[[:space:]]*\$/d" -e "s/__VELERO_NAMESPACE__/$vns/g" "$rbac")
if printf '%s\n' "$manifest" | grep -v '^#' | grep -q "# $other-only"; then echo "Could not prepare the $side rules from $rbac; nothing was applied." >&2; exit 1; fi
if [ "$refresh" = yes ]; then
  k get serviceaccount -n "$sa_ns" "$sa" >/dev/null 2>&1 || { echo "There is no Velero login on $ctx yet. Create it without --refresh." >&2; exit 1; }
  printf '%s\n' "$manifest" | k apply -f -
  echo "The permissions of the Velero login on $ctx are up to date. Its token is unchanged: nothing to add to the engine's kubeconfig."
  exit 0
fi
printf '%s\n' "$manifest" | k apply -f -
echo "Waiting for the token…"
token=""
for _ in $(seq 1 30); do
  token=$(k -n "$sa_ns" get secret "$sa-token" -o jsonpath='{.data.token}' 2>/dev/null || true)
  [ -n "$token" ] && break
  sleep 1
done
[ -n "$token" ] || { echo "The service account token was not issued. Check the cluster's token controller." >&2; exit 1; }

server=$(kubectl config view --minify --context "$ctx" -o jsonpath='{.clusters[0].cluster.server}')
[ -n "$server" ] || { echo "Could not read the API server address for context $ctx." >&2; exit 1; }
ca=$(k -n "$sa_ns" get secret "$sa-token" -o jsonpath='{.data.ca\.crt}')

umask 077
cat > "$out" <<KUBECONFIG
apiVersion: v1
kind: Config
clusters:
  - name: $name
    cluster:
      server: $server
      certificate-authority-data: $ca
users:
  - name: $name
    user:
      token: $(printf '%s' "$token" | base64 --decode)
contexts:
  - name: $name
    context: { cluster: $name, user: $name }
current-context: $name
KUBECONFIG

echo "Wrote $out with context $name ($side Velero login). Keep it private."
echo "Add it to the engine's kubeconfig. The engine finds it by the context name."
