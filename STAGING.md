# Test-only HTTPS staging plan

Use a dedicated Ubuntu 24.04 LTS x86-64 host with Caddy, systemd, Node.js 24, PostgreSQL 17 and Redis 7.4. The API stays on `127.0.0.1:3000`. Caddy exposes the Stripe webhook over HTTPS and limits API access for testers by IP. Use synthetic accounts, projects and Stripe payment details throughout.

## 1. Provision the host and data stores

- Install `ca-certificates curl openssh-server sudo util-linux python3` from Ubuntu. Use the PostgreSQL APT repository for `postgresql-17` and `postgresql-client-17`, the Redis package repository for the 7.4 series, and the Caddy APT repository for `caddy`. Install a Node.js 24 Linux x64 release from the official download with its verified checksum and point `/usr/bin/node` at that binary, or set the absolute path in the service wrapper. Verify each installed version before proceeding. [PostgreSQL packages](https://www.postgresql.org/download/linux/ubuntu/) · [Redis packages](https://redis.io/docs/latest/operate/oss_and_stack/install/archive/install-redis/install-redis-on-linux/) · [Caddy packages](https://caddyserver.com/docs/install) · [Node.js downloads](https://nodejs.org/en/download)
- Point a staging DNS hostname at the host. Allow inbound ports 80 and 443 for Caddy and outbound HTTPS to Stripe. Bind PostgreSQL and Redis to loopback. With the standard GitHub-hosted runner in this workflow, port 22 must be reachable from the runner and the deployment account must accept only its dedicated forced-command key. For a firewall that requires a fixed allowlist, change only the `deploy` runner to a protected runner with fixed or private connectivity. Keep checks for PRs on GitHub-hosted runners. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https) · [GitHub runner networking](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
- Configure the dedicated Redis instance with `maxmemory-policy noeviction` and verify it before rollout with `redis-cli CONFIG GET maxmemory-policy` using the operator connection. Point all staging API processes at this instance. [Redis requirements](README.md#redis-deployment-requirements)

Create the database and two roles from `sudo -u postgres psql`. `\password` prompts for each password without placing it in SQL history.

```sql
CREATE ROLE saas_staging_owner LOGIN;
CREATE ROLE saas_staging_runtime LOGIN;
\password saas_staging_owner
\password saas_staging_runtime
CREATE DATABASE saas_staging OWNER saas_staging_owner;
REVOKE CONNECT ON DATABASE saas_staging FROM PUBLIC;
GRANT CONNECT ON DATABASE saas_staging TO saas_staging_runtime;
```

From the approved revision, apply `db/schema.sql` once to a fresh database with `psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U saas_staging_owner -d saas_staging -f db/schema.sql`. For an existing database, take a staging backup, verify the existing migration level and apply each outstanding migration once in order. A Milestone 2C database needs `db/migrations/003_organization_billing.sql`. Run schema changes under the host's deployment lock when it exists, and record the approved commit, backup and completed migrations. The schema files own their transactions. A failure stops the run at the failing file. [Database upgrade steps](README.md#upgrade-from-milestone-1)

Apply these grants as `saas_staging_owner` after schema setup or upgrade. When future migrations change the schema contract, install the reviewed gate SQL from that revision before rollout. The deployment gate uses the actual runtime credential and checks the expected tables, columns and table privileges before activation.

```sql
GRANT USAGE ON SCHEMA public TO saas_staging_runtime;
GRANT SELECT, INSERT, UPDATE ON users, organizations, organization_billing TO saas_staging_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_tokens, memberships, organization_invitations TO saas_staging_runtime;
GRANT SELECT, INSERT ON projects, stripe_processed_events TO saas_staging_runtime;
```

## 2. Configure HTTPS and the sandbox

Replace `staging-api.example.com` and the documentation-only tester address below. This configuration assumes Caddy receives connections directly from clients. Its default reverse proxy behavior supplies the client IP to the API and discards incoming forwarded-IP values. Leave the webhook endpoint free of tester access rules so Stripe can deliver to it. [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

```caddyfile
staging-api.example.com {
    @webhook {
        method POST
        path /v1/billing/stripe/webhook
    }
    handle @webhook {
        reverse_proxy 127.0.0.1:3000
    }

    handle /billing/success {
        respond "Test checkout finished. Check your organization billing status."
    }
    handle /billing/cancel {
        respond "Test checkout canceled. Return to your organization to try again."
    }

    @testers remote_ip 127.0.0.1 ::1 192.0.2.10/32
    handle @testers {
        reverse_proxy 127.0.0.1:3000
    }
    handle {
        respond "Staging access restricted" 403
    }
}
```

Validate the Caddy configuration before reloading it, then confirm the hostname presents a trusted certificate.

1. In a dedicated Stripe sandbox, create a Pro product with a positive fixed monthly Price. Copy its `price_…` ID and obtain the same sandbox's `sk_test_…` secret key. The current API expects the `sk_test_` prefix. [Stripe API keys](https://docs.stripe.com/keys)
2. In that sandbox's Workbench, create a webhook event destination for events from **Your account**. Choose **Snapshot** events and register `https://staging-api.example.com/v1/billing/stripe/webhook`. Reveal the destination's `whsec_…` signing secret. The hosted destination has its own signing secret, separate from the one issued by `stripe listen`. Caddy must forward the original body and `Stripe-Signature` header unchanged. [Stripe webhook setup](https://docs.stripe.com/webhooks)
3. Subscribe to the events handled by the API.

   ```text
   checkout.session.completed
   customer.subscription.created
   customer.subscription.updated
   customer.subscription.deleted
   customer.subscription.paused
   customer.subscription.resumed
   invoice.paid
   invoice.payment_failed
   invoice.payment_action_required
   invoice.voided
   invoice.marked_uncollectible
   ```

4. Store `DATABASE_URL`, `REDIS_URL`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` in separate root-owned `0600` files with those names under `/etc/multi-tenant-saas-api/credentials/`. Write them through a private operator session. For the loopback PostgreSQL setup, use `postgresql://saas_staging_runtime:<encoded-password>@127.0.0.1:5432/saas_staging` with percent encoding for reserved characters and no URL query or fragment. The service and schema gate share this credential file. Keep credentials out of Git, shell history, workflow variables, build artifacts and logs. Set `STRIPE_PRO_PRICE_ID`, `STRIPE_CHECKOUT_SUCCESS_URL` and `STRIPE_CHECKOUT_CANCEL_URL` in the unit using the sandbox Price and return pages. Restart the service after credential rotation and verify a new signed delivery. [systemd credentials](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#Credentials)

## 3. Configure the service and deployment access

On a fresh host, create the two OS accounts and deployment directories.

```bash
sudo useradd --system --user-group --shell /usr/sbin/nologin staging-api
sudo useradd --create-home --user-group --shell /bin/bash staging-deploy
sudo install -d -o staging-deploy -g staging-deploy -m 0755 \
  /opt/multi-tenant-saas-api-staging /opt/multi-tenant-saas-api-staging/releases
sudo install -d -o root -g root -m 0755 /usr/local/libexec /etc/multi-tenant-saas-api /etc/ssh/authorized_keys
sudo install -d -o root -g root -m 0700 /etc/multi-tenant-saas-api/credentials
sudo install -o root -g root -m 0755 deploy/staging-release.sh /usr/local/libexec/multi-tenant-saas-api-staging-release
sudo install -o root -g root -m 0755 deploy/staging-archive.py deploy/staging-db-check.py /usr/local/libexec/
sudo install -o root -g root -m 0644 deploy/staging-db-check.sql /usr/local/libexec/
```

Write the DNS hostname alone to `/etc/multi-tenant-saas-api/staging-hostname` as a root-owned, readable file. Keep the unit definitions and launch wrapper root-owned. The deployment account needs a shell for the SSH forced command. Its SSH settings below restrict it to that command.

Use `/etc/systemd/system/multi-tenant-saas-api-staging.service` with the following settings, replacing the example Price and URLs. Reload the unit definitions after installation. The first release starts the service.

```ini
[Unit]
Description=Multi-Tenant SaaS API staging
After=network-online.target
Wants=network-online.target

[Service]
Type=exec
User=staging-api
Group=staging-api
TimeoutStopSec=15s
WorkingDirectory=/opt/multi-tenant-saas-api-staging/current
Environment=PORT=3000 TRUSTED_PROXY_IPS=127.0.0.1
Environment=STRIPE_PRO_PRICE_ID=price_REPLACE_ME
Environment=STRIPE_CHECKOUT_SUCCESS_URL=https://staging-api.example.com/billing/success
Environment=STRIPE_CHECKOUT_CANCEL_URL=https://staging-api.example.com/billing/cancel
LoadCredential=DATABASE_URL:/etc/multi-tenant-saas-api/credentials/DATABASE_URL
LoadCredential=REDIS_URL:/etc/multi-tenant-saas-api/credentials/REDIS_URL
LoadCredential=STRIPE_SECRET_KEY:/etc/multi-tenant-saas-api/credentials/STRIPE_SECRET_KEY
LoadCredential=STRIPE_WEBHOOK_SECRET:/etc/multi-tenant-saas-api/credentials/STRIPE_WEBHOOK_SECRET
ExecStart=/usr/local/libexec/start-multi-tenant-saas-api-staging
Restart=on-failure
RestartSec=2
RestartPreventExitStatus=75
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

Install this executable wrapper at `/usr/local/libexec/start-multi-tenant-saas-api-staging`. It exports the loaded values for the API's `process.env` configuration in the dedicated service process.

```bash
#!/bin/bash
set +x
set -euo pipefail
root=/opt/multi-tenant-saas-api-staging
if [[ -f $root/pending-release ]]; then
  exec 8< "$root/deploy.lock"
  if flock -sn 8; then
    echo 'Waiting for recovery of an unconfirmed staging release.' >&2
    exit 75
  fi
  exec 8<&-
fi
for name in DATABASE_URL REDIS_URL STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET; do
  value=$(<"$CREDENTIALS_DIRECTORY/$name")
  test -n "$value"
  export "$name=$value"
done
unset name value
release_dir=$(pwd -P)
export STAGING_RELEASE_ID=${release_dir##*/}
exec /usr/bin/node src/server.ts
```

Install the database gate as `/etc/systemd/system/multi-tenant-saas-api-staging-check.service`.

```ini
[Unit]
Description=Verify staging PostgreSQL schema and runtime privileges

[Service]
Type=oneshot
User=staging-api
Group=staging-api
LoadCredential=DATABASE_URL:/etc/multi-tenant-saas-api/credentials/DATABASE_URL
ExecStart=/usr/local/libexec/staging-db-check.py
TimeoutStartSec=20s
NoNewPrivileges=yes
PrivateTmp=yes
```

Install `/etc/systemd/system/multi-tenant-saas-api-staging-recovery.service` and its timer. The timer skips recovery while an SSH deployment holds the lock. It retries a pending rollback after a killed helper or host restart.

```ini
[Unit]
Description=Recover an unconfirmed staging release
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=staging-deploy
ExecStart=/usr/local/libexec/multi-tenant-saas-api-staging-release --recover
```

```ini
# /etc/systemd/system/multi-tenant-saas-api-staging-recovery.timer
[Unit]
Description=Recover interrupted staging releases

[Timer]
OnBootSec=30s
OnUnitInactiveSec=30s

[Install]
WantedBy=timers.target
```

Generate a dedicated Ed25519 key for GitHub staging. The automation uses `BatchMode`, so create the key without a passphrase and restrict distribution to the staging environment secret. Save the public key twice as root-owned files readable by `staging-deploy`.

In `/etc/ssh/authorized_keys/staging-deploy` use:

```text
restrict,command="/usr/local/libexec/multi-tenant-saas-api-staging-release" ssh-ed25519 REPLACE_WITH_PUBLIC_KEY
```

In `/etc/multi-tenant-saas-api/allowed-signers` use:

```text
staging-actions namespaces="multi-tenant-saas-staging" ssh-ed25519 REPLACE_WITH_PUBLIC_KEY
```

Set the following in the SSH server configuration, then validate with `sshd -t` before reloading SSH.

```text
Match User staging-deploy
    AuthenticationMethods publickey
    AuthorizedKeysFile /etc/ssh/authorized_keys/%u
    DisableForwarding yes
    PermitTTY no
```

Use `visudo` to grant only these service operations to the deployment account.

```sudoers
staging-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start multi-tenant-saas-api-staging-check.service, /usr/bin/systemctl reset-failed multi-tenant-saas-api-staging.service, /usr/bin/systemctl restart multi-tenant-saas-api-staging.service, /usr/bin/systemctl stop multi-tenant-saas-api-staging.service
```

Run `sudo systemctl daemon-reload`, then `sudo systemctl start multi-tenant-saas-api-staging-check.service` to verify the database gate before any upload. Enable the watchdog with `sudo systemctl enable --now multi-tenant-saas-api-staging-recovery.timer`.

## 4. Review and run the first release

1. Create the `staging` environment before adding credentials. In **Deployment branches and tags**, choose **Selected branches and tags** and add exactly one **Branch** rule named `main`. Leave tag, wildcard and PR-ref rules absent. Enable required reviewers, prevent self-review and disable bypass where supported. If the plan cannot enforce the exact branch rule, withhold the SSH key until that control is available. [GitHub environment rules](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)
2. Protect `main` with a ruleset requiring a pull request, code-owner review and the `verify` check. Disable direct pushes and review bypass for routine changes. [CODEOWNERS](.github/CODEOWNERS) uses the current repository owner and covers the workflow, code-owner file, deployment scripts, migrations, source, tests and package files. Confirm the named owner has write access, and add an authorized reviewer if the repository owner needs to author these changes. Verify the rules are active on `main` before providing the key. [GitHub code owners](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners)
3. In `staging`, add `STAGING_API_HOST` as the bare hostname and `STAGING_SSH_KNOWN_HOSTS` as the OpenSSH host-key entry verified through the server console. Store the private key only as the `staging` environment secret `STAGING_SSH_PRIVATE_KEY`. Check that no repository or organization secret with that name is available to this repository, and leave **Send secrets to workflows from pull requests** disabled. The workflow checks out the event SHA in both jobs. A deployment requires `workflow_dispatch` on protected `refs/heads/main` and success of that run's `verify` job. The protected-ref flag confirms the presence of a branch protection or ruleset. The specific required reviews and environment rule are configured in GitHub. [Manual workflow runs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow) · [GitHub variables](https://docs.github.com/en/actions/reference/workflows-and-actions/variables)
4. Dispatch **API checks and staging** from `main`. The runner signs a manifest binding the hostname, commit SHA, archive length and SHA-256. The host requires its pinned signature, verifies archive length and digest, and rejects links, special files, unexpected paths and oversized archives before running the database gate. The host then activates the candidate and probes locally over HTTPS. The public unsigned webhook probe must return `400`, `Stripe-Signature is required`, and the exact candidate's `X-Staging-Release` header. The staging wrapper derives the marker from the running release directory, which distinguishes two installations of the same commit. Install the updated wrapper before using the workflow and pass the response header through Caddy without caching the probe. The host holds its deployment lock through the runner's decision.
5. From an approved tester IP, register, sign in, create an organization and project, and verify that a separate test account cannot access them. Complete Checkout with a Stripe test card. Confirm Stripe records `204` for a signed delivery and the billing endpoint reports `pro`, `active` and a limit of `25`. Resend that event in Workbench to check idempotent delivery, then cancel the sandbox subscription and confirm the organization returns to Free with existing projects still readable. After acceptance, enable the staging unit so it starts after a reboot. [Stripe test cards](https://docs.stripe.com/testing#cards)

The host trusts the dedicated GitHub environment key as authorization to run code with the staging service's privileges. It verifies the signed bytes and hostname. The manifest's commit SHA is a claim from that signer. GitHub branch protection, environment rules and the checked workflow enforce the review and CI policy. Rotate both host public-key entries and the environment secret if the key is compromised. [OpenSSH signatures](https://man.openbsd.org/ssh-keygen)

## 5. Roll back a failed release

The host records the candidate and previous release before changing `current`. A restart failure, failed readiness, failed public check, closed SSH session or missing confirmation causes rollback under the lock. The helper restarts the previous release and verifies it through local HTTPS. If the first deployment fails, the helper stops the service and removes `current`. The recovery record remains when rollback cannot be verified. The timer retries recovery. Operators can also run `sudo systemctl start multi-tenant-saas-api-staging-recovery.service` and inspect that unit's journal.

For a failure discovered after confirmation, such as a failed signed Stripe delivery, inspect Caddy, service and Stripe delivery logs. For a manual application rollback, hold the host's `deploy.lock` with `flock`, confirm it has no pending recovery record, atomically repoint `current` to the logged known-good release, and restart and probe that release. Keep at least one known-good release on the host. Code rollback leaves the schema and stored data in place. If the previous release needs a different schema, use the approved database backup and migration recovery plan before restarting it.
