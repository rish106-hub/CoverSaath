# Runbook: AWS production (EC2)

Scope: the AWS production deployment from ADR 0043 and its addendum: two EC2 instances in `ap-southeast-2` with Elastic IPs. The API host (`ssh coversaath-syd`) runs the API + ClamAV + job worker + frontend + local PostgreSQL behind Caddy; the FSS host (`ssh coversaath-fss`) runs insurance-data-api + its worker + local PostgreSQL behind Caddy. Production holds real user data from 2026-11-29: never copy rows off the hosts or paste them into a chat. Fly is retired (machines stopped 2026-11-28, apps to be deleted).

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
4. On the host: `dnf install docker`, enable it, add a 2 GB `/swapfile`.

## Deploy or update the code

From the repository root on a laptop:

```sh
git archive --format=tar.gz HEAD | ssh coversaath-syd 'sudo mkdir -p /opt/coversaath/src && sudo tar -xzf - -C /opt/coversaath/src'
COPYFILE_DISABLE=1 tar -czf - -C ops/aws app.env start.sh connect-db.sh local-db.sh init-db.mjs smoke.sh set-razorpay-webhook-secret.sh frontend.sh frontend.Dockerfile coversaath.service \
  | ssh coversaath-syd 'cd /tmp && tar -xzf - && sudo install -m 755 *.sh /opt/coversaath/ && sudo install -m 644 app.env init-db.mjs frontend.Dockerfile /opt/coversaath/ \
     && sudo install -m 644 coversaath.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable coversaath.service'
ssh coversaath-syd 'cd /opt/coversaath/src && sudo docker build -t coversaath-api . && sudo /opt/coversaath/start.sh'
```

`git archive` ships committed files only, so nothing git-ignored (such as `.env.local`) reaches the host. Migrations are not run by `start.sh`; after a code change that adds one, run `sudo /opt/coversaath/local-db.sh` (safe to repeat, keeps data and keys).

## First database setup

- Local database (default, no external secret): `ssh coversaath-syd sudo /opt/coversaath/local-db.sh`. It starts PostgreSQL, creates `coversaath_aws`, applies and validates the schema, writes `/etc/coversaath/secrets.env` and starts the API.
- Hosted Supabase instead: `ssh -t coversaath-syd sudo /opt/coversaath/connect-db.sh` in a real terminal (hidden input). Errors print only a code, for example `28P01` (wrong password) or `3D000` (database missing).

## Frontend app (same host)

The Knowvia Frontend app (Next.js + BFF) runs next to the API at `https://app.<ip-with-dashes>.sslip.io` (ADR 0043 D7). From the frontend repository:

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
```

`smoke.sh` runs on the host (the bootstrap token never leaves it) and goes through the public HTTPS address: health, ready, household, a bad-token 401, case, consent, a synthetic PDF upload and the ClamAV result (`clean`). It makes no paid call. Each run leaves one synthetic household behind.

## Stop, start, IP changes

- Stop to save money: `aws ec2 stop-instances --instance-ids <id>`. Start: `aws ec2 start-instances --instance-ids <id>`.
- Both hosts have Elastic IPs (API `13.236.62.19`, FSS `3.106.156.158`), so the addresses survive a stop and start. Without them, every address in the FSS section above and the Vercel `KNOWVIA_API_URL` would need updating.
- If your own IP changes, SSH times out: `aws ec2 authorize-security-group-ingress --group-id <sg> --protocol tcp --port 22 --cidr $(curl -s https://checkip.amazonaws.com)/32` and revoke the old rule.

## FSS host (insurance-data-api)

Scripts: `ops/aws/fss/`. Secrets in `/etc/fss/secrets.env` (root only: `DATABASE_URL`, `S3_*` for the document bucket, `WEBHOOK_SETTINGS_ENCRYPTION_KEY`).

Insurer documents live in S3 bucket `coversaath-fss-docs-659817810072-apse2` (private, versioned, SSE-S3; old versions expire after 30 days). The FSS reads it with `S3_ENDPOINT=https://s3.ap-southeast-2.amazonaws.com`, `S3_REGION=ap-southeast-2` and `S3_CREDENTIALS=instance-role` (no access key in the file): each request signs with the `coversaath-ec2-data` instance role's temporary credentials from IMDSv2 (insurance-data-api #36). The role's `fss-docs-bucket` policy allows get, put and list on that bucket, no delete.

Rollback, newest first, all on the FSS host:

- Static key: `/etc/fss/secrets.env.static-key-2026-11-28` holds the key of IAM user `coversaath-fss-s3` (bucket-scoped). The key is **inactive**; reactivate it with `aws iam update-access-key --user-name coversaath-fss-s3 --access-key-id <id> --status Active`, copy the file over `secrets.env`, run `sudo /opt/fss/fss-start.sh`. The previous image is tagged `fss-api:pre-role-2026-11-28`.
- Cloudflare R2: `/etc/fss/secrets.env.r2-2026-11-28`. R2 is no longer read and stops being a fallback once it is deleted.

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

Each host runs `db-backup.timer` every night at 18:30 UTC (00:00 IST). It calls `/opt/coversaath-backup/db-backup.sh`, which writes a `pg_dump -Fc` of the local database and uploads it to `s3://coversaath-data-659817810072-apse2/backups/daily/<api|fss>/`. The bucket is private, versioned and encrypted; a lifecycle rule deletes daily backups after 35 days. The hosts use the `coversaath-ec2-data` instance role, which can put and read objects but not delete them. One local copy stays in `/var/backups/coversaath`.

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

## Tear down

```sh
aws ec2 terminate-instances --instance-ids <id>
aws ec2 wait instance-terminated --instance-ids <id>
aws ec2 delete-security-group --group-id <sg>
aws ec2 delete-key-pair --key-name coversaath-syd && rm -f ~/.ssh/coversaath-syd.pem
```

Terminating deletes the disk and the local database with it.
