#!/bin/bash
set -euo pipefail

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export root="$scratch/host" test_log="$scratch/events" helper="$scratch/release"
export known_good="$root/releases/0000000000000000000000000000000000000000.Initial0"
export GITHUB_SHA=1111111111111111111111111111111111111111
export STAGING_API_HOST=staging-api.example.test
export RUNNER_TEMP="$scratch" STAGING_SSH_KNOWN_HOSTS=synthetic
export real_mv
real_mv=$(command -v mv)
mkdir -p "$scratch/bin" "$scratch/config" "$known_good/src" "$scratch/package/src" "$scratch/package/node_modules/pg"
touch "$known_good/src/server.ts" "$scratch/package/src/server.ts" "$scratch/package/package.json" \
  "$scratch/package/package-lock.json" "$scratch/package/node_modules/pg/package.json"
printf '%s\n' "$STAGING_API_HOST" > "$scratch/config/staging-hostname"
ssh-keygen -q -t ed25519 -N '' -f "$scratch/signing-key"
printf 'staging-actions %s\n' "$(cat "$scratch/signing-key.pub")" > "$scratch/config/allowed-signers"
sed -e "s|^root=.*|root=\"$root\"|" -e "s|^config=.*|config=\"$scratch/config\"|" \
  -e "s|^/usr/local/libexec/staging-archive.py |python3 \"$PWD/deploy/staging-archive.py\" |" \
  deploy/staging-release.sh > "$helper"

cat > "$scratch/bin/sudo" <<'MOCK'
#!/bin/bash
set -eu
active=$(readlink "$root/current" || true)
echo "$3 ${active:-none}" >> "$test_log"
if [[ $CASE == schema && $3 == start ]]; then exit 1; fi
if [[ $CASE == restart && $3 == restart && $active != "$known_good" ]]; then exit 1; fi
MOCK
cat > "$scratch/bin/curl" <<'MOCK'
#!/bin/bash
set -eu
while [[ $# -gt 1 ]]; do
  if [[ $1 == --output ]]; then output=$2; shift; fi
  shift
done
active=$(readlink "$root/current" || true)
if [[ $1 == */auth/login ]]; then
  echo "probe ${active:-none}" >> "$test_log"
  if [[ $CASE == unhealthy || ( $CASE == readiness && $active != "$known_good" ) ]]; then
    printf 503
  else
    printf '{"error":"Invalid email or password"}' > "$output"
    printf 401
  fi
else
  echo "public ${active:-none}" >> "$test_log"
  if [[ $CASE == locked ]]; then
    if flock -n "$root/deploy.lock" true; then exit 1; fi
  fi
  printf '{"error":"Stripe-Signature is required"}' > "$output"
  case "$CASE" in
    public|first) printf '503 %s' "${active##*/}" ;;
    stale) printf '400 %s' "${known_good##*/}" ;;
    same_commit) printf '400 %s.Stale000' "$GITHUB_SHA" ;;
    *) printf '400 %s' "${active##*/}" ;;
  esac
fi
MOCK
cat > "$scratch/bin/ssh" <<'MOCK'
#!/bin/bash
SSH_ORIGINAL_COMMAND=${!#} exec bash "$helper"
MOCK
cat > "$scratch/bin/mv" <<'MOCK'
#!/bin/bash
set -eu
"$real_mv" "$@"
if [[ ( $CASE == signal || $CASE == crash ) && ${!#} == "$root/current" && ! -f $root/signal-test ]]; then
  touch "$root/signal-test"
  if [[ $CASE == crash ]]; then kill -KILL "$PPID"; else kill -TERM "$PPID"; fi
fi
MOCK
cat > "$scratch/bin/sleep" <<'MOCK'
#!/bin/bash
exit 0
MOCK
chmod +x "$scratch/bin/"*
export PATH="$scratch/bin:$PATH"
tar -czf "$scratch/package.tgz" -C "$scratch/package" package.json package-lock.json src node_modules

reset() {
  export CASE=$1
  rm -f -- "$root/current" "$root/pending-release" "$root/signal-test"
  if [[ $CASE != first ]]; then ln -s "$known_good" "$root/current"; fi
  : > "$test_log"
}

send() {
  STAGING_SSH_PRIVATE_KEY=$(cat "$scratch/signing-key") bash deploy/staging-send.sh "$1"
}

expect_failure() {
  if "$@"; then echo 'Expected a staging deployment failure.' >&2; exit 1; fi
}

assert_restored() {
  [[ $(readlink "$root/current") == "$known_good" && ! -e $root/pending-release ]]
  grep -Fx "reset-failed $known_good" "$test_log" > /dev/null
  grep -Fx "restart $known_good" "$test_log" > /dev/null
  grep -Fx "probe $known_good" "$test_log" > /dev/null
}

reset schema
expect_failure send "$scratch/package.tgz"
[[ $(readlink "$root/current") == "$known_good" && ! -e $root/pending-release ]]
[[ $(cat "$test_log") == "start $known_good" ]]

reset wrong_signer
ssh-keygen -q -t ed25519 -N '' -f "$scratch/wrong-key"
expect_failure env STAGING_SSH_PRIVATE_KEY="$(cat "$scratch/wrong-key")" bash deploy/staging-send.sh "$scratch/package.tgz"
[[ ! -s $test_log && $(readlink "$root/current") == "$known_good" ]]

reset bad_archive
ln -s /etc/passwd "$scratch/package/src/forbidden-link"
tar -czf "$scratch/unsafe.tgz" -C "$scratch/package" package.json package-lock.json src node_modules
expect_failure send "$scratch/unsafe.tgz"
[[ ! -s $test_log && $(readlink "$root/current") == "$known_good" ]]

archive="$scratch/package.tgz"
bytes=$(wc -c < "$archive")
digest=$(sha256sum "$archive")
printf '%s %s %s %s\n' "$STAGING_API_HOST" "$GITHUB_SHA" "$bytes" "${digest%% *}" > "$scratch/manifest"
ssh-keygen -q -Y sign -f "$scratch/signing-key" -n multi-tenant-saas-staging "$scratch/manifest"
export SSH_ORIGINAL_COMMAND="$GITHUB_SHA ${digest%% *} $bytes $(base64 -w 0 "$scratch/manifest.sig")"

reset changed_bytes
printf '!' > "$scratch/changed.tgz"
tail -c "+2" "$archive" >> "$scratch/changed.tgz"
expect_failure bash "$helper" < "$scratch/changed.tgz"
[[ ! -s $test_log && $(readlink "$root/current") == "$known_good" ]]

reset disconnected
expect_failure bash "$helper" < "$archive"
assert_restored
unset SSH_ORIGINAL_COMMAND

for mode in restart readiness public stale same_commit signal; do
  reset "$mode"
  expect_failure send "$scratch/package.tgz"
  assert_restored
done

reset crash
expect_failure send "$scratch/package.tgz"
[[ -f $root/pending-release && $(readlink "$root/current") != "$known_good" ]]
CASE=unhealthy expect_failure bash "$helper" --recover
[[ -f $root/pending-release && $(readlink "$root/current") == "$known_good" ]]
bash "$helper" --recover
assert_restored

reset first
expect_failure send "$scratch/package.tgz"
[[ ! -L $root/current && ! -e $root/pending-release ]]
grep -F 'stop ' "$test_log" > /dev/null

reset locked
send "$scratch/package.tgz"
active=$(readlink "$root/current")
[[ $active == "$root/releases/$GITHUB_SHA."* && ! -e $root/pending-release ]]
grep -Fx "public $active" "$test_log" > /dev/null
echo 'Staging release failure and success checks passed.'
