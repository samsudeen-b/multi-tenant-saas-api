#!/bin/bash
set -euo pipefail
umask 022

root=/opt/multi-tenant-saas-api-staging
config=/etc/multi-tenant-saas-api
service=multi-tenant-saas-api-staging.service
database_check=multi-tenant-saas-api-staging-check.service
hostname=$(cat "$config/staging-hostname")
[[ "$hostname" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$ ]]

request=${SSH_ORIGINAL_COMMAND:-}
if [[ ${1:-} == --recover && -z $request ]]; then
  recovery_only=1
elif [[ $request =~ ^([0-9a-f]{40})\ ([0-9a-f]{64})\ ([1-9][0-9]{0,7})\ ([A-Za-z0-9+/=]{100,1000})$ ]]; then
  revision=${BASH_REMATCH[1]}
  checksum=${BASH_REMATCH[2]}
  bytes=${BASH_REMATCH[3]}
  signature=${BASH_REMATCH[4]}
  (( bytes <= 20 * 1024 * 1024 )) || exit 2
  recovery_only=0
else
  exit 2
fi

exec 9>"$root/deploy.lock"
if ! flock -n 9; then
  if (( recovery_only )); then exit 0; fi
  echo 'A staging release already holds the deployment lock.' >&2
  exit 1
fi
work=$(mktemp -d "$root/.incoming.XXXXXXXX")
pending="$root/pending-release"
armed=0

is_release() {
  local suffix=${1#"$root/releases/"}
  [[ $1 != "$suffix" && $suffix =~ ^[0-9a-f]{40}\.[A-Za-z0-9]{8}$ ]]
}

switch_release() {
  ln -s -- "$1" "$work/next" && mv -Tf -- "$work/next" "$root/current"
}

probe_local() {
  local attempt status
  for attempt in 1 2 3 4 5; do
    status=$(curl --silent --show-error --max-time 4 --noproxy '*' \
      --resolve "$hostname:443:127.0.0.1" --output "$work/response.json" --write-out '%{http_code}' \
      --header 'Content-Type: application/json' \
      --data '{"email":"staging-readiness@example.test","password":"unused staging readiness password"}' \
      "https://$hostname/v1/auth/login") || status=000
    if [[ "$status" == 401 ]] && python3 -c \
      'import json,sys; sys.exit(json.load(open(sys.argv[1])).get("error") != "Invalid email or password")' \
      "$work/response.json" 2>/dev/null; then
      return 0
    fi
    if (( attempt < 5 )); then sleep 2; fi
  done
  return 1
}

recover_pending() {
  local current candidate previous
  local -a record
  [[ -f $pending ]] || return 0
  mapfile -t record < "$pending" || return 1
  [[ ${#record[@]} == 2 ]] || return 1
  candidate=${record[0]}
  previous=${record[1]}
  is_release "$candidate" || return 1
  current=$(readlink "$root/current" || true)
  if [[ $current != "$candidate" && $current != "$previous" ]]; then
    echo 'Active release differs from the pending record. Inspect staging before proceeding.' >&2
    return 1
  fi

  if [[ -n $previous ]]; then
    is_release "$previous" && [[ -f $previous/src/server.ts ]] || return 1
    if [[ $current != "$previous" ]]; then switch_release "$previous" || return 1; fi
    sudo -n /usr/bin/systemctl reset-failed "$service" && \
      sudo -n /usr/bin/systemctl restart "$service" && probe_local || return 1
    echo 'Previous staging release restored and verified over HTTPS.' >&2
  else
    sudo -n /usr/bin/systemctl stop "$service" && rm -f -- "$root/current" || return 1
    echo 'Unconfirmed first staging release stopped.' >&2
  fi
  rm -- "$pending"
}

finish() {
  local result=$?
  trap - EXIT
  trap '' HUP INT TERM
  if (( armed )) && [[ -f $pending ]]; then
    if ! recover_pending; then
      echo 'Staging rollback could not be verified. The recovery record was retained.' >&2
      result=1
    fi
  fi
  rm -f -- "$work/archive.tgz" "$work/signature" "$work/response.json" "$work/next" "$work/pending-release"
  rmdir -- "$work"
  exit "$result"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

if ! recover_pending; then
  echo 'Staging recovery failed. Resolve the pending release before deploying.' >&2
  exit 1
fi
if (( recovery_only )); then exit 0; fi

printf '%s' "$signature" | base64 --decode > "$work/signature"
printf '%s %s %s %s\n' "$hostname" "$revision" "$bytes" "$checksum" | \
  ssh-keygen -Y verify -f "$config/allowed-signers" -I staging-actions -n multi-tenant-saas-staging \
    -s "$work/signature" > /dev/null
timeout 60 head -c "$bytes" > "$work/archive.tgz"
[[ $(wc -c < "$work/archive.tgz") -eq $bytes ]]
printf '%s  %s\n' "$checksum" "$work/archive.tgz" | sha256sum --check --status

release=$(mktemp -d "$root/releases/$revision.XXXXXXXX")
/usr/local/libexec/staging-archive.py "$work/archive.tgz" "$release"
chmod 0755 "$release"
sudo -n /usr/bin/systemctl start "$database_check"

previous=$(readlink "$root/current" || true)
if [[ -n $previous ]]; then is_release "$previous" && [[ -f $previous/src/server.ts ]] || exit 1; fi
printf '%s\n%s\n' "$release" "$previous" > "$work/pending-release"
armed=1
mv -T -- "$work/pending-release" "$pending"
sync -f "$root"
switch_release "$release"
sudo -n /usr/bin/systemctl restart "$service"
if ! probe_local; then
  echo 'Staging readiness check did not pass.' >&2
  exit 1
fi

# Keep the lock until the same runner confirms public HTTPS on this candidate.
printf 'READY %s\n' "${release##*/}"
if ! read -r -t 60 -n 32 decision || [[ $decision != commit ]]; then
  echo 'Public staging verification was not confirmed.' >&2
  exit 1
fi
rm -- "$pending"
armed=0
sync -f "$root"
echo "Activated staging release $release" >&2
echo "Previous release: ${previous:-none}" >&2
