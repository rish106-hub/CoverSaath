# Vendor requests

Status: drafted 2026-12-08 under audit task A3 (B11 for Sarvam; Gnani request from the processor register). Sending is an owner action.

**FOR LEGAL REVIEW.** Both e-mails are drafts. Counsel confirms the wording, the legal entity name and the address to send to before anything is sent. Roles by title, no personal names. Placeholders are in square brackets.

Why these two: the register (`docs/privacy/processor-register.md`) shows `UNVERIFIED` for region, retention, terms and delete path on both. Sarvam receives whole insurance PDFs and has no job-delete call in our adapter (`src/integrations/sarvam/doc-ai-transport.js:204-207`, `cancelJob` returns `not_supported`). Gnani receives raw speech audio (`src/integrations/gnani/voice-provider.js:36`, `src/integrations/gnani/gnani-transport.js:14`).

## 1. Sarvam

Status: NOT SENT (owner)

> To: [Sarvam security or legal contact]
> Subject: [DRAFT] Data processing questions for our Document Intelligence account
>
> Hello,
>
> We use Sarvam Document Intelligence to read insurance policy documents uploaded by our users in India. These documents contain personal and health information. Before we continue, we need the following in writing for account [account or project id]:
>
> 1. Processing region: in which country and cloud region are uploaded files and extracted text processed and stored?
> 2. Retention: how long are uploaded files, intermediate files and outputs kept after a job finishes, and can we set the period?
> 3. Deletion: is there an API or support procedure to delete a job, its input files and its outputs on request? If not, how can we have them deleted when a user withdraws consent, and how fast?
> 4. Data processing agreement: please share your DPA, or confirm which online terms already bind both sides and where we can download them.
> 5. Sub-processors: please share the current list, the regions they operate in, and how you notify customers of changes.
> 6. Use of our data: please confirm that uploaded documents and outputs are not used to train or improve models.
> 7. Incident notice: how and how fast do you notify customers of a security incident that may affect our data, and to which contact?
>
> Please reply to [role title and e-mail].
>
> Thank you,
> [Signature by title]

## 2. Gnani

Status: NOT SENT (owner)

> To: [Gnani security or legal contact]
> Subject: [DRAFT] Data processing questions for our Vachana speech account
>
> Hello,
>
> We use Gnani Vachana speech-to-text (and text-to-speech) so users in India can talk to our health-insurance assistant. The audio can contain names and health details. For account [account or API key id, never the key itself] we need the following in writing:
>
> 1. Region: where is audio processed and stored (country and cloud region), for the endpoint `api.vachana.ai`?
> 2. Retention: how long are submitted audio and transcripts kept, and can we set the period to zero?
> 3. Deletion: how can we have audio and transcripts deleted on request, and how fast?
> 4. Data processing agreement: please share your DPA, or confirm which online terms bind both sides.
> 5. Sub-processors: the current list, their regions and how changes are notified.
> 6. Use of our data: please confirm that audio and transcripts are not used to train or improve models.
> 7. Incident notice: how and how fast you notify customers of a security incident, and to which contact.
>
> Please reply to [role title and e-mail].
>
> Thank you,
> [Signature by title]

## After a reply

Record each answer in `docs/privacy/processor-register.md` (replace the `UNVERIFIED` cells, with the date and where the answer is stored) and open a follow-up for any delete path that does not exist.
