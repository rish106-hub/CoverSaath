# ADR 0043: One lean AWS EC2 trial host next to Fly

- Status: Accepted (2026-11-28). Owner asked for an AWS deploy with the CLI, "cheap and lean, it is MVO for now", and said "create all" for the server, key and firewall.
- Scope: a second, trial deployment of the same API image on AWS. Production stays on Fly `knowvia-api` (ADR 0011). No website or DNS points at the AWS host.
- Runbook: `docs/runbooks/aws-ec2.md`. Scripts: `ops/aws/`.

## Context

The owner wants to learn and run the backend on their own AWS project. The AWS project is on the Free plan with credits and allows one Region only (`ap-southeast-2`, Sydney), which is also where Fly runs. The owner asked to keep cost and moving parts to the minimum.

## Decisions

- D1. One EC2 instance, `t4g.small` (2 GB, Arm), Amazon Linux 2023, 20 GB encrypted gp3, IMDSv2 required, 2 GB swap. `t4g.micro` (1 GB) was rejected: clamd holds about 1.2 GB of signatures, and turning malware scanning off would weaken a control.
- D2. No load balancer, NAT, Elastic IP or managed database. Caddy on the host terminates HTTPS with a certificate for `<public-ip>.sslip.io`; `start.sh` rewrites the name at every boot because the public address changes after a stop and start.
- D3. Database: PostgreSQL 17 with pgvector in a container on the same host (`local-db.sh`), published on loopback only, created with the C locale and the same pinned image as CI. The API runs on the host network and listens on `127.0.0.1` only, so the pool's loopback rule (no TLS only for a local database) applies unchanged. `connect-db.sh` remains the path to a hosted Supabase database with TLS.
- D4. Secrets (`DATABASE_URL`, both encryption keys, the bootstrap token) are generated on the host and live only in `/etc/coversaath/secrets.env` (root, mode 600). They never pass through a laptop, a chat or the repository.
- D5. Security group: SSH from the owner's IP only; 80 and 443 public. Ports 8080 and 5432 are never opened.
- D6. Provider features (OCR, models, embeddings) stay off on this host, so it makes no paid call.

- D7. The Knowvia Frontend app runs on the same host (owner chose "frontend too", 2026-11-28): built from the frontend repository's `main` (`ops/aws/frontend.Dockerfile`), listening on `127.0.0.1:3200`, served by Caddy at `app.<public-ip>.sslip.io`. Its BFF calls the API at `http://127.0.0.1:8080`, which the API's host guard already allows as loopback, so no API setting changes. No extra server and no extra cost.

## Consequences

- Cost: about USD 20 a month from Free plan credits while running; stopping the instance leaves only the disk.
- No automatic database backups and a single machine: acceptable for synthetic data in an MVO, not for real users. Moving to real data needs a hosted database (`connect-db.sh`) or snapshots, and a new decision.
- The SSH allow-list breaks when the owner's IP changes; the runbook shows how to update it.

## Rollback

Terminate the instance and delete the security group and key pair (runbook, "Tear down"). Nothing else depends on the host.

## Addendum (2026-11-28): AWS becomes production, Fly is retired

Owner asked to move both Fly deployments to AWS with all data and keys, then clear Fly ("do everything yourself E2E"), and chose: copy all data, run the FSS on a second `t4g.small`, delete Fly only after AWS is verified. This supersedes the Scope line, D2, D4 and D6 above, and the Fly parts of ADR 0011 D9.

- A1. Two hosts in `ap-southeast-2`, each with an Elastic IP so the `sslip.io` names survive a stop and start: the API host (`coversaath-api`, API + ClamAV + job worker + frontend + PostgreSQL 17/pgvector) and the FSS host (`coversaath-fss`, insurance-data-api API + handoff/webhook worker + PostgreSQL 17, scripts in `ops/aws/fss/`). Each has its own Caddy for HTTPS. They call each other over public HTTPS: the API reads reference data and posts handoffs to the FSS; the FSS posts signed notices to `/api/v1/fss/notices`.
- A2. Data: the backend database (Supabase Sydney, schemas `public` and `knowvia_web`) and the FSS database (Supabase Seoul, schema `public`; the Fly Postgres app `knowvia-fss-db` turned out to be a stale copy from 2026-11-21) were dumped after the Fly machines were stopped, restored into the local databases, migrated forward and validated. Both Supabase projects stay untouched as a rollback source.
- A3. Secrets: each Fly app's secrets, except `DATABASE_URL`, were piped from the running Fly machine straight into a root-only file on its AWS host, never printed or written on a laptop. The encryption keys had to move with the data, or sealed columns would be unreadable. `REFERENCE_DATA_BASE_URL` and `REFERENCE_DATA_ALLOWED_BASE_URLS` now name the FSS host, and the FSS webhook URLs in `tenant_webhook_settings` name the API host.
- A4. Provider features (OCR, models, payments test mode, FSS handoff) are on as they were on Fly, so the API host makes paid calls again, and the job worker runs in the API container (`ops/aws/app.env`).
- A5. The Vercel production website (`knowviafrontend`) calls the AWS API through `KNOWVIA_API_URL`; the bootstrap and identity tokens are unchanged because they moved with the secrets.

Consequences: about USD 25 to 30 a month for the two hosts and their addresses, from credits. Still no automatic database backups; a single host per service. The API host has little free memory (2 GB with clamd, Node, the worker and Next.js); move it to `t4g.medium` if the kernel kills a process.

Rollback until Fly is deleted: stop the AWS API and FSS containers, `fly machine start` the stopped machines and set Vercel `KNOWVIA_API_URL` back to `https://knowvia-api.fly.dev`. Anything written on AWS after the cutover is not in Supabase.
