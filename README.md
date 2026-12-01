# CoverSaath

[![CI](https://github.com/rish106-hub/CoverSaath/actions/workflows/ci.yml/badge.svg)](https://github.com/rish106-hub/CoverSaath/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A525-brightgreen)

Live for real users from 2026-11-29. Production runs on AWS only (Sydney, `ap-southeast-2`) and holds real personal data; everything outside the production database (code, logs, tests, fixtures, local databases) stays synthetic.

## 1. What CoverSaath is

CoverSaath is a consent-first health-insurance evidence assistant for Indian households. It helps a household understand what its own policy documents say, with every answer tied to the page it came from.

The journey:

1. The household uploads a policy schedule PDF and the policy terms and conditions (wording) PDF.
2. The backend validates and scans each file, runs OCR (Sarvam), and structures the text into clauses and facts.
3. The documents become one holding, with the schedule and the wording linked to it.
4. The household asks questions in chat. Each answer carries a verbatim quote plus the document and page it came from. When the documents do not say, the answer is "unknown".

Chat works without any model API key: with no provider configured it falls back to deterministic clause search over the household's own documents.

Rules the product keeps:

- Deterministic code decides consent, eligibility, money and release. Model output is only ever `extracted_unverified`, `conflicting` or `unknown`.
- CoverSaath does not recommend buying, switching or renewing a policy, does not predict claim outcomes, and gives no medical or legal advice.
- Consent, privacy and notice wording is a draft. **FOR LEGAL REVIEW.**

## 5. Run locally and test

Requirements: Node 25 or later (CI uses Node 26), npm, and PostgreSQL 17 (with pgvector for the memory tests; CI uses a pinned pgvector image).

```sh
npm ci
cp .env.example .env.local     # set DATABASE_URL, KNOWVIA_BOOTSTRAP_TOKEN (32+ chars), DOCUMENT_ENCRYPTION_KEY_BASE64
npm run db:init                # apply migrations
npm run dev                    # http://127.0.0.1:8787
```

Optional: `npm run worker` runs the job worker alone; `npm run seed:demo` loads a synthetic demo household into a loopback database.

| Command | Use |
| --- | --- |
| `npm run check` | Architecture boundaries, all tests, entry-point check |
| `npm test` | Tests only |
| `npm run eval:safety` | Safety evaluations |
| `node scripts/eval-chat-quality.mjs` | Offline chat-quality eval: 221 questions x 4 variants over a synthetic pack, stub model, no network; fails on any out-of-scope answer, wrong-topic quote or undeclined unknown |
| `npm run eval:chat-paths` | Offline chat path replay: 44 synthetic questions (22 English, 22 Hinglish or mixed) through the real chat service with a stub model; prints the path each question takes (facts, model, not-found, claim-decision decline, contact). Used to measure every chat fix base vs branch |
| `npm run check:architecture` | Import and naming boundaries |
| `node --test tests/<file>.test.mjs` | One test file |
| `git diff --check` | Whitespace |
| `gitleaks git .` | Secret scan of full history |

CI (`.github/workflows/ci.yml`) runs on every pull request. The required `verify` job runs `npm ci`, `npm run check`, `npm run eval:safety` and the chat-quality eval against a pinned pgvector PostgreSQL 17. Alongside it run `hygiene` (whitespace, append-only migrations), `secret-scan` (gitleaks, checksum-pinned), `node25-permissions`, `pr-quality` (PR body sections) and CodeQL. AI review bots do not gate merges.

Tests need `TEST_DATABASE_URL` pointing at a local PostgreSQL 17 ([local-postgres runbook](docs/reference/runbooks/local-postgres.md)). Set `REQUIRE_POSTGRES=1` to fail instead of skipping when it is missing. Tests use local provider stubs and synthetic data; they do not prove live provider behaviour or OCR accuracy.

Legacy `knowvia` names (variables, database values) stay until a compatibility plan exists.

## Chat quality: live findings and the verdict plan (2026-12-02)

Two live production runs on 2026-12-01 (issue #313): 10 fact questions, then 12 real-life case questions (6 English, 6 Hinglish), asked through the app with Playwright while API, web, database and FSS logs were tailed. Full plan: [docs/exec-plans/active/chat-verdict-2026-12-02.md](docs/exec-plans/active/chat-verdict-2026-12-02.md); code red-team: [chat-verdict-2026-12-02-redteam.md](docs/exec-plans/active/chat-verdict-2026-12-02-redteam.md).

Before vs after:

| Area | Before (handoff 2026-12-01) | After the live runs (2026-12-02) | Target |
| --- | --- | --- | --- |
| Upload, scan, OCR, plan match, FSS handoff | Working | 2/2 uploads succeeded, plan matched by UIN, about 10 s | Same |
| Timeouts | 0 (M5, model 3.6 flash) | 0 in 22 questions | 0 |
| Usable answers with a source | 7/15 on the V08 set | Fact questions 5/10; case questions 4/12 | Most case questions answered |
| Answer shape | Fact only ("room rent at actuals") | Same | Verdict first (Yes / No / Depends: check with your insurer), one or two sentences of reason, the page |
| Case questions shaped like "will the claim be paid" | Fixed claim decline | Same (2 prod questions, 4 in the replay) | Coverage verdict, then "The final claim decision is your insurer's." (FOR LEGAL REVIEW) |
| Helpline question | Number shown only with memory-first on (flag off in prod) | "Your documents don't say." | Insurer number shown in English and Hinglish |
| Who is covered | Member table answers only confirmed rows | Generic help line | Members read from the uploaded schedule |
| Search embeddings | Not checked | Off in prod (`embed` provider unavailable) | On, with a re-embed |
| Returning user, same email | Not checked | Opens a new, empty account | Google sign-in or a one-time magic link restores the household |
| Measuring chat paths | No tool | `npm run eval:chat-paths` reproduces every prod failure offline | Every stage measured base vs branch |
| Answer feedback, NPS, usage | Not measured | Not measured | Verdict rate > 80%, fallback < 10%, thumbs-up > 75%, NPS survey, D7 return |

Owner decisions: verdicts describe what the policy says, never the claim outcome; a fact read from the uploaded schedule can back "Yes, as printed on your schedule (page N)" (ADR 0045, with a security re-review of the answer guard); returning users get their household back through Google or a magic link.

Stages: S0 measure (done, PR #374), S1 verdict, S4 helpline and covered members, S2 case questions, S3 retrieval and model failures, S5 metrics, S6 account recovery. Each stage is its own pull request, measured with the replay, then replayed live on production.


## Where things are

- Rules and orientation for people and agents: [AGENTS.md](AGENTS.md)
- Current state, ops, flags, gaps: [docs/STATE.md](docs/STATE.md)
- Roadmap: [docs/PLAN.md](docs/PLAN.md)

## License

[Apache-2.0](LICENSE). The public project name is CoverSaath.
