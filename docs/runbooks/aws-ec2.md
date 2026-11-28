# Runbook: AWS production (EC2)

Scope: the AWS production deployment from ADR 0043 and its addendum: two EC2 instances in `ap-southeast-2` with Elastic IPs. The API host (`ssh coversaath-syd`) runs the API + ClamAV + job worker + frontend + local PostgreSQL behind Caddy; the FSS host (`ssh coversaath-fss`) runs insurance-data-api + its worker + local PostgreSQL behind Caddy. Synthetic data only. Fly is retired (machines stopped 2026-11-28, apps to be deleted).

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
COPYFILE_DISABLE=1 tar -czf - -C ops/aws app.env start.sh connect-db.sh local-db.sh init-db.mjs smoke.sh frontend.sh frontend.Dockerfile coversaath.service \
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

`frontend.sh` writes `/etc/coversaath/frontend.env` (root only): the API on loopback, the API's bootstrap token, and a session cookie secret generated once. Uploads go browser → BFF → API, up to 4 MB (no Blob store on this host). Google sign-in and payments stay off.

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

Scripts: `ops/aws/fss/`. Secrets in `/etc/fss/secrets.env` (root only: `DATABASE_URL`, `S3_*` for the R2 bucket, `WEBHOOK_SETTINGS_ENCRYPTION_KEY`).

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
