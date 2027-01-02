#!/usr/bin/env bash
# Creates the data logins a group needs, on both clusters, and adds them to the engine's kubeconfig.
# One command instead of one per namespace and side: it runs scripts/data-kubeconfig.sh for each, merges
# the result into the engine's kubeconfig (keeping that file's owner and a copy of what was there), and
# then asks each login whether it may do what a copy needs.
#
# Usage:  scripts/group-logins.sh <source-context> <target-context> <namespace>[,<namespace>...]
#             [--allow-pod-security] [--create-target-namespaces] [--engine-kubeconfig FILE]
#         scripts/group-logins.sh <source-context> <target-context> <namespace>[,<namespace>...] --remove
#             [--engine-kubeconfig FILE]
#
#   --allow-pod-security        the logins may change these namespaces' Pod Security label, which a copy
#                               that runs as root relaxes while it runs and then puts back
#   --create-target-namespaces  create a namespace that is missing on the target, with the source
#                               namespace's Pod Security labels. Without it the script stops and says so:
#                               a namespace's quotas and policies are yours to decide
#   --engine-kubeconfig FILE    the kubeconfig the engine reads (default: /opt/vks-studio/kube/config)
#   --remove                    take the logins away again, when the group is done: their service accounts,
#                               tokens and rights on both clusters, and their entries in the engine's
#                               kubeconfig. The tokens never expire, so this is what ends them. Nothing of
#                               the application, its namespaces or its volumes is touched
#
# Run it with your own admin contexts. Running it again is safe: it only updates the logins' rights.
set -euo pipefail

usage="Usage: $0 <source-context> <target-context> <namespace>[,<namespace>...] [--allow-pod-security] [--create-target-namespaces] [--remove] [--engine-kubeconfig FILE]"
allow=(); create=no; remove=no; cfg=/opt/vks-studio/kube/config; args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --allow-pod-security) allow=(--allow-pod-security);;
    --create-target-namespaces) create=yes;;
    --remove) remove=yes;;
    --engine-kubeconfig) shift; cfg="${1:?$usage}";;
    --engine-kubeconfig=*) cfg="${1#*=}";;
    -*) echo "$usage" >&2; exit 1;;
    *) args+=("$1");;
  esac
  shift
done
[ "${#args[@]}" -eq 3 ] || { echo "$usage" >&2; exit 1; }
src="${args[0]}"; tgt="${args[1]}"; IFS=, read -r -a namespaces <<< "${args[2]}"
[ "${#namespaces[@]}" -gt 0 ] || { echo "$usage" >&2; exit 1; }
for ns in "${namespaces[@]}"; do [[ "$ns" =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] || { echo "'$ns' is not a valid namespace name." >&2; exit 1; }; done
[ -f "$cfg" ] || { echo "The engine's kubeconfig $cfg does not exist. Name it with --engine-kubeconfig FILE." >&2; exit 1; }
[ -w "$cfg" ] && [ -w "$(dirname "$cfg")" ] || { echo "$cfg cannot be written by this user. Run the script as a user who can, for example with sudo -E." >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"
[ -x "$here/data-kubeconfig.sh" ] || { echo "data-kubeconfig.sh not found next to this script." >&2; exit 1; }
for ctx in "$src" "$tgt"; do case "$ctx" in *[!A-Za-z0-9._@:/-]*|-*) echo "Context name '$ctx' has unusual characters; rename it with kubectl config rename-context first." >&2; exit 1;; esac; done

if [ "$remove" = yes ]; then
  { [ "${#allow[@]}" -eq 0 ] && [ "$create" = no ]; } || { echo "--remove takes no other option than --engine-kubeconfig." >&2; exit 1; }
  sa_ns=vks-migration-studio-data; bad=0
  for ns in "${namespaces[@]}"; do
    name="vks-migration-studio-data-$ns"
    for ctx in "$src" "$tgt"; do
      # What scripts/data-kubeconfig.sh created for this namespace, and nothing else. The rights in the
      # namespace go first; if the namespace itself is gone, they went with it.
      if kubectl --context "$ctx" get namespace "$ns" >/dev/null 2>&1; then
        kubectl --context "$ctx" -n "$ns" delete rolebinding,role "$name" --ignore-not-found >/dev/null || bad=1
      fi
      kubectl --context "$ctx" delete clusterrolebinding "$name" "$name-pod-security" --ignore-not-found >/dev/null || bad=1
      kubectl --context "$ctx" delete clusterrole "$name-pod-security" --ignore-not-found >/dev/null || bad=1
      if kubectl --context "$ctx" get namespace "$sa_ns" >/dev/null 2>&1; then
        kubectl --context "$ctx" -n "$sa_ns" delete "secret/$name-token" "serviceaccount/$name" --ignore-not-found >/dev/null || bad=1
      fi
      echo "Login $ctx-data-$ns: its service account, token and rights are removed on $ctx."
    done
  done
  # Their entries leave the engine's kubeconfig the same way the logins came in: a copy is changed, then swapped in.
  owner=$(stat -c '%u:%g' "$cfg")
  cp -p "$cfg" "$cfg.before-logins"
  changed="$cfg.new.$$"
  ( umask 077; cp "$cfg" "$changed" )
  for ns in "${namespaces[@]}"; do
    for ctx in "$src" "$tgt"; do
      login="$ctx-data-$ns"
      KUBECONFIG="$changed" kubectl config delete-context "$login" >/dev/null 2>&1 || true
      KUBECONFIG="$changed" kubectl config delete-user "$login" >/dev/null 2>&1 || true
      KUBECONFIG="$changed" kubectl config delete-cluster "$login" >/dev/null 2>&1 || true
    done
  done
  [ -s "$changed" ] || { rm -f "$changed"; echo "The changed kubeconfig came out empty; $cfg was left as it was." >&2; exit 1; }
  chown "$owner" "$changed" 2>/dev/null || { rm -f "$changed"; echo "Could not keep the owner ($owner) of $cfg: run this as root. $cfg was left as it was." >&2; exit 1; }
  chmod 600 "$changed"; mv "$changed" "$cfg"
  echo "Removed from $cfg (owner $owner kept; the file as it was, tokens included, is in $cfg.before-logins: delete that file once you are sure)."
  echo "The namespace $sa_ns and the cluster role of the same name are shared by the logins of other namespaces and were left."
  [ "$bad" -eq 0 ] || { echo "Not everything could be removed on the clusters. See above, and run this again." >&2; exit 1; }
  exit 0
fi

# Everything is checked before anything is created.
missing=()
for ns in "${namespaces[@]}"; do
  kubectl --context "$src" get namespace "$ns" >/dev/null 2>&1 || { echo "Namespace $ns does not exist on the source ($src)." >&2; exit 1; }
  kubectl --context "$tgt" get namespace "$ns" >/dev/null 2>&1 || missing+=("$ns")
done
if [ "${#missing[@]}" -gt 0 ] && [ "$create" != yes ]; then
  echo "Not on the target ($tgt) yet: ${missing[*]}." >&2
  echo "Create them with the labels, quotas and policies they need, or run this again with --create-target-namespaces," >&2
  echo "which creates them with the source namespace's Pod Security labels and nothing else. Nothing was changed." >&2
  exit 1
fi
for ns in ${missing[@]+"${missing[@]}"}; do
  labels=$(kubectl --context "$src" get namespace "$ns" -o go-template='{{range $k,$v := .metadata.labels}}{{$k}}={{$v}}{{"\n"}}{{end}}' | grep '^pod-security\.kubernetes\.io/' || true)
  kubectl --context "$tgt" create namespace "$ns"
  # shellcheck disable=SC2086
  [ -z "$labels" ] || kubectl --context "$tgt" label namespace "$ns" $labels
done

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT   # the login files hold tokens: they do not stay behind
files=()
for ns in "${namespaces[@]}"; do
  for pair in "$src source" "$tgt target"; do
    set -- $pair
    out="$work/$1-data-$ns.kubeconfig"
    "$here/data-kubeconfig.sh" "$1" "$ns" "$2" "$out" ${allow[@]+"${allow[@]}"} >/dev/null
    files+=("$out")
    echo "Login $1-data-$ns ($2) is ready."
  done
done

# The new logins come first, so that they replace entries of the same name; the file keeps its owner.
owner=$(stat -c '%u:%g' "$cfg")
cp -p "$cfg" "$cfg.before-logins"
merged="$cfg.new.$$"
( umask 077; KUBECONFIG="$(IFS=:; echo "${files[*]}"):$cfg" kubectl config view --flatten > "$merged" )
[ -s "$merged" ] || { rm -f "$merged"; echo "The merged kubeconfig came out empty; $cfg was left as it was." >&2; exit 1; }
chown "$owner" "$merged" 2>/dev/null || { rm -f "$merged"; echo "Could not keep the owner ($owner) of $cfg: run this as root. $cfg was left as it was." >&2; exit 1; }
chmod 600 "$merged"; mv "$merged" "$cfg"
echo "Added to $cfg (owner $owner kept; the file as it was is in $cfg.before-logins)."

# What the engine will ask of them, asked now.
bad=0
for ns in "${namespaces[@]}"; do
  for pair in "$src jobs.batch" "$tgt deployments.apps"; do
    set -- $pair; ctx="$1"
    login="$ctx-data-$ns"
    # The copy tool starts a Job on the source and a Deployment on the target.
    if ! KUBECONFIG="$cfg" kubectl --context "$login" auth can-i create "$2" -n "$ns" >/dev/null 2>&1; then echo "$login may not run the copy in $ns." >&2; bad=1; fi
    if [ "${#allow[@]}" -gt 0 ] && ! KUBECONFIG="$cfg" kubectl --context "$login" auth can-i patch "namespace/$ns" >/dev/null 2>&1; then echo "$login may not relax Pod Security on $ns." >&2; bad=1; fi
  done
done
[ "$bad" -eq 0 ] || { echo "The logins were added, but not all of them may do what a copy needs. See above." >&2; exit 1; }
echo "All ${#files[@]} logins answer and may do what a copy needs. Reload the group's page."
