# Restore ledger (erasure survives a backup restore)

Closes DPDP gap B17. FOR LEGAL REVIEW: the wording of any user-facing text derived from this page.

## What it is

When a resource is deleted, the same transaction also writes one row to `erasure_restore_outbox`: a keyed hash
(HMAC-SHA256 with `ERASURE_RESTORE_LEDGER_SALT`) of the resource's own id, the kind, the reason code and a time. Five kinds
are covered: `household`, `consent_grant` (a withdrawn permission), `case`, `member` and `document`. Only the top-level
call writes a row: erasing a household writes one `household` row, not one per case, member or document inside it. A no-op
or refused call (already erased, not found) writes no row. The row has no household column and no text, so it survives the
deletion it records. A host timer (`restore-ledger-ship.timer`, every 5 minutes) uploads each row as
`s3://coversaath-data-659817810072-apse2/erasure-ledger/api/<row id>.json` and deletes it from the database only after the
upload succeeded. After a restore, `scripts/restore-ledger-reapply.mjs` deletes again every restored row whose hashed id is in
the ledger, in this order: household, consent_grant, case, member, document. Each kind is matched and applied before the next,
so a household erasure already covers what it contained.

Each `--apply` re-erasure writes a fresh ledger row for the resource it re-erased (a second run adds none). A dry run counts
against the pre-apply database, so `matched` can exceed the count an `--apply` sees for cases, members and documents under a
matched household (that household's erasure already removed them).

The ledger is off when `ERASURE_RESTORE_LEDGER_SALT` is unset and `ERASURE_RESTORE_LEDGER_REQUIRED` is not `true`: erasure
then works as before and writes no row. When `ERASURE_RESTORE_LEDGER_REQUIRED=true`, the API refuses to start without a salt of
32 or more characters (`RESTORE_LEDGER_SALT_INVALID`); any other value for the flag stops startup (`RESTORE_LEDGER_CONFIG_INVALID`).

## Salt rule

- `ERASURE_RESTORE_LEDGER_SALT`: 32+ characters, `openssl rand -hex 32`, kept in `/etc/coversaath/secrets.env` and in the password manager.
- Separate from `ANALYTICS_DISTINCT_ID_SALT`, so a ledger hash never equals an analytics distinct id.
- Losing the salt means the ledger cannot be matched after a restore. Never rotate it without keeping the old one.
- Set the salt before setting `ERASURE_RESTORE_LEDGER_REQUIRED=true` in `ops/aws/app.env` (a later one-line change).

## IAM statement

Add an inline policy `erasure-ledger-put` to role `coversaath-api-host`: `s3:PutObject` on
`arn:aws:s3:::coversaath-data-659817810072-apse2/erasure-ledger/api/*`. No read, list or delete.

## Install the shipper (API host, from `ops/aws/`)

```sh
scp restore-ledger-ship.sh restore-ledger-ship.service restore-ledger-ship.timer coversaath-syd:/tmp/
ssh coversaath-syd 'sudo mkdir -p /opt/coversaath-backup \
  && sudo install -m 700 /tmp/restore-ledger-ship.sh /opt/coversaath-backup/ \
  && sudo install -m 644 /tmp/restore-ledger-ship.service /tmp/restore-ledger-ship.timer /etc/systemd/system/ \
  && sudo systemctl daemon-reload && sudo systemctl enable --now restore-ledger-ship.timer'
```

The service reuses `/etc/coversaath-backup.env` (DB_CONTAINER, DB_USER, DB_NAME) written by the backup install.
Check: `ssh coversaath-syd systemctl list-timers restore-ledger-ship.timer` and `ssh coversaath-syd sudo journalctl -u restore-ledger-ship.service -n 5`.

## Restore procedure (use this in place of the bare restore in `docs/reference/runbooks/aws-ec2.md`)

1. Stop the API: `sudo docker stop coversaath-api`.
2. If the database still runs: `sudo systemctl start restore-ledger-ship.service`, then confirm
   `sudo docker exec coversaath-db psql -U coversaath -d coversaath_aws -At -c "SELECT count(*) FROM erasure_restore_outbox"` prints 0.
3. Restore the backup with the existing commands in the runbook.
4. On the laptop: `aws s3 sync s3://coversaath-data-659817810072-apse2/erasure-ledger/api/ ./ledger`, then copy `./ledger` to `/tmp/ledger` on the host.
5. Dry run, then apply, inside a one-off container (the dry run prints counts only):
   ```sh
   sudo docker run --rm --network host --env-file /opt/coversaath/app.env --env-file /etc/coversaath/secrets.env \
     -v /tmp/ledger:/ledger:ro <api image> node scripts/restore-ledger-reapply.mjs --ledger /ledger
   sudo docker run --rm --network host --env-file /opt/coversaath/app.env --env-file /etc/coversaath/secrets.env \
     -v /tmp/ledger:/ledger:ro <api image> node scripts/restore-ledger-reapply.mjs --ledger /ledger --apply
   ```
   Output is one JSON line: `entries, rejected, unsupportedKind, matched, erased, alreadyErased, failed, apply`. Exit 1 when `failed` is above 0; fix and re-run (it is safe to repeat).
6. Start the API: `sudo /opt/coversaath/start.sh`.

## Lifecycle check result

The bucket lifecycle rule must expire only `backups/`, not `erasure-ledger/`. Command:
`aws s3api get-bucket-lifecycle-configuration --bucket coversaath-data-659817810072-apse2 --region ap-southeast-2`.
Confirm (a) the 35-day expiry rule is filtered to `backups/`, (b) a `NoncurrentVersionExpiration` exists for `backups/`.

PENDING (owner)

## Not covered

- Documents a malware scan blocked.
- Any other user deletion (places, chat threads).
- The 5-minute ship window: on a total database loss, entries not yet shipped are lost.
