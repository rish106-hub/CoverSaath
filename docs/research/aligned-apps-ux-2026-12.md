# Aligned apps: UX, onboarding and trust patterns for CoverSaath, December 2026

Scope: research for roadmap sections 3 to 6 (`docs/exec-plans/active/roadmap-2026-12.md`, read from branch `docs/roadmap-2026-12` via `git show`, because the file is not checked out on `main`). Target flow: upload health policy PDF, confirm insurer and plan, confirm family members and declared conditions, review profile, chat with cited answers.

Legal marker: anything about consent, AA consent or sensitive health data below is marked **FOR LEGAL REVIEW**. Nothing here is final consent or privacy wording.

Confidence key: **High** = official help page or primary app page fetched. **Med** = company or vendor page, press, or secondary source. **Low** = forum, teardown, dated press, or search snippet only. **Unverified** = claim not confirmed by any fetched source.

---

## 1. Method and sources

**Method.** Desk research only. No app was installed or used. No paid model call, no code, no commits.

- 23 WebSearch queries (mode `standard`), one per app or topic group.
- 8 WebFetch attempts. 5 returned content: Monzo CameraX story, Sahamati consent workflow (page marked "no longer relevant"), Bank of America Erica FAQ, Acko Policy Analyser (first 100,000 of 319,574 characters), Digit health claim status. 3 failed: Klarna assistant page (404), Oscar Medium post (403), Lemonade blog (403). Those rows use search-snippet text only and are marked Low.
- Search snippets were used where a fetch was blocked or not run. Snippet-only claims are marked Low.
- Blocked or missing: Finvu has no public consent-dashboard source found (unverified). Oscar dependent-add flow: unknown. Digit "claim tracker stages" are not named on the page.
- Scope limit: only public material. No app store reviews were used as evidence except where a row says so.

**Sources (by app; full links in the table).**

| Area | Primary sources used |
| --- | --- |
| Insurance | policybazaar.com help and renewal pages; acko.com policy analyser; godigit.com health claim status; oscar app store listing and Medium post; joinditto.in and Zerodha Z-Connect article; lemonade.com blog and getperspective case study |
| Tax | incometax.gov.in AIS FAQ and ITR-1 Sahaj help; cleartax.in guides; TurboTax help (ttlc.intuit.com) |
| UPI and payments | phonepe.com and cms.phonepe.com help; support.google.com/pay/india; paytm.com blog |
| Cards and banking | cred newsroom and Cashfree case study; getonecard.app; community.jupiter.money; help.revolut.com; monzo.com blog and developer.android.com story |
| Investing | support.zerodha.com; groww.in blog and resources PDF |
| Account aggregator | developer.sahamati.org.in (dated page); microsave.net Sahamati deck; developer.moneyone.in; support.onemoney.in; cms.phonepe.com AA help |
| AI assistants | web.meetcleo.com; klarna.com (snippet); info.bankofamerica.com Erica FAQ; American Banker (snippet) |

---

## 2. Per-app table

Columns: app, journey, steps (what the user does), auto-filled vs user-confirmed, notable pattern, link, confidence.

| # | App | Journey | Steps | Auto vs confirm | Notable pattern | Link | Conf. |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | PolicyBazaar | Buy and manage health policy | Log in with mobile and OTP, pick policy, "View or Download Policy" to PDF. Renewal: "Renew Your Policy" then "Health Renewal" | Policy issued and emailed after purchase; user downloads | Document is retrieved by the user on demand; policy copy is the source of truth | https://www.policybazaar.com/health-insurance/articles/how-to-download-health-insurance-copy-from-policybazaar/ ; https://www.policybazaar.com/health-insurance/renewal | High (help page), Med (renewal copy) |
| 2 | Acko | Existing-policy analysis | Upload or enter details of an existing health policy from any Indian insurer; get a "policy analysis" report with sections on reading the analysis and a policy score | User uploads; the rest not shown on the fetched text | Closest public analogue to "upload your PDF, get explained reasoning". Claims "unbiased" analysis (marketing) | https://acko.com/health-insurance/policy-analyser/ | Med |
| 3 | Ditto | Advice and claims intermediary | Advisor-led. Team handles documents, follows insurer, escalates to grievance and ombudsman if needed | Human-led; no automated onboarding found | Human intermediary is the trust signal. AI claims agent: not found (unverified) | https://joinditto.in/about-us/ ; https://zerodha.com/z-connect/rainmatter/ditto-the-fintech-trying-to-be-human | Low |
| 4 | Digit | Health claim status | Claim section lists all claims on active policies; tap a claim for status and timeline. If missing: enter policy or claim number, insured name, DOB, admission date | User enters identifiers; app shows status | Status ladder with a clear "Action pending" meaning "submit the required documents"; per-status meanings; notifications on approval | https://www.godigit.com/health-insurance/check-health-claim-status-on-digit-app | High (vendor help page fetched) |
| 5 | Lemonade | Quote and claims chat (US) | Maya: adaptive chat for quote (vendor case study). Jim: claims chat in app; rule-based decisions; human takes over claims that can't be instantly paid | Chat collects answers; Jim checks policy conditions (claimed) | Chatbot as the front door for claims with explicit human escalation. Speed claims ("settled in two seconds") are company or press claims | https://www.lemonade.com/blog/secret-behind-lemonades-instant-insurance/ (403 on fetch); https://getperspective.ai/blog/lemonade-case-study-conversational-ai-insurance | Low (blog blocked; vendor case study) |
| 6 | Oscar | Member onboarding (US) | Account created in app; onboarding checklist for pre-coverage members; ID card in app and wallet; plan details, deductible, claims, PCP choice | Checklist-driven; detail not fetched | Checklist with a small set of "important actions" after account creation. Dependent-add flow: unknown | https://apps.apple.com/in/app/oscar-health/id781584599 ; https://medium.com/oscar-tech/our-new-and-improved-open-enrollment-digital-onboarding-experience-53c274913ea1 (403) | Low |
| 7 | ClearTax | ITR filing with Form 16 | Start filing, "Upload Form 16" (salaried), auto-computes income, exemptions, deductions; review and edit; "Upload another Form-16" for second employer; or skip to manual entry; "Continue to e-file" | Auto-filled from Form 16, user reviews and edits | Upload-first with a manual fallback that is never blocked; multi-document add | https://cleartax.in/guide/guide-to-uploading ; https://cleartax.in/s/e-filing-with-multiple-form-16 | Med (vendor help) |
| 8 | India IT e-filing (pre-filled ITR) | Pre-filled return from AIS | Pre-filled sections from AIS data (employers, banks, MFs, depositories). Review each section, edit, add missing items, click Confirm at the end of each section. Feedback on wrong entries via portal | Auto from reporting entities; user confirms per section | Per-section Confirm; the pre-fill is treated as a draft; data source named (AIS) | https://www.incometax.gov.in/iec/foportal/ais-faq?mobile-app=1 ; https://www.incometax.gov.in/iec/foportal/help/how-to-file-itr1-form-sahaj?mobile-app=1 | High (official pages seen in search, AIS FAQ and Sahaj help); Med for "Confirm per section" (from search snippet of the Sahaj help) |
| 9 | TurboTax | Tax return with W-2 import | Import W-2; review each W-2 (Wages & Income, Edit/Add, Edit beside each W-2); delete duplicates; check Box 12 codes against worksheets; add missing fields by hand or re-upload | Auto-import, user reviews line by line | Vendor states imports can be wrong or lose data and that review is always needed; prior-year import often closes after the season | https://ttlc.intuit.com/turbotax-support/en-us/help-article/amend-tax-return/check-2025-tax-return-missing-w-2-data ; https://ttlc.intuit.com/turbotax-support/en-us/help-article/amend-tax-return/check-2024-tax-return-confirm-information-box-12-w/L9eQXaAIQ_US_en_US | High (help pages), Low (community reports) |
| 10 | PhonePe | Bank account link and UPI | Add bank: last 6 digits of debit card and expiry; OTP sets UPI PIN. Failed: "Failed, you can make the payment again", refund if debited. Pending: wait up to 48 h, do not retry, check History | Card details typed; OTP; statuses from bank | Explicit "do not retry while pending" guidance; status history; 48 h stated bound | https://www.phonepe.com/how-to-pay/add-bank-account/ ; https://cms.phonepe.com/en/myhelp/have-issue-transaction/issues-pending-payments/what-do-i-do-if-my-upi-payment-pending | High (help), Med (status copy) |
| 11 | Google Pay | UPI bank account setup | Check bank supports UPI; grant SMS permission (verification SMS from the phone, on the bank's registered SIM); for some banks, OTP within 30 s then ATM PIN and card expiry; set UPI PIN (debit card, or Aadhaar where allowed); lockout after 3 wrong PINs | Phone SMS is automatic; user grants permission and enters PIN | Permission explained before the SMS; named fallback per bank; error page "No bank account found" with fixes | https://support.google.com/pay/india/answer/14208881 ; https://support.google.com/pay/india/answer/9091045 ; https://support.google.com/pay/india/answer/13268075 | High (support pages) |
| 12 | Paytm | Bank linking for UPI | SMS verification from the phone, often silent (background); bank details fetched after verification | Auto from SMS; user waits | Distinct error copy: "SMS verification failed", "Could not verify account", "SMS delivery failed" | https://paytm.com/blog/payments/upi/network-glitches-sms-verification-get-bank/ ; https://paytm.com/blog/banking/decoding-sms-verification-error-messages-adding/ | Med (blog), no progress-screen source found |
| 13 | CRED | Card linking, statements, bill payment | 2018 press: card details checked against RBI records, Re 1 credit to confirm. Growth teardown: step-by-step form with help text, no progress indicator; eligibility gate (score 750+ in 2018 review). Recent: select all generated bills, pay in one transaction; notify on bill generated, before and after payment | User enters; app matches bank records | Multi-bill selection with notifications at three points. Teardown flags missing progress indicator | https://newsroom.cred.club/cred-adds-multibill-payment-and-autopay-to-simplify-credit-card-bill-payments/ ; https://www.cashfree.com/case-study/cred-revolutionizes-credit-card-repayment-by-automating-credit-card-settlement/ ; https://growthx.club/proof-of-work/fintech/cred/onboarding-project-----cred\|666d312d7ef6d393e6e57635 | Med (company), Low (2018 press, teardown). Statement auto-fill: unverified |
| 14 | OneCard | Credit card application | Older flow: OneScore app pulls score and report, offer generated, then OneCard app. Current: apply from OneCard app; eligibility page; claims offer in under 5 min (2021 blog). "No documentation required" (company) | Score-based offer; little user entry (company claim) | Offer-first: eligibility decided before the form | https://www.getonecard.app/eligibilty/ ; https://getonecard.app/blog/get-onecard-credit-card-faster/ (2021) | Low (dated, promotional) |
| 15 | Jupiter | Savings account and V-KYC | Mobile OTP; Aadhaar OTP; PAN; video KYC call with physical Aadhaar and PAN at hand; funds via UPI or net banking. Third-party blogs claim 3 to 10 minutes | User enters; video call | Video KYC is the pain point: forum users report repeated failure (one reported about 20 attempts) | https://community.jupiter.money/t/video-kyc-process/8334?page=5 ; https://community.jupiter.money/t/problem-facing-on-completing-vedio-kyc/46748 | Low (forum; blog times unverified) |
| 16 | Revolut | Identity verification | Help pages: selfie in-app on current version; document must match, unexpired, readable; pending check ends with email and in-app notification, "up to 1 business day, sometimes up to 7"; requests for proof come by email, push and home banner | Automatic check; user uploads | Stated time range; multi-channel notice; help page lists exact capture rules | https://help.revolut.com/help/profile-and-plan/profile-plan/verifying-identity/im-unable-to-verify-my-identity/ ; https://help.revolut.com/help/sign-up/how-do-i-upload-a-selfie/ | High (help pages), Low (community "stuck for two days") |
| 17 | Monzo | Account signup and ID | Photo of ID, then recorded selfie video repeating a phrase. Up front: warning that photo ID is needed. KYC blocks visually separated (analysis). Monzo story: capture crashes caused 25% drop-off; after CameraX move, drop-off about 5% (Monzo-stated) | User captures; system checks | Capture reliability fixed to cut drop-off; warn before the step; explain each step | https://developer.android.com/stories/apps/monzo-camerax ; https://monzo.com/blog/making-identity-verification-more-accessible ; https://craftinnovations.global/wp-content/uploads/2025/10/ux-ebook-monzo-oboarding-analysis.pdf | High (Google-hosted story), Med (Monzo copy), Low (UX ebook) |
| 18 | Zerodha | Account opening | Mobile OTP; personal details; bank linking via UPI or manual; documents; digital signing with Aadhaar OTP and DigiLocker PIN; video IPV recorded with timestamp, IP and location; bank proof: cancelled cheque, statement or passbook | Auto via DigiLocker sign-in (no Aadhaar number shared); bank proof user-provided | Consent and identity proof explained in plain steps; checks stated; no DigiLocker auto-fill of form fields found (unverified) | https://support.zerodha.com/category/account-opening/resident-individual/ri-online/articles/how-do-i-open-an-account-online ; https://support.zerodha.com/category/account-opening/resident-individual/ri-online/articles/what-documents-do-i-need-to-open-an-account | High (support pages) |
| 19 | Groww | Demat and account opening | Mobile OTP; PAN and personal details; bank IFSC and account, verified; photo, PAN and ID documents, or Aadhaar e-KYC; e-sign with Aadhaar OTP. Minors: guardian e-signs; 2 to 3 business days | Mixed: DigiLocker and Aadhaar e-KYC reduce uploads | Aadhaar e-KYC as the short path, documents as fallback. Sources differ on step order (third-party guides) | https://groww.in/blog/digilocker-and-esign-a-boon-for-indian-fintech ; https://resources.groww.in/wp-assets/documents/onboarding-process.pdf (snippet) | Med (Groww blog), Low (third-party guides) |
| 20 | Sahamati (AA ecosystem) | Consent framework | FIU sends consent request; AA shows details in its app or portal; user approves or denies; consent artefact with scope, purpose and validity; AA shares artefact with FIU and FIP; revoke via /Consent/revoke. Journey stages in 2025 deck: request, AA registration, discovery and linking, data fetch, informed consent, consent fulfilled | Consent shown by a separate, named authority app | Consent as a stored artefact with a state (pending, granted, revoked). Page marked "no longer relevant" | https://developer.sahamati.org.in/no-longer-relevent/buildaathon-2024/network-scenarios/consent-workflow ; https://www.microsave.net/wp-content/uploads/2025/09/Microsave-and-Sahamati-workshop-__-AA-Ecosystem-Overview-Sahamati-.pptx.pdf (snippet) | Med (dated doc). **FOR LEGAL REVIEW** for any consent wording |
| 21 | Finvu | AA consent dashboard | No Finvu-specific consent or revoke source found | unknown | unknown | none found (searched; unverified) | unknown |
| 22 | OneMoney | AA consent management | Users view, approve, reject, pause, resume and revoke consent requests inside the OneMoney platform | User-controlled | Pause and resume separate from revoke | https://support.onemoney.in/support/solutions ; https://developer.moneyone.in/guides/features/consent-management | Med (support page), Low (developer guide, snippet) |
| 23 | Cleo | Chat budgeting | Connect bank; transactions grouped by merchant then category; user asks plain-English questions; budgets per category; Cleo 3.0 multi-step tools (vendor claim); free tier and paid tiers | Auto categorisation; user asks | Plain-English questions over the user's own data; category budgets; category correction flow: unverified | https://web.meetcleo.com/blog/Introducing-cleo-3-0 ; https://financebuzz.com/cleo-review | Med (vendor), Low (review) |
| 24 | Klarna | Customer service and personal assistant | Customer assistant (2024, company-stated: 2.3 million chats, two-thirds of service chats). Newer personal assistant: waitlist, joins with Klarna account, chat in app, WhatsApp or iMessage; drafts emails for user approval; "users keep control of final decisions" | User approves drafts | Draft-then-approve for actions; waitlist staging | https://klarna.com/klarna-assistant (404 on fetch; snippet only) ; https://www.klarna.com/international/press/klarna-ai-assistant-handles-two-thirds-of-customer-service-chats-in-its-first-month/ | Low (snippet, company claims) |
| 25 | Erica (Bank of America) | Banking assistant | Erica maps the question to a predefined answer; "does not use generative AI or large language models" (FAQ); English only; app only; "does not provide investment advice"; hands off to specialist by phone or chat; feedback button for wrong answers. July 2026 press release: generative AI work on EricaAssist (headline only read) | User types or taps | Closed answer set plus handoff to a person; no citation of sources in the FAQ | https://info.bankofamerica.com/en/digital-banking/erica?faq=5 ; https://www.americanbanker.com/news/how-bank-of-americas-erica-does-the-work-of-11-000-people (snippet: "more than 700 responses"); https://newsroom.bankofamerica.com/content/newsroom/press-releases/2026/07/bank-of-america-enhances-ericaassist-with-generative-ai-to-help-.html (headline only) | High (FAQ fetched), Med (American Banker snippet). **Conflict**: FAQ says no LLM; July 2026 release mentions generative AI work. Unverified which applies to the live assistant |

Notes on the table:
- Row 8 "Confirm per section" is supported by a search snippet of the official Sahaj help page; the full page was not fetched.
- Rows 9, 15, 16 and 19 mix official pages with forum or third-party sources. The forum evidence is labelled Low.
- Erica is the only app here whose FAQ states the answer method. No app found publicly cites sources for each answer in chat (see section 4).

---

## 3. Cross-app patterns (22)

| # | Pattern | Who | Why it works | Source | Confidence |
| --- | --- | --- | --- | --- | --- |
| P1 | Pre-fill from an official or source document, and name the source on each value | ITR (AIS), ClearTax (Form 16) | Person checks instead of retyping; the source makes the check quick | https://www.incometax.gov.in/iec/foportal/ais-faq?mobile-app=1 ; https://cleartax.in/guide/guide-to-uploading | High |
| P2 | Confirm per section, not one "confirm all" | ITR pre-filled return | Each block gets a real decision; errors surface where they sit | https://www.incometax.gov.in/iec/foportal/help/how-to-file-itr1-form-sahaj?mobile-app=1 (snippet for "Confirm" per section) | Med |
| P3 | Treat the pre-fill as a draft and say so | ITR, TurboTax ("you should always review what was imported") | Calibrates trust; vendor disclaims imports | https://ttlc.intuit.com/turbotax-support/en-us/help-article/amend-tax-return/check-2025-tax-return-missing-w-2-data | High |
| P4 | Upload-first with a manual path that never blocks | ClearTax (skip Form 16, "Continue to e-file") | Person with no document still finishes; document is a shortcut, not a gate | https://cleartax.in/guide/guide-to-uploading | Med |
| P5 | Add another source without restarting | ClearTax ("Upload another Form-16"), TurboTax (add or re-upload one W-2) | Multi-source (multi-policy later) is one more tap | https://cleartax.in/s/e-filing-with-multiple-form-16 ; https://ttlc.intuit.com/turbotax-support/en-us/help-article/amend-tax-return/check-2025-tax-return-missing-w-2-data | Med |
| P6 | Duplicate and missing-data check as an explicit review step | TurboTax (delete duplicates, check Box 12 codes) | Import errors are found by the person before they count | https://ttlc.intuit.com/turbotax-support/en-us/help-article/amend-tax-return/check-2024-tax-return-confirm-information-box-12-w/L9eQXaAIQ_US_en_US | High |
| P7 | Explain the permission before the system reads a text message or data | Google Pay (SMS permission, dual-SIM note) | Permission is the trust moment; avoids silent failure | https://support.google.com/pay/india/answer/14208881 | High |
| P8 | Named fallback for a failed step, per bank or per case | Google Pay (OTP route for SBI, HDFC, ICICI, PNB, BoB) | Person knows the next move without support | https://support.google.com/pay/india/answer/14208881 | High |
| P9 | Distinct failure copy, not one generic error | Paytm ("SMS verification failed", "SMS delivery failed", "Could not verify account"), Digit claim statuses | Each failure has its own fix | https://paytm.com/blog/banking/decoding-sms-verification-error-messages-adding/ ; https://www.godigit.com/health-insurance/check-health-claim-status-on-digit-app | High (Digit), Med (Paytm) |
| P10 | A status ladder with an "action pending" state that tells the person what to do | Digit (Under review, IR pending, Action pending, Approved, Settled, Closed, Declined) | Person knows whether the wait is theirs or the insurer's | https://www.godigit.com/health-insurance/check-health-claim-status-on-digit-app | High |
| P11 | Do not retry while pending; show history | PhonePe (48 h bank update, check History) | Stops duplicate debits and repeat clicks | https://cms.phonepe.com/en/myhelp/have-issue-transaction/issues-pending-payments/what-do-i-do-if-my-upi-payment-pending | High |
| P12 | Stated time range for a wait, with a channel for the notice | Revolut ("up to 1 business day, sometimes up to 7"; email, push and home banner) | Sets expectations; reduces repeat checks | https://help.revolut.com/help/profile-and-plan/profile-plan/verifying-identity/im-unable-to-verify-my-identity/ | High (page), Low (times vary by region) |
| P13 | Show the next human action with exact rules before a capture (photo, selfie, document) | Revolut (in-app selfie, unexpired, readable, must match), Monzo (warn that ID is needed up front) | Fewer failed captures; less drop-off | https://help.revolut.com/help/sign-up/how-do-i-upload-a-selfie/ ; https://developer.android.com/stories/apps/monzo-camerax | High |
| P14 | Fix capture reliability first; it is a drop-off lever | Monzo (25% drop-off at capture, about 5% after CameraX; company-stated) | Biggest single funnel cost was device capture, not copy | https://developer.android.com/stories/apps/monzo-camerax | Med (company-stated numbers) |
| P15 | Video or identity step with timestamp, IP and location; say why | Zerodha (video IPV with timestamp, IP, location) | Explains the check's purpose; supports later audit | https://support.zerodha.com/category/account-opening/resident-individual/ri-online/articles/how-do-i-open-an-account-online | High (help), Med (purpose inferred from help text) |
| P16 | Consent shown by a separate, named authority with approve, deny, pause, revoke | Sahamati AA flow; OneMoney (pause and resume separate from revoke) | Consent is visible, reversible, and not hidden in the product | https://developer.sahamati.org.in/no-longer-relevent/buildaathon-2024/network-scenarios/consent-workflow ; https://support.onemoney.in/support/solutions | Med. **FOR LEGAL REVIEW** |
| P17 | Consent as a stored artefact with scope, purpose and validity | Sahamati (consent artefact, /accept, /revoke) | A clear state machine (pending, granted, revoked) that code can check | https://developer.sahamati.org.in/no-longer-relevent/buildaathon-2024/network-scenarios/consent-workflow | Med (dated page). **FOR LEGAL REVIEW** |
| P18 | Answer from a closed, pre-written set; never generate free text for a fact | Erica (predefined set; "does not use generative AI" per FAQ; American Banker: "more than 700 responses") | Same question gives the same answer; errors are bounded | https://info.bankofamerica.com/en/digital-banking/erica?faq=5 ; https://www.americanbanker.com/news/how-bank-of-americas-erica-does-the-work-of-11-000-people | High (FAQ), Med (press) |
| P19 | A clear handoff to a person when the assistant cannot answer | Erica (phone or chat with specialist), Lemonade (human takes over claims not instantly payable), Revolut (in-app chat for failed verification, community reply) | A visible exit keeps trust when automation stops | https://info.bankofamerica.com/en/digital-banking/erica?faq=5 ; https://www.lemonade.com/blog/secret-behind-lemonades-instant-insurance/ (403; snippet) | High (Erica), Low (Lemonade) |
| P20 | Draft-then-approve for any action the assistant takes | Klarna personal assistant (drafts replies; user approves; "users keep control of final decisions") | Automation grows while the person keeps the final say | https://www.klarna.com/international/press/klarna-ai-assistant-handles-two-thirds-of-customer-service-chats-in-its-first-month/ (snippet) | Low (company claim) |
| P21 | Show the work the system did, by name, as a list | Acko Policy Analyser ("How to read your policy analysis", "What does your policy score mean"), Cleo (categories, budgets) | Person can see reasoning; matches owner's "see the work" insight | https://acko.com/health-insurance/policy-analyser/ ; https://web.meetcleo.com/blog/Introducing-cleo-3-0 | Med |
| P22 | Multi-bill or multi-item select then one action, with notices at each stage | CRED (select generated bills, one payment; notify at generated, before and after payment) | Batching reduces repeat work; notices remove "did it go through?" | https://newsroom.cred.club/cred-adds-multibill-payment-and-autopay-to-simplify-credit-card-bill-payments/ | Med (company) |

Also seen, not counted: Groww's Aadhaar e-KYC as short path with documents as fallback (Med); Zerodha Aadhaar-based DigiLocker sign-in without sharing the Aadhaar number (High; help page).

---

## 4. Anti-patterns

| # | Anti-pattern | Who | Evidence | Source | Conf. |
| --- | --- | --- | --- | --- | --- |
| A1 | Silent data loss on import, with no per-field check | TurboTax (blank fields after import; "import services may have incorrect data") | Vendor help and forum reports | https://ttlc.intuit.com/turbotax-support/en-us/help-article/amend-tax-return/check-2025-tax-return-missing-w-2-data | High (vendor), Low (forum) |
| A2 | Prior-year source disappears after a season | TurboTax (import often closes after filing season) | Vendor community statement | https://ttlc.intuit.com/community/get-your-taxes-done-using-turbotax-6/import-w-2-380730 (snippet) | Low |
| A3 | Repeat-retry on a pending payment | Generic risk on UPI apps; PhonePe tells users not to retry | PhonePe help | https://cms.phonepe.com/en/myhelp/have-issue-transaction/issues-pending-payments/what-do-i-do-if-my-upi-payment-pending | High |
| A4 | Video step that fails with no clear next move | Jupiter V-KYC (forum reports of repeated failures) | Forum, not official | https://community.jupiter.money/t/problem-facing-on-completing-vedio-kyc/46748 | Low |
| A5 | Pending check with no reply from support | Revolut community: "processing for two days", chat unresponsive | Community report | https://help.revolut.com/help/profile-and-plan/profile-plan/verifying-identity/im-unable-to-verify-my-identity/ (help) ; community thread (snippet, link: https://community.revolut.com/t/issue-during-verification-step/21702) | Low |
| A6 | No progress indicator on a multi-step form | CRED (teardown critique) | Teardown | https://growthx.club/proof-of-work/fintech/cred/onboarding-project-----cred\|666d312d7ef6d393e6e57635 | Low |
| A7 | Document locked to the app, no export | Acko (App Store reviewer; developer reply: documents only in app) | App store review (snippet) | https://apps.apple.com/in/app/acko-insurance/id1621244359 | Low |
| A8 | Status hidden or delayed with no reason | Digit ("claim may not appear on the app or may face a delay") | Vendor help | https://www.godigit.com/health-insurance/check-health-claim-status-on-digit-app | Med |
| A9 | Two channels that give different status | Digit (app vs WhatsApp status steps in aggregator pages, conflicting) | Third-party pages | https://www.policybazaar.com/insurance-companies/digit-health-insurance/claim-status (snippet) | Low (unverified which is current) |
| A10 | Eligibility gate shown only after the person has invested time | CRED (score gate, 2018 review), OneCard (score pull before the app) | Dated press and company pages | https://www.getonecard.app/eligibilty/ ; https://yourstory.com/2018/12/app-friday-kunal-shah-cred (snippet) | Low |
| A11 | Assistant answers outside its data with no decline | Generic LLM assistants (not tested here) | No app evidence; not measured | unverified | unknown |
| A12 | Mixed signals on AI: "no generative AI" in FAQ and a generative AI press release for the same product | Erica | FAQ vs July 2026 release | https://info.bankofamerica.com/en/digital-banking/erica?faq=5 ; https://newsroom.bankofamerica.com/content/newsroom/press-releases/2026/07/bank-of-america-enhances-ericaassist-with-generative-ai-to-help-.html | Med |

---

## 5. Mapping to roadmap stages (one recommendation per step)

Roadmap steps are from `roadmap-2026-12.md` section 7.2. Each recommendation names the borrowed pattern (P-number from section 3, or A-number to avoid).

### RM2 Setup backend

| Step | Recommendation | Borrowed pattern | Note |
| --- | --- | --- | --- |
| RM2.1 Confirm card with UIN and logo | Show the insurer and plan with the UIN printed on the policy, and say which source the UIN came from ("from your PDF, page N"). | P1 (source named per value) | Public registry fields only, as the roadmap already says. |
| RM2.2 Two job rows | Use closed job states (queued, running, done, failed, off) and map each to a plain label; a "failed" state gets its own copy. | P9, P10 | Keep the wording job non-blocking, as planned. |
| RM2.3 Age band per member | Store and show the band, not the date of birth; show the source page per member. | P1 | Matches the roadmap rule that a DOB is never stored. |
| RM2.4 Setup v2 steps | Keep the declared step as a per-card confirm (not one "confirm all"); keep the optional undeclared step skippable, with a single "Skip" as the primary button. | P2, P3 | Skip-first is an inference from ITR and TurboTax per-item review; no app found with optional-declaration step (unverified). **FOR LEGAL REVIEW** for the wording of the optional step. |
| RM2.5 Profile DTO | Return a status and a source for each profile fact, plus "Not found in your policy" as a state, not an error. | P9 | Matches roadmap screen 6 failure state. |

### RM3 App setup screens

| Step | Recommendation | Borrowed pattern | Note |
| --- | --- | --- | --- |
| RM3.2 Screen 1 (upload) | Show the permission and what is read before the upload (a one-line statement on what the PDF is used for), and give a named fix for each failure code. | P7, P8, P13 | Consent copy **FOR LEGAL REVIEW**. |
| RM3.2 Screen 2 (two jobs) | Two rows with real states; a "Still reading" row must not block the person beyond the reading job. Give a stated time range for the reading job, not a fixed promise. | P12, P10 | Use "up to" wording only after RM0.5 measures it. |
| RM3.2 Screen 3 (people) | Per member card: relation chip with the read value preselected and "page N" shown; "Not on this policy" and "Add a person" as a second line. Never a single "confirm all". | P1, P2, P5 | Based on ITR per-section confirm and TurboTax per-item review. |
| RM3.2 Screen 4 and 5 (conditions) | Per-card chips, each tagged "read from your policy, page N". The optional step is one tap to skip. Do not show it as advice. | P2, P21 | Health data is sensitive. **FOR LEGAL REVIEW**. |
| RM3.2 Screen 6 (ready) | Show the policy facts as a list with an edit link per line, and a "Looks right" button, as the roadmap plans. Show the source of each line. | P21, P3 | Draft framing as in ITR. |
| RM3.2 Screen 7 (profile sheet) | Keep the sheet read-only by default; "Add more details" as a separate page. | P3 | No new store. |
| RM3.3 Timing | Measure per-card taps and seconds on mock first (as planned). Do not show a time promise to users until RM0.5 has numbers. | P12 (principle only) | Matches roadmap rule 7 on waiting. |

### RM4 App chat UI

| Step | Recommendation | Borrowed pattern | Note |
| --- | --- | --- | --- |
| RM4.1 Stage events | Stage labels that name what ran ("Checked your schedule, page 2") and a visible handoff path when a model answer fails. | P19, P21 | Stage ids only, no text, as planned. |
| RM4.2 Source chips and PDF panel | Keep the source chip next to each answer, with page and quote. No app in this research shows per-answer citations publicly, so this is a design choice, not a borrowed pattern. | None found (Erica FAQ names no sources) | Flag as unverified in the owner's own tests. |
| RM4.3 Paced answers | Keep the pacing as a single setting; never pad with steps that did not run. Use the status label for waiting (P10 idea) rather than a spinner alone. | P10 | Timing claims stay hypotheses until measured. |
| RM4.4 Suggested chips | Show only chips that have an answer (as planned). Use the closed-set idea (P18) and a "Ask someone" handoff (P19) when the answer is not in the set. | P18, P19 | Erica's predefined answers are the nearest public model. |

### RM5 Question bank

| Step | Recommendation | Borrowed pattern | Note |
| --- | --- | --- | --- |
| RM5.1 Paraphrase set | Add a must-not-match set (things that look like a bank question but are a decline or a personal question). | P18 (closed set; Erica maps to predefined answers) | Consistent with the roadmap's every-word rule. |
| RM5.2 About 150 entries | Group entries by the closed topic list (claims, room rent, restoration, renewal, portability, definitions, PED), the way Erica groups by intent. | P18 | Erica's "more than 700 responses" is a press figure, not a spec. |
| RM5.3 bank_id on the cheap call | Keep a closed enum and a code check; a bad id goes to the full answer path with a visible handoff. | P18, P19 | Model cannot invent an answer. |
| RM5.4 Flag on | Owner go only, as the roadmap says. No public app data supports a threshold; use the roadmap's own precision gate. | P18 | No app-based number used. |

---

## 6. Architecture notes (public, with confidence)

**Async PDF parse.** No public architecture note for any app in this list describes its parse queue. Unknown. The closest public signals are UI-side: a status ladder (Digit), per-stage copy (Paytm), and a stated time range (Revolut). The roadmap's `reading` and `wording` job states (RM2.2) match those signals; no app is proof of the backend design.

**Insurer wording fetch.** No public source found for any app. Unverified. The analogue is Digit's "IR pending" state: a separate status for a step that is waiting on a third party. Keep wording non-blocking, as the roadmap plans.

**Progress events.** Public evidence is UI-level only: Digit timeline and status labels; PhonePe history with a 48 h bank bound; Revolut email, push and in-app notice. No app here publishes a server event schema. Use closed stage ids (RM4.1) and do not treat app UI as an API contract.

**Consent as state.** The Sahamati consent flow describes a consent artefact with status (pending, granted, revoked), scope, purpose and validity, plus /Consent/accept and /Consent/revoke endpoints. The page is marked "no longer relevant", so use it as a state model, not as a spec. **FOR LEGAL REVIEW** before any consent wording or retention promise.

**Capture reliability.** Monzo moved to a single capture library (CameraX) and reports crash and flash issues fixed; drop-off dropped from 25% to about 5% (company-stated). Check any capture or upload component on the target devices before measuring funnel steps.

**Document parse by the consumer side.** Acko's policy analyser says a user "can upload your document" (fetched text). Upload handling, storage and parse are not described. Unknown.

**Assistant architecture.** Erica: predefined answer set selected by intent; FAQ says it does not use generative AI (July 2026 release mentions generative AI work; unverified which is live). Klarna's 2024 customer assistant is described as built on OpenAI (company blog page on openai.com appeared in search results; not fetched, unverified). Lemonade's Jim: rule-based decisions with human handoff (press quote, Low).

---

## 7. Open questions

1. Finvu consent dashboard: is there a public Finvu developer or user doc? Not found. Needed before any AA-style consent copy for CoverSaath. **FOR LEGAL REVIEW** on any AA claim.
2. Does the live Erica answer path use generative AI? The FAQ and the July 2026 release disagree. Ask the owner which public statement to rely on; do not cite Erica as "no LLM" until checked.
3. Oscar and Lemonade onboarding details: Medium and blog pages returned 403. Do we need a second source, or is the snippet enough for an RM3 pattern?
4. Pause versus revoke for AA-style consent: the roadmap has no pause state. Should the setup include pause (as OneMoney and PhonePe do) or revoke only? **FOR LEGAL REVIEW**.
5. Optional undeclared-conditions step (screen 5): no app here shows a comparable step. Is the owner comfortable with a skip-first design with no external precedent? Needs user testing (roadmap RM3.3).
6. Measured stage times: RM0.5 has not run. Do we show "up to N seconds" copy in RM3 only after RM0.5, as planned?
7. Source chips for chat answers: no public app found showing per-answer citations in the same way. Do we keep page-and-quote chips as a design choice, and how is that tested with users?

---

## Receipt

Rows: 25 apps in section 2 (21 with content, 1 unknown for Finvu, plus notes). 22 patterns in section 3. 12 anti-patterns (A1-A12) in section 4. 5 mapping blocks in section 5 (RM2, RM3, RM4, RM5). Sections: 1 through 7.

Gaps: Finvu consent dashboard (none found); Oscar dependent-add flow (unknown); Lemonade and Oscar Medium pages blocked (403); Klarna page 404; Paytm progress screen (no source); Jupiter and Revolut community evidence is Low; no public architecture notes for async parsing or event schemas.
