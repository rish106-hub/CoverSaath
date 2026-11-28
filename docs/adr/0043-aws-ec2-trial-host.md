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
