# Privacy operations

Current privacy operations documents. They supersede, for current operations, the frozen files `docs/reference/architecture/processor-register.md` and `docs/reference/runbooks/incident-response.md`, which stay in `docs/reference/` as history (they still describe Supabase and Fly).

| File | What it is |
| --- | --- |
| [processor-register.md](processor-register.md) | Who processes which data, with a source line per fact. `tests/processor-register.test.mjs` fails when a `src/integrations/` directory has no row |
| [incident-response.md](incident-response.md) | AWS personal-data breach runbook: roles, detection, containment commands, notification clocks, templates (FOR LEGAL REVIEW) |
| [vendor-requests.md](vendor-requests.md) | Ready-to-send questions for Sarvam and Gnani (FOR LEGAL REVIEW, not sent) |
| [restore-ledger.md](restore-ledger.md) | Off-database ledger that keeps erased households erased after a backup restore (written by audit task A1; may not be present until A1 merges) |

All legal wording in these files is FOR LEGAL REVIEW and is never final.
