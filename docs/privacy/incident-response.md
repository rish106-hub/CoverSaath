# Incident response: personal data breach (AWS)

Status: current for `origin/main` fb4b5ea, prepared 2026-12-08 under audit task A3 (B18). Replaces `docs/reference/runbooks/incident-response.md` for current operations. That file is frozen history and still describes Fly and Supabase.

**FOR LEGAL REVIEW.** Every statement here about the DPDP Act, 2023, the DPDP Rules, CERT-In directions or any other law is an engineering reading, not legal advice and not final. Deadlines, thresholds, report contents and who must be told are for counsel to confirm.

Production holds real user data (`AGENTS.md`, invariant 5). While working an incident: never copy rows off the hosts, never paste secrets, rows or log lines with personal data into a chat, ticket or commit.

## 1. Scope

Any event that threatens the confidentiality, integrity or availability of CoverSaath data or systems, including a near miss. Systems in scope: the API host (`ssh coversaath-syd`: containers `coversaath-api`, `coversaath-web`, `coversaath-caddy`, `coversaath-db`) and the FSS host (`ssh coversaath-fss`), both in `ap-southeast-2` (`docs/reference/runbooks/aws-ec2.md:3`; `docs/STATE.md:14`), plus the third parties in `docs/privacy/processor-register.md`.

## 2. Roles

| Role | Held by | Does |
| --- | --- | --- |
| Incident lead | Owner | Declares the incident, decides containment, approves every external message |
| Technical responder | Owner until a second person is named | Runs the commands in section 4 |
| Grievance officer | The `PRIVACY_CONTACT` value (placeholder until the privacy notice task A4 sets it) | Receives reports from data principals; named in notices |
| Legal counsel | `[OWNER TO NAME]` | Decides whether an event is a notifiable breach; approves and files Board and CERT-In reports |

No external message (users, the Board, CERT-In, a processor, press or social media) leaves without the Incident lead and Legal counsel approving it (`AGENTS.md`: ask before external messages). Roles are by title; write no personal names into this repository.

## 3. Detection

| Source | What it shows | Command or place | Source line |
| --- | --- | --- | --- |
| `app_events` table | Per-request metadata: route template, status, error code, latency, ids. Look for spikes of 401, 403, 404, 429 | Query on the API host's local database only; kept `APP_EVENTS_RETENTION_DAYS` (default 30) | `src/server/config.js:82-87`; `src/backend/database/postgres/migrations/022_app_events.sql:10` |
| `audit_events` table | Append-only state changes (consent, documents, erasure): counts and ids only | Query on the API host's local database only | `src/backend/database/postgres/migrations/001_baseline_schema.sql:604` |
| Readiness | Schema validator result (RLS, role grants, critical triggers); a failure can mean a control was weakened | `curl -s https://<ip-with-dashes>.sslip.io/api/v1/ready` | `docs/reference/runbooks/aws-ec2.md:60` |
| Smoke run | Public path end to end on the host | `ssh coversaath-syd sudo /opt/coversaath/smoke.sh` (leaves one synthetic household) | `docs/reference/runbooks/aws-ec2.md:61-64` |
| Container logs | Process output and crashes. Docker keeps at most 3 files of 10 MB per container, so older lines are gone; treat them as personal data | `ssh coversaath-syd sudo docker logs --tail 5 coversaath-api` (command form as for the FSS worker) | `ops/aws/start.sh:57`, `:73-75`; `docs/reference/runbooks/aws-ec2.md:105` |
| Backup job | Whether the nightly dump ran | `ssh <host> sudo journalctl -u db-backup.service -n 5` | `docs/reference/runbooks/aws-ec2.md:124` |
| GitHub secret scanning, Dependabot, dependency review | Leaked keys, vulnerable dependencies | GitHub repository security tab; local `gitleaks git .` | `.github/workflows/dependency-review.yml`; `AGENTS.md` (Commands table in Orientation) |
| Provider dashboards and bills (Gemini, Sarvam, Razorpay, others) | Spend or usage nobody caused means a leaked key | Manual check by the Technical responder | `docs/privacy/processor-register.md` |
| External reports | Data principals through the grievance contact, a processor's breach notice, CERT-In | Grievance officer inbox (`PRIVACY_CONTACT`) | section 2 |

Not present, do not assume: alerting beyond `ops/alerts.rules.yml` if it is deployed (UNVERIFIED on the hosts), an intrusion detection system, a WAF, centralised log shipping.

## 4. Containment

Write down the time before the first step (T0 in section 5). Each step names its command and where it comes from. Run the least destructive step that stops the harm.

Prerequisite: `aws login --region ap-southeast-2` then `aws sts get-caller-identity` (`docs/reference/runbooks/aws-ec2.md:8-10`).

| Step | When | Command | Source |
| --- | --- | --- | --- |
| 1. Swap the instance profile (cut the host's AWS access) | Host credentials suspected stolen | Find the association: `aws ec2 describe-iam-instance-profile-associations`. Then `aws ec2 replace-iam-instance-profile-association --association-id <id> --iam-instance-profile Name=<profile>`. The swap is live, no restart. Use a profile with no permissions as `<profile>`; whether such a profile exists is UNVERIFIED, so create or name one during the tabletop. Restore with the host's own profile (`coversaath-api-host` or `coversaath-fss-host`) | `docs/reference/runbooks/aws-ec2.md:78-88` |
| 2. Cut network access | Attacker or leaked laptop address has SSH | `aws ec2 revoke-security-group-ingress --group-id <sg> --protocol tcp --port 22 --cidr <ip>/32`. Add your own address back with `aws ec2 authorize-security-group-ingress --group-id <sg> --protocol tcp --port 22 --cidr $(curl -s https://checkip.amazonaws.com)/32` | Revoke: inverse of `docs/reference/runbooks/aws-ec2.md:70`, flags checked with `aws ec2 revoke-security-group-ingress help` (AWS CLI help). Authorize: `docs/reference/runbooks/aws-ec2.md:70` |
| 3. Preserve evidence before stopping or changing anything | Any confirmed or likely breach | `aws ec2 create-snapshot --volume-id <vol> --description incident-<date> --tag-specifications 'ResourceType=snapshot,Tags=[{Key=purpose,Value=incident-<date>}]'` | AWS CLI help (`aws ec2 create-snapshot help`); not in the runbook. Tag pattern follows `docs/reference/runbooks/aws-ec2.md:86` |
| 4. Stop the host | Containment by other steps failed, data still leaving | `aws ec2 stop-instances --instance-ids <id>`. Start again with `aws ec2 start-instances --instance-ids <id>` | `docs/reference/runbooks/aws-ec2.md:68` |
| 5. Rotate secrets | A key, token or password is exposed | Edit the exposed values in `/etc/coversaath/secrets.env` (root only) on the API host, then `ssh coversaath-syd sudo /opt/coversaath/start.sh`. FSS host: values live in `/etc/fss/secrets.env`, restart with `sudo /opt/fss/fss-start.sh`. Razorpay webhook secret: `ssh -t coversaath-syd sudo /opt/coversaath/set-razorpay-webhook-secret.sh`, also set it in the Razorpay dashboard | `ops/aws/start.sh:8,74`; `docs/reference/runbooks/aws-ec2.md:32`, `:55`, `:74` (restart, Razorpay script and FSS host commands) |
| 6. Check the service after containment | After any step above | `curl -s https://<ip-with-dashes>.sslip.io/api/v1/ready` and `ssh coversaath-syd sudo /opt/coversaath/smoke.sh` | `docs/reference/runbooks/aws-ec2.md:60-61` |
| 7. Restore data if it was altered | Integrity incident | (a) laptop: `aws s3 cp s3://coversaath-data-<acct>-apse2/backups/daily/api/<file>.dump /tmp/restore.dump`<br>(b) laptop: `scp /tmp/restore.dump coversaath-syd:/tmp/`<br>(c) laptop: `ssh coversaath-syd sudo docker stop coversaath-api`<br>(d) host: `sudo docker cp /tmp/restore.dump coversaath-db:/tmp/restore.dump` then `sudo docker exec coversaath-db pg_restore -U coversaath -d coversaath_aws --clean --if-exists --no-owner /tmp/restore.dump`<br>(e) host: `sudo /opt/coversaath/start.sh`. The S3 download needs `aws login`, so it runs on the laptop, never on a host | `docs/reference/runbooks/aws-ec2.md:109`, `:126-132`; `ops/aws/start.sh:73` (container name `coversaath-api`); `scp` form as in `docs/reference/runbooks/aws-ec2.md:114` |

The frozen runbook has the same gap: its restore block (`docs/reference/runbooks/aws-ec2.md:126-132`) never copies the dump to the host or stops the API container.

Encryption keys: sealed columns are useless without `DOCUMENT_ENCRYPTION_KEY_BASE64` and `DATA_ENCRYPTION_KEY_BASE64`; backups hold ciphertext only and the keys are not in the bucket (`docs/reference/runbooks/aws-ec2.md:134`). Rotating those keys changes how sealed columns decrypt: do not rotate them without keeping the old keys readable. The key-compromise playbook is section 9 of the frozen `docs/reference/runbooks/incident-response.md`; it was written for Fly, so rewrite its commands for the AWS hosts during the first tabletop (UNVERIFIED on AWS).

Other playbooks to adapt for AWS: database password compromise, identity token compromise and cross-household read caused by an application bug are sections 10 to 12 of the frozen `docs/reference/runbooks/incident-response.md` (UNVERIFIED on AWS). CERT-In open items there: NTP clock synchronisation and a named point of contact (frozen `:177`, UNVERIFIED on AWS).

Before restoring: ship the restore-ledger outbox (`docs/privacy/restore-ledger.md` step 2). After restoring: re-apply the ledger (`scripts/restore-ledger-reapply.mjs`, `docs/privacy/restore-ledger.md`). That file and script land with task A1 and may not be on `main` yet.

## 5. Notification clocks (FOR LEGAL REVIEW)

Counsel decides whether, when and what to notify. Start the clock when the Incident lead records awareness (T0).

| Step | Target | Done (UTC / IST) | By |
| --- | --- | --- | --- |
| Awareness recorded | T0 | | |
| CERT-In report, if applicable | T0 + 6 hours | | |
| Data Protection Board initial intimation | without delay | | |
| Affected data principal notices | without delay | | |
| Board detailed report | T0 + 72 hours (or longer if the Board allows) | | |
| Processor notices and deletion requests | as needed | | |

Sources: DPDP Act s8(6) and DPDP Rules Rule 7 (Board and data principals); CERT-In directions of 28 April 2022 (6 hours, 180-day log retention within India). Both as read in `docs/reference/runbooks/incident-response.md` section 7. Open points for counsel: whether and from when each provision is in force, the filing channel, whether a breach of sealed data needs reporting, and whether AWS Sydney logs meet the CERT-In log-location reading.

Contact channel for data principals: sealed `adult_users` contact fields. Outbound e-mail is not built: `src/integrations/email/email-provider.js:15-21` refuses every call and no provider is chosen (`docs/privacy/processor-register.md`). The Incident lead must choose a sending route before relying on e-mail notices.

## 6. Templates (DRAFT, FOR LEGAL REVIEW)

Every template is a draft. Counsel approves the final text and channel. Placeholders are in square brackets. Do not send any template unchanged.

### 6.1 Data principal notice

> Subject: [DRAFT] Important information about your CoverSaath data
>
> We are writing to tell you about a security incident that affected some of your information held by CoverSaath.
>
> What happened: on [date] we found that [plain description]. It started on or about [date] and [has been stopped / is being contained].
>
> What information was involved: [categories, for example your name and e-mail address, an insurance document you uploaded]. [State clearly what was not involved.]
>
> What this may mean for you: [likely consequences in plain words].
>
> What we have done: [containment and fixes].
>
> What you can do: [concrete steps, for example be careful with messages that claim to be from your insurer and ask for your policy number; do not share one-time codes].
>
> Questions: contact the Grievance Officer at [PRIVACY_CONTACT value].
>
> [Signature by title]

### 6.2 Data Protection Board initial intimation

> Data Fiduciary: [legal entity name, address]. Contact: [role title, e-mail, phone].
> Breach became known on: [date, time IST].
> Description: [nature], [extent: number of data principals and categories], [timing and location of occurrence], [likely impact].
> Immediate measures: [containment so far].
> A detailed report will follow within the prescribed period.

### 6.3 Processor notice or deletion request

> To [processor security contact]. CoverSaath is investigating an incident that may involve data processed under our account [account or project id]. Please [preserve logs for the period X to Y / revoke key ending ... / delete job references ...] and confirm in writing. Please tell us of any related incident on your side.

## 7. Tabletop checklist

Run with synthetic data before relying on this document, then every six months. Record time to contain and time to a ready-to-send notice.

| Step | Command | Source line | Owner |
| --- | --- | --- | --- |
| Sign in and confirm the project | `aws login --region ap-southeast-2`; `aws sts get-caller-identity` | `docs/reference/runbooks/aws-ec2.md:8-10` | Technical responder |
| Check readiness | `curl -s https://<ip-with-dashes>.sslip.io/api/v1/ready` | `docs/reference/runbooks/aws-ec2.md:60` | Technical responder |
| Read container logs | `ssh coversaath-syd sudo docker logs --tail 5 coversaath-api` | `ops/aws/start.sh:73-75`; `docs/reference/runbooks/aws-ec2.md:105` | Technical responder |
| Find the instance profile association | `aws ec2 describe-iam-instance-profile-associations` | `docs/reference/runbooks/aws-ec2.md:88` | Technical responder |
| Swap the instance profile (dry read of the command, no run) | `aws ec2 replace-iam-instance-profile-association --association-id <id> --iam-instance-profile Name=<profile>` | `docs/reference/runbooks/aws-ec2.md:88` | Technical responder |
| Revoke SSH from an address (dry read) | `aws ec2 revoke-security-group-ingress --group-id <sg> --protocol tcp --port 22 --cidr <ip>/32` | `aws ec2 revoke-security-group-ingress help`; inverse of `docs/reference/runbooks/aws-ec2.md:70` | Technical responder |
| Snapshot evidence (dry read) | `aws ec2 create-snapshot --volume-id <vol> --description incident-<date> --tag-specifications ...` | `aws ec2 create-snapshot help` | Technical responder |
| Stop and start a host (dry read) | `aws ec2 stop-instances --instance-ids <id>`; `aws ec2 start-instances --instance-ids <id>` | `docs/reference/runbooks/aws-ec2.md:68` | Technical responder |
| Rotate a secret and restart | `sudo /opt/coversaath/start.sh` after editing `/etc/coversaath/secrets.env` | `docs/reference/runbooks/aws-ec2.md:32`, `:138` | Technical responder |
| Confirm the last backup ran | `ssh coversaath-syd sudo journalctl -u db-backup.service -n 5` | `docs/reference/runbooks/aws-ec2.md:124` | Technical responder |
| Fill the notification clock and draft templates 6.1 to 6.3 | none | section 5, section 6 | Incident lead with Legal counsel |

## 8. After the incident

1. Keep the evidence snapshot until counsel releases it; delete it afterwards with the AWS CLI (the snapshot holds personal data).
2. Write a short review: timeline, cause, what contained it, what was slow, fixes. No personal data in it.
3. Update `docs/privacy/processor-register.md` if a processor was involved, and this runbook if a step failed.

## 9. Not verified

- The incident-response drill has not been run (UNVERIFIED).
- A zero-permission instance profile for step 1 is not known to exist (UNVERIFIED).
- Whether `ops/alerts.rules.yml` is deployed on either host (UNVERIFIED).
- Counsel has not reviewed any legal statement or template.
