#!/bin/bash
set +x
set -euo pipefail
umask 077

[[ $STAGING_API_HOST =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$ ]]
[[ $GITHUB_SHA =~ ^[0-9a-f]{40}$ ]]
: "${STAGING_SSH_PRIVATE_KEY:?Set the staging environment SSH private key}"
: "${STAGING_SSH_KNOWN_HOSTS:?Set the independently verified SSH host key}"
archive=${1:?Supply the release archive}
work=$(mktemp -d "$RUNNER_TEMP/staging-ssh.XXXXXXXX")
ssh_pid=

cleanup() {
  trap - EXIT
  trap '' HUP INT TERM
  exec 8>&- 9<&-
  if [[ -n $ssh_pid ]]; then
    kill "$ssh_pid" 2>/dev/null || true
    wait "$ssh_pid" 2>/dev/null || true
  fi
  rm -f -- "$work/key" "$work/known_hosts" "$work/manifest" "$work/manifest.sig" \
    "$work/send" "$work/reply" "$work/response.json"
  rmdir -- "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

printf '%s\n' "$STAGING_SSH_PRIVATE_KEY" > "$work/key"
unset STAGING_SSH_PRIVATE_KEY
printf '%s\n' "$STAGING_SSH_KNOWN_HOSTS" > "$work/known_hosts"
checksum=$(sha256sum "$archive")
bytes=$(wc -c < "$archive")
(( bytes > 0 && bytes <= 20 * 1024 * 1024 ))
printf '%s %s %s %s\n' "$STAGING_API_HOST" "$GITHUB_SHA" "$bytes" "${checksum%% *}" > "$work/manifest"
ssh-keygen -q -Y sign -f "$work/key" -n multi-tenant-saas-staging "$work/manifest"
signature=$(base64 -w 0 "$work/manifest.sig")

mkfifo "$work/send" "$work/reply"
ssh -T -i "$work/key" -o IdentitiesOnly=yes -o BatchMode=yes \
  -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$work/known_hosts" \
  -o GlobalKnownHostsFile=/dev/null -o ConnectTimeout=15 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 \
  "staging-deploy@$STAGING_API_HOST" "$GITHUB_SHA ${checksum%% *} $bytes $signature" \
  < "$work/send" > "$work/reply" &
ssh_pid=$!
exec 8> "$work/send" 9< "$work/reply"
cat -- "$archive" >&8
if ! read -r -t 150 ready <&9 || [[ ! $ready =~ ^READY\ ($GITHUB_SHA\.[A-Za-z0-9]{8})$ ]]; then
  echo 'Staging did not report readiness for the uploaded revision.' >&2
  exit 1
fi
release_id=${BASH_REMATCH[1]}

if result=$(curl --silent --show-error --max-time 15 --output "$work/response.json" \
    --write-out '%{http_code} %header{x-staging-release}' \
    --header 'Cache-Control: no-cache' --header 'Content-Type: application/json' --data '{}' \
    "https://$STAGING_API_HOST/v1/billing/stripe/webhook") && [[ $result == "400 $release_id" ]] && \
    python3 -c 'import json,sys; sys.exit(json.load(open(sys.argv[1])).get("error") != "Stripe-Signature is required")' \
      "$work/response.json" 2>/dev/null; then
  printf 'commit\n' >&8
else
  echo 'Public HTTPS verification failed. Waiting for staging rollback.' >&2
  printf 'rollback\n' >&8
  exec 8>&-
  wait "$ssh_pid" || true
  ssh_pid=
  exit 1
fi
exec 8>&-
wait "$ssh_pid"
ssh_pid=
