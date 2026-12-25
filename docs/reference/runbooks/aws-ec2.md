# Runbook: AWS production (EC2)

Scope: the AWS production deployment: two EC2 instances in `ap-southeast-2` with Elastic IPs. The API host (`ssh coversaath-syd`) runs the API + ClamAV + job worker + frontend + local PostgreSQL behind Caddy; the FSS host (`ssh coversaath-fss`) runs insurance-data-api + its worker + local PostgreSQL behind Caddy. Production holds real user data from 2026-11-29: never copy rows off the hosts or paste them into a chat. Fly is retired (machines stopped 2026-11-28, apps to be deleted).

## Sign in

```sh
aws login --region ap-southeast-2     # browser sign-in; short-term credentials
aws configure set region ap-southeast-2
aws sts get-caller-identity
```

The project allows only `ap-southeast-2`; any other Region fails at sign-in.

## Create the host (once)

1. Key pair, saved straight to disk and never printed:
   `aws ec2 create-key-pair --key-name coversaath-syd --key-type ed25519 --query KeyMaterial --output text > ~/.ssh/coversaath-syd.pem && chmod 400 ~/.ssh/coversaath-syd.pem`
2. Security group in the default VPC: TCP 22 from `$(curl -s https://checkip.amazonaws.com)/32`, TCP 80 and 443 from `0.0.0.0/0`.
3. Instance: AMI from `/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64`, `t4g.small`, `HttpTokens=required`, 20 GB gp3 `Encrypted=true`, public IP, tag `Name=coversaath-api`.
4. On the host: `dnf install docker git jq`, enable it, add a 2 GB `/swapfile`.

## Deploy or update the code

One command, from a clean checkout of `origin/main` on a laptop:

```sh
bash ops/aws/deploy.sh
DRY_RUN=1 bash ops/aws/deploy.sh     # prints every step, connects to nothing
```

It deploys only a commit with a green CI push run on `main`; anything else is refused before the host is contacted (a run cancelled by a newer push shows as `cancelled`, so deploy the newer commit). The CI result is read through `gh` when it is signed in, otherwise by an anonymous call, which GitHub limits to 60 an hour per address. In an emergency `DEPLOY_WITHOUT_GREEN_CI=1 bash ops/aws/deploy.sh` overrides this with a warning.

It ships the parts of the committed `HEAD` that the host uses (`deploy_paths` in `deploy.sh`) to the host and runs the phases build, install, migrate, switch, start, smoke and prune there, then prints a timing table. A failure before the `switch` phase leaves production on the old image. A failure in switch, start or smoke prints the rollback command. A failed prune means the deploy is live and only old images were left behind.

A deploy or rollback runs on the host as its own systemd unit, so Ctrl-C on the laptop or a lost connection no longer stops it. Its log is `/opt/coversaath/last-deploy.log`, and the newest 10 are in `/opt/coversaath/deploy-logs/`.

Every deploy that passes its smoke test is a release named `<date in India>.<number of that day>`. The deploy prints it with the PRs it brings and appends the same block to `/opt/coversaath/releases.log`:

```text
release 2027-01-05.2 <commit> <previous commit> 2027-01-05T15:31:04Z
  #120 add renewal reminder
  #118 fix claim checklist order
```

Read it with `ssh coversaath-syd sudo tail -n 40 /opt/coversaath/releases.log`. A deploy "by hand" (below) is not recorded.

### Roll back

```sh
ssh coversaath-syd sudo /opt/coversaath/rollback.sh
```

It prints the release it returns to and the PRs it removes. Rollback puts the previous image back and runs the smoke test. Deploying the live commit again keeps the existing rollback image. When the rollback image is the commit that already runs and passes the smoke test, for example right after a rollback, `rollback.sh` changes nothing and exits 1 with the reason; to go further back, deploy an older `main` commit. After a deploy or rollback that did not finish, or when the API is down or unhealthy, it can always be run again. The scanner image is rolled back with the API image. It does not undo migrations: the old code runs against the newer schema (`/ready` checks only that its own migrations are applied). Before deploying a migration, take a fresh dump with `sudo systemctl start db-backup.service`.

### Automatic deploy

At 13:00 and 21:00 IST the host deploys, as one release, everything merged and green since the last one. It waits up to 15 minutes for a running CI run. If the host was off at a release time, that release leaves when the host is back. It deploys the tip of `main` once GitHub reports a green CI push run for that exact commit; any doubt means "not yet", and nothing needs a key or secret in GitHub. A green run counts only when its job list shows that every test shard and `verify` passed, so a run that skipped tests is not deployed (`CI unproven`); `deploy.sh` checks the same. It ships code dark: it never changes flags or secrets. A release that changes `ops/aws/` or holds a migration is never deployed automatically: it waits for a manual `deploy.sh`, and so does everything merged after it. `deploy.sh` also means "deploy now". After a cut-off deploy or a failed clean-up, automatic deploys stay stopped until a manual `deploy.sh` or `rollback.sh` finishes.

Turn on (once), on the host after a deploy has installed the scripts:

```sh
sudo install -m 644 /opt/coversaath/src/ops/aws/auto-deploy.service /opt/coversaath/src/ops/aws/auto-deploy.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now auto-deploy.timer
```

- A commit that failed once is not retried, also when the reason was passing, such as a download error. To allow it again, remove its line from `/opt/coversaath/auto-deploy.failed`, or run `deploy.sh`.
- Turn off: `sudo touch /etc/coversaath/auto-deploy.off`. On again: `sudo rm /etc/coversaath/auto-deploy.off`.
- Last decision: `sudo journalctl -u auto-deploy.service -n 20 --no-pager`. Next run: `systemctl list-timers auto-deploy.timer`.
- Roll back: `rollback.sh` as above. That commit is then never deployed automatically again, but a newer commit on `main` is, so touch the kill switch until the fix is merged.

Release times: the `OnCalendar=` line of `ops/aws/auto-deploy.timer`. A deploy does not copy the timer or the service into place, so after a change to either run on the host (a release can leave at once, when a release time has passed since the last run):

```sh
sudo install -m 644 /opt/coversaath/src/ops/aws/auto-deploy.service /opt/coversaath/src/ops/aws/auto-deploy.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl restart auto-deploy.timer
systemctl list-timers auto-deploy.timer
```

| Every | `OnCalendar=` |
| --- | --- |
| 13:00 and 21:00 IST (now) | `*-*-* 13,21:00:00 Asia/Kolkata` |
| 30 min | `*:0/30` |
| 1 h | `hourly` |
| 2 h | `0/2:00` |
| 5 h | `0/5:00` |
| 10 h | `0/10:00` |
| daily at day end | `23:30 Asia/Kolkata` |

The 5 h and 10 h schedules restart at midnight, so the last gap of the day is 4 h. Times are in the host's time zone (UTC) unless the line names a zone.

### Turn a feature flag on or off

```sh
ssh coversaath-syd sudo /opt/coversaath/flag.sh NAME_ENABLED=true
```

Only `*_ENABLED` names are accepted. The script backs up the secrets file next to it, restarts the API and never prints the file.

### By hand

Use this only if `deploy.sh` itself is broken. From the repository root on a laptop:

```sh
git archive --format=tar.gz HEAD | ssh coversaath-syd 'sudo mkdir -p /opt/coversaath/src && sudo tar -xzf - -C /opt/coversaath/src'
COPYFILE_DISABLE=1 tar -czf - -C ops/aws app.env start.sh migrate.sh connect-db.sh local-db.sh init-db.mjs smoke.sh set-razorpay-webhook-secret.sh frontend.sh frontend.Dockerfile coversaath.service deploy-lib.sh host-deploy.sh rollback.sh flag.sh auto-deploy.sh \
  | ssh coversaath-syd 'cd /tmp && tar -xzf - && sudo install -m 755 *.sh /opt/coversaath/ && sudo install -m 644 app.env init-db.mjs frontend.Dockerfile /opt/coversaath/ \
     && sudo install -m 644 coversaath.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable coversaath.service'
ssh coversaath-syd 'cd /opt/coversaath/src && sudo docker build --target scanner -t coversaath-clamd . && sudo docker build -t coversaath-api . && sudo /opt/coversaath/migrate.sh && sudo /opt/coversaath/start.sh && sudo /opt/coversaath/smoke.sh'
```

`git archive` ships committed files only, so nothing git-ignored (such as `.env.local`) reaches the host. `migrate.sh` applies any new migration from the new image before `start.sh` restarts the API, so `/api/v1/ready` and `smoke.sh` see the current schema (#645); it is safe to repeat and never rewrites the secrets file. `start.sh` itself never migrates, because `coversaath.service` runs it at every boot. A hand deploy does not record the version, so delete `/opt/coversaath/DEPLOYED_SHA` afterwards.

## First database setup

- Local database (default, no external secret): `ssh coversaath-syd sudo /opt/coversaath/local-db.sh`. It starts PostgreSQL, creates `coversaath_aws`, applies and validates the schema, writes `/etc/coversaath/secrets.env` and starts the API.
- Hosted Supabase instead: `ssh -t coversaath-syd sudo /opt/coversaath/connect-db.sh` in a real terminal (hidden input). Errors print only a code, for example `28P01` (wrong password) or `3D000` (database missing).

## Frontend app (same host)

The Knowvia Frontend app (Next.js + BFF) runs next to the API at `https://app.<ip-with-dashes>.sslip.io`. From the frontend repository:

```sh
git fetch origin && git archive --format=tar.gz origin/main | ssh coversaath-syd 'sudo rm -rf /opt/coversaath/web && sudo mkdir -p /opt/coversaath/web && sudo tar -xzf - -C /opt/coversaath/web'
ssh coversaath-syd 'cd /opt/coversaath && sudo docker build -f frontend.Dockerfile -t coversaath-web web && sudo /opt/coversaath/frontend.sh'
```

`frontend.sh` writes `/etc/coversaath/frontend.env` (root only): the API on loopback, the API's bootstrap token, and a session cookie secret generated once. Uploads go browser → BFF → API, up to 4 MB (no Blob store on this host).

## Payments (Razorpay webhook)

Payments are on in production (live keys in `/etc/coversaath/secrets.env`). Razorpay calls `POST https://<ip-with-dashes>.sslip.io/api/v1/payments/razorpay/webhook` for `payment.authorized`, `payment.captured`, `payment.failed` and `order.paid`; other events are ignored. The webhook secret is set in the Razorpay dashboard and on the host with `ssh -t coversaath-syd sudo /opt/coversaath/set-razorpay-webhook-secret.sh` (hidden input; backs up the secrets file and restarts the API). Check: an unsigned `POST` to the URL must answer `401 WEBHOOK_SIGNATURE_INVALID`. If the address changes, update the URL in the Razorpay dashboard.

## Check it

```sh
curl -s https://<ip-with-dashes>.sslip.io/api/v1/ready
ssh coversaath-syd sudo /opt/coversaath/smoke.sh
ssh coversaath-syd sudo docker logs --tail 20 coversaath-clamd
```

`smoke.sh` runs on the host (the bootstrap token never leaves it) and goes through the public HTTPS address: health, ready, household, a bad-token 401, case, an adult attestation, consent, a synthetic PDF upload and the ClamAV result (`clean`). It makes no paid call. Each run leaves one synthetic household behind.

## Stop, start, IP changes

- Stop to save money: `aws ec2 stop-instances --instance-ids <id>`. Start: `aws ec2 start-instances --instance-ids <id>`.
- Both hosts have Elastic IPs (API `13.236.62.19`, FSS `3.106.156.158`), so the addresses survive a stop and start. Without them, every address in the FSS section above and the Vercel `KNOWVIA_API_URL` would need updating.
- If your own IP changes, SSH times out: `aws ec2 authorize-security-group-ingress --group-id <sg> --protocol tcp --port 22 --cidr $(curl -s https://checkip.amazonaws.com)/32` and revoke the old rule.

## FSS host (insurance-data-api)

Scripts: `ops/aws/fss/`. Secrets in `/etc/fss/secrets.env` (root only: `DATABASE_URL`, `S3_*` for the document bucket, `WEBHOOK_SETTINGS_ENCRYPTION_KEY`).

Insurer documents live in S3 bucket `coversaath-fss-docs-659817810072-apse2` (private, versioned, SSE-S3; old versions expire after 30 days). The FSS reads it with `S3_ENDPOINT=https://s3.ap-southeast-2.amazonaws.com`, `S3_REGION=ap-southeast-2` and `S3_CREDENTIALS=instance-role` (no access key in the file): each request signs with the `coversaath-fss-host` instance role's temporary credentials from IMDSv2 (insurance-data-api #36).

Each host has its own least-privilege instance role (hardening H1, 2026-11-30), so a bug in one host cannot read the other host's data or any database backup. Trust for both: `ec2.amazonaws.com` with `aws:SourceAccount=<acct>`.

| Role / instance profile | Host | Inline policy | Allows |
| --- | --- | --- | --- |
| `coversaath-api-host` | API | `backup-put` | `s3:PutObject`, `s3:AbortMultipartUpload` on `coversaath-data-<acct>-apse2/backups/daily/api/*`. No read, no list. |
| `coversaath-fss-host` | FSS | `fss-docs` | `s3:GetObject`, `s3:PutObject` on `coversaath-fss-docs-<acct>-apse2/*`; `s3:ListBucket` on that bucket. No delete. |
| `coversaath-fss-host` | FSS | `backup-put` | `s3:PutObject`, `s3:AbortMultipartUpload` on `coversaath-data-<acct>-apse2/backups/daily/fss/*`. |

Both S3 buckets also carry a bucket policy `DenyInsecureTransport` (deny everything when `aws:SecureTransport` is `false`), and EBS default encryption is on in `ap-southeast-2`. Pre-change snapshots are tagged `purpose=pre-hardening-2026-11-30`.

Rollback to the old shared role (kept until the owner deletes it): find the association with `aws ec2 describe-iam-instance-profile-associations`, then `aws ec2 replace-iam-instance-profile-association --association-id <id> --iam-instance-profile Name=coversaath-ec2-data`. The swap is live; no restart is needed. If a bucket policy breaks access, `aws s3api delete-bucket-policy --bucket <bucket>`.

No file fallbacks remain: the static-key and Cloudflare R2 copies of `secrets.env` and the IAM user `coversaath-fss-s3` were deleted on 2026-11-30, so the static-key fallback no longer exists. `/etc/fss` holds only the database password file and `secrets.env`. The previous image is tagged `fss-api:pre-role-2026-11-28`.

Ingestion run from a laptop needs the AWS bucket too: set `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION` as above and take temporary credentials from `aws login` with `eval "$(aws configure export-credentials --format env)"`, then map them: `S3_ACCESS_KEY_ID=$AWS_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY=$AWS_SECRET_ACCESS_KEY S3_SESSION_TOKEN=$AWS_SESSION_TOKEN`. `sh ops/aws/local-env-to-aws.sh <env-file> --s3` rewrites the `S3_*` lines (backup kept) and lists, by name only, any setting that still names Fly, Supabase or Cloudflare. A laptop `DATABASE_URL` stays on a local PostgreSQL; never point it at production.

```sh
# from the insurance-data-api repository
git fetch origin && git archive --format=tar.gz origin/master | ssh coversaath-fss 'sudo rm -rf /opt/fss/src && sudo mkdir -p /opt/fss/src && sudo tar -xzf - -C /opt/fss/src'
# from this repository
COPYFILE_DISABLE=1 tar -czf - -C ops/aws/fss fss-db.sh fss-start.sh fss.service | ssh coversaath-fss 'cd /tmp && tar -xzf - && sudo install -m 755 fss-db.sh fss-start.sh /opt/fss/ \
   && sudo install -m 644 fss.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable fss.service'
ssh coversaath-fss 'cd /opt/fss/src && sudo docker build -t fss-api . \
  && sudo docker run --rm --network host --env-file /etc/fss/secrets.env fss-api node --import tsx/esm packages/storage/src/migrate.ts \
  && sudo /opt/fss/fss-start.sh'
```

Check: `curl -s https://<fss-ip-with-dashes>.sslip.io/healthz` and `ssh coversaath-fss sudo docker logs --tail 5 fss-worker`. The API host reaches it through `REFERENCE_DATA_BASE_URL`; the FSS reaches the API through `tenant_webhook_settings.endpoint_url` and `handoff_endpoint_url`. If either address changes, update both sides.

## Database backups (nightly to S3)

Each host runs `db-backup.timer` every night at 18:30 UTC (00:00 IST). It calls `/opt/coversaath-backup/db-backup.sh`, which writes a `pg_dump -Fc` of the local database and uploads it to `s3://coversaath-data-659817810072-apse2/backups/daily/<api|fss>/`. The bucket is private, versioned and encrypted; a lifecycle rule deletes daily backups after 35 days. Each host uses its own instance role (`coversaath-api-host`, `coversaath-fss-host`), which can only put objects under its own prefix: no read, list or delete (see the FSS host section for the permissions and rollback). Restores run from a laptop with `aws login`, never from a host. One local copy stays in `/var/backups/coversaath`.

Install or update (from `ops/aws/`), per host:

```sh
scp db-backup.sh db-backup.service db-backup.timer coversaath-syd:/tmp/
ssh coversaath-syd 'sudo mkdir -p /opt/coversaath-backup \
  && sudo install -m 700 /tmp/db-backup.sh /opt/coversaath-backup/ \
  && sudo install -m 644 /tmp/db-backup.service /tmp/db-backup.timer /etc/systemd/system/ \
  && printf "DB_CONTAINER=coversaath-db\nDB_USER=coversaath\nDB_NAME=coversaath_aws\nS3_PREFIX=api\n" | sudo tee /etc/coversaath-backup.env >/dev/null \
  && sudo systemctl daemon-reload && sudo systemctl enable --now db-backup.timer'
```

On the FSS host use `coversaath-fss` and `DB_CONTAINER=fss-db`, `DB_USER=fss`, `DB_NAME=insurance_data`, `S3_PREFIX=fss`.

Check: `ssh <host> systemctl list-timers db-backup.timer`, `ssh <host> sudo journalctl -u db-backup.service -n 5`, and `aws s3 ls s3://coversaath-data-659817810072-apse2/backups/daily/ --recursive`. Run one now with `sudo systemctl start db-backup.service`.

Restore (to a stopped API, into the same database name):

```sh
aws s3 cp s3://coversaath-data-659817810072-apse2/backups/daily/api/<file>.dump /tmp/restore.dump
sudo docker cp /tmp/restore.dump coversaath-db:/tmp/restore.dump
sudo docker exec coversaath-db pg_restore -U coversaath -d coversaath_aws --clean --if-exists --no-owner /tmp/restore.dump
```

The dumps hold sealed columns as ciphertext. They are useless without the keys below, which are not in the bucket.

## Back up the keys

`sudo cat /etc/coversaath/secrets.env` in your own terminal only, into a password manager. Never paste it into a chat or commit it. Losing the encryption keys makes sealed columns unreadable.

## Host hardening (FSS host and API host done)

What (FSS host and API host, both done 2026-11-30; the same sshd drop-in and dnf-automatic settings on both):

- sshd drop-in `ops/aws/sshd-hardening.conf` -> `/etc/ssh/sshd_config.d/50-hardening.conf` (no root login, no X11, local forwarding only, no agent forwarding (`AllowAgentForwarding no`), 3 tries, idle timeout, `AllowUsers ec2-user`). It sorts before `50-redhat.conf`, so it wins.
- `dnf-automatic-install.timer` enabled (security updates only, applied automatically; `docker*`, `containerd*`, `runc*` excluded via `[base] excludepkgs` in `/etc/dnf/automatic.conf`). Timer is `Persistent=true`, so it survives the nightly stop/start.
- Caddy (FSS): `ops/aws/fss/Caddyfile` -> `/opt/fss/Caddyfile`. `/admin` answers 404 publicly; HSTS, nosniff, DENY framing, no `Server` header.
- Caddy (API): `ops/aws/Caddyfile` -> `/opt/coversaath/Caddyfile` (container `coversaath-caddy`). Only the API site gets HSTS, nosniff, DENY framing and no `Server` header; the app site block is unchanged because Next.js sets its own headers. `/admin` is not served by the API and already answers 404.

Apply sshd changes safely: arm `sudo systemd-run --on-active=10min --unit=sshd-revert /bin/sh -c 'rm -f /etc/ssh/sshd_config.d/50-hardening.conf; systemctl reload sshd'` first, install, `sudo sshd -t`, reload, then open a NEW session with `ssh -o ControlMaster=no -o ControlPath=none <alias> true`; only after it works run `sudo systemctl stop sshd-revert.timer`.

Apply Caddy changes: write the file in place (`sudo sh -c 'cat new > /opt/fss/Caddyfile'`, the container bind-mounts that single file, so do not replace the inode), `docker exec fss-caddy caddy validate --config /etc/caddy/Caddyfile`, then apply with `sudo docker restart fss-caddy` (API host: `coversaath-caddy`). The Caddy admin API is off (`admin off` in the global block at the top of both Caddyfiles), so `caddy reload` cannot work; the restart drops connections for a few seconds. Restart only the Caddy container, never an app or database container.

The Caddyfile is rendered by the start scripts at every boot (`ops/aws/start.sh` -> `/opt/coversaath/start.sh`, `ops/aws/fss/fss-start.sh` -> `/opt/fss/fss-start.sh`), because the public IP, and so the `sslip.io` name, changes after each stop and start. The repo Caddyfiles are the rendered output for the current IPs. Make every Caddy change in the script (the heredoc in `render_caddyfile`), install the script (`sudo install -m 755`), then check it without running it: `sudo PRINT_CADDYFILE_ONLY=1 /opt/coversaath/start.sh | diff - /opt/coversaath/Caddyfile` must print nothing (FSS: `/opt/fss/fss-start.sh` and `/opt/fss/Caddyfile`). That mode prints the file and exits before any write or docker command. A change made only in the host Caddyfile is overwritten at the next boot.

Monthly manual step: Amazon Linux 2023 release upgrades (`sudo dnf upgrade --releasever=latest`) are not covered by `dnf-automatic`, which only applies security updates and excludes `docker*`, `containerd*` and `runc*`. Run the upgrade by hand once a month on each host, including docker, containerd and runc, then check `/api/v1/ready` (API) or `/healthz` (FSS) after the containers come back.

Verify: `sudo sshd -T | grep -iE '^(permitrootlogin|allowusers|maxauthtries) '`; `systemctl is-enabled dnf-automatic-install.timer`; `curl -s -o /dev/null -w '%{http_code}' https://3-106-156-158.sslip.io/admin` is 404 and `/healthz` is 200; `curl -sI .../healthz` shows the three headers and no `server:`.

Rollback (API host: same commands with `/opt/coversaath/Caddyfile`, `coversaath-caddy` and `Caddyfile.bak-2026-11-30`): `sudo rm /etc/ssh/sshd_config.d/50-hardening.conf && sudo systemctl reload sshd`; `sudo systemctl disable --now dnf-automatic-install.timer` and restore `/etc/dnf/automatic.conf.bak-2026-11-30`; `sudo sh -c 'cat /opt/fss/Caddyfile.bak-2026-11-30 > /opt/fss/Caddyfile'` then `sudo docker restart fss-caddy` as above.
Rollback for the H6 changes (admin off, agent forwarding): restore `Caddyfile.bak-h6-2026-11-30` in place (`sudo sh -c 'cat <path>.bak-h6-2026-11-30 > <path>'`) and `sudo docker restart <caddy container>`; for sshd `sudo cp /etc/ssh/sshd_config.d/50-hardening.conf.bak-h6 /etc/ssh/sshd_config.d/50-hardening.conf && sudo systemctl reload sshd`.

## Tear down

```sh
aws ec2 terminate-instances --instance-ids <id>
aws ec2 wait instance-terminated --instance-ids <id>
aws ec2 delete-security-group --group-id <sg>
aws ec2 delete-key-pair --key-name coversaath-syd && rm -f ~/.ssh/coversaath-syd.pem
```

Terminating deletes the disk and the local database with it.
