# Documents: upload, admission, blob storage and download

This document describes the F15 document intake boundary, the F16 isolated digital parser, the
F26 OCR/image path and the F85 standalone document AI composition. It covers inert byte storage,
digital page text, email attachments, scanned pages, image inputs, job status and the bounded
vision-fallback policy. Structured extraction and human corrections are F17, the document workbench
UI is F35, and the standalone admitted extraction command is F85.

## Contract

- `POST /api/v1/documents` (operator, CSRF + Origin checked) accepts one
  streamed multipart file in the `file` field, an optional `caseId` field or
  query parameter, and a UUID `Idempotency-Key` header.
- The declared media type must be one of `application/pdf`,
  `message/rfc822`, `text/plain`, `image/png` or `image/jpeg`.
- Maximum file size is 15 MiB (15,728,640 bytes) measured from actual received
  bytes. `Content-Length` is never trusted for admission.
- `GET /api/v1/documents` lists current document versions with bounded cursor
  pagination (default 25, maximum 100).
- `GET /api/v1/documents/:documentId` returns the current version metadata.
- `GET /api/v1/documents/:documentId/content` streams the stored bytes as an
  attachment with `X-Content-Type-Options: nosniff`, a private no-store cache
  header and a restrictive CSP. Only documents in the active sandbox resolve;
  another sandbox's ID is a 404.

Response shape for upload:

```json
{
  "document": {
    "id": "…",
    "documentId": "…",
    "sandboxId": "…",
    "caseId": null,
    "blobHash": "…",
    "mediaType": "text/plain",
    "originalFilename": "supplier-delay.txt",
    "sizeBytes": 734,
    "pageCount": null,
    "sourceEventId": null,
    "status": "uploaded",
    "parserVersion": null,
    "createdAt": "2026-11-27T18:00:00.000Z"
  },
  "jobId": "…",
  "duplicateOf": null
}
```

`duplicateOf` is the earliest document in the same sandbox whose bytes have the
same SHA-256. Identical bytes in a different sandbox are a separate blob and
are not reported as duplicates.

## Admission and validation

1. Bytes stream into `quarantine/<uuid>.part` under `NEXUS_BLOB_ROOT` while a
   SHA-256 is computed and the 15 MiB limit is enforced.
2. Media validation is performed from the stored bytes:
   - `%PDF-` signature for PDF;
   - PNG/JPEG signatures for images;
   - valid UTF-8 without NUL/control characters for text and email, with a
     header section required for `message/rfc822`.
   Content signature, declared media type and known filename extension must
   agree. A mismatch is rejected; nothing is marked extracted or ready.
3. A sanitized display filename is stored (path separators and control
   characters are removed) and the original file path is never used as a
   filesystem path.
4. Finalization moves the quarantine file to
   `blobs/<uuid prefix>/<uuid>` and only then commits the transaction that
   inserts the blob, document, version, pending extraction job, upload
   idempotency record and audit event. If the transaction fails, the just
   finalized file is removed. Duplicate bytes reuse the existing blob row and
   delete the newly finalized file.
5. Blob admission is a database-locked counter; the configured cap is
   `NEXUS_BLOB_ADMISSION_BYTES` (default 5 GiB, maximum 1 TiB). New unique
   bytes above the cap are rejected with `PAYLOAD_TOO_LARGE`. Duplicate bytes
   do not consume additional admission.
6. Document status starts at `uploaded` and an `extraction_jobs` row is
   created in `pending`. F15 never sets `ready`.

Idempotency is scoped to `(sandbox, actor, Idempotency-Key)`. Replaying the
same key with the same document identity returns the original document/job
identity; a changed body returns `IDEMPOTENCY_MISMATCH` (409).

## Storage layout

```
$NEXUS_BLOB_ROOT/
  quarantine/<uuid>.part   temporary, owned by an in-flight upload
  blobs/<first two hex>/<uuid>
```

Filenames on disk are random internal identifiers, never client paths or
display names. The default local root is `.data/blobs` (git-ignored). The
Compose infrastructure declares a private `nexus_blob_data` volume for the
application profile added in F66; the API and worker run with separate
credentials and no public object URL exists.

## Extraction (F16)

The API never parses document bytes. A worker claims a pending `extraction_jobs` row with a
database lease, streams the current version's bytes over the private parser network to the
`document-extractor` service, and validates the returned result before storing it.

- The extractor receives only the bytes, a job-correlation token and the validated media type.
  It has no database, blob-store, model or host mount, runs read-only
  with a capped tmpfs and no egress network, and enforces a per-request timeout in a bounded
  worker thread. The worker re-checks every page, attachment, hash and size; parser output is
  untrusted. The parser is not an antivirus or malware-scanning certification.
- Parser version: `f26-ocr-v1`. Pinned `pdfjs-dist` 6.5.438 extracts digital PDF page
  text and rasterizes low-density pages for OCR; pinned `@napi-rs/canvas` 1.2.1 renders those
  pages, pinned `sharp` 0.35.5 normalizes images and pinned `mailparser` 3.15.0 reads plain text
  and attachments from `.eml`. HTML, remote images, PDF actions/JavaScript, scripts and external
  URLs are never rendered, executed or fetched.
- Limits: 20 pages, 40 megapixels per page, 200,000 characters per page, 5,000 OCR words per
  page, 10 email attachments, 15 MiB per attachment and 120 seconds per job by default.
  `charCount` counts Unicode characters (code points), so text outside the Basic Multilingual
  Plane is valid. Encrypted, malformed, oversized or otherwise invalid documents become
  `rejected` with a typed reason; they are never `ready`.
- A PDF page with fewer than 40 non-whitespace characters is treated as a possible scan: F26
  rasterizes that page and runs OCR on it. If no OCR engine is available it stays `needs_review`
  with `OCR_REQUIRED`; a successful OCR replaces the page text and carries word boxes. PNG/JPEG
  uploads are normalized and OCR'd directly. Text and email pages do not use that density rule:
  they are valid with at least one non-whitespace character, and only whitespace-only content
  becomes `needs_review` (`NO_TEXT`). Text pages are stored in `document_page_texts` as immutable
  `(documentVersionId, page, text, charCount)` rows with a valid page locator.
- Allowed email attachments (PDF, PNG, JPEG, EML, TXT) are stored as new child documents through
  the same blob/document/version/job tables and linked in `document_attachments`. A disallowed
  attachment marks the message `needs_review` (`UNSUPPORTED_ATTACHMENT`) without storing it.
- The parent status becomes `ready` only when actual valid content was extracted: at least one
  page must contain a non-whitespace character, and the worker re-checks this before completing
  the job. A whitespace-only text or email body becomes `needs_review` (`NO_TEXT`) without a
  ready event. In the same transaction the worker writes page text, attachments, the cache row
  and an audit event, and enqueues `nexus.document.ready.v1` in the transactional outbox.
  `needs_review` and `rejected` never emit `document.ready`.
- Every extraction job has at most three attempts. Transport, timeout, process-kill and storage
  failures return the job to `pending` with a bounded delay; a retry after lease expiry reuses
  the same job and cannot duplicate page rows or ready events. A cache row keyed by
  `(sandbox, blob SHA-256, parser version)` reuses an earlier extraction for duplicate bytes
  without calling the parser again.
- Configuration: `NEXUS_EXTRACTOR_URL` (worker target), `NEXUS_EXTRACTOR_TIMEOUT_MS`,
  `NEXUS_EXTRACTOR_MAX_BODY_BYTES`, `NEXUS_EXTRACTOR_CONCURRENCY`, `NEXUS_TESSERACT_BIN`,
  `NEXUS_TESSDATA_DIR`, `NEXUS_TESSERACT_LIB_DIR`, `NEXUS_OCR_LANG`, `NEXUS_OCR_TIMEOUT_MS` and
  `NEXUS_OCR_TOTAL_BUDGET_MS` (extractor limits). The extractor is built by
  `infra/Dockerfile.extractor` and declared with `read_only`, `cap_drop: ALL`, `no-new-privileges`,
  a 512 MiB / 1 CPU bound and only the internal `parser` network.

## Structured extraction and correction (F17)

`DocumentExtractionService` classifies and extracts a ready document through the shared model
gateway. It uses the immutable stored page text, sends only that text (bounded to 16,000
characters) to the classify/extract roles, and validates the result against the closed
`document.extraction.v1` output schema (`packages/contracts/src/ai-outputs.ts`).

- Every field is `{ field, value|null, source|null, status, alternatives?, evidenceId }` with
  `status` in `extracted|corrected|missing|ambiguous`. `source` is an exact
  `{ documentVersionId, page, start, end }` span into `document_page_texts`; the value must match
  the spanned text. A missing page/span, an out-of-range offset or a value not present in the span
  becomes `ambiguous` with a null value, never a guessed value. A value on an `ambiguous` field
  without any source is also moved into `alternatives` and nulled. Any ambiguous financial or date
  field forces `needs_review` (`AMBIGUOUS_FINANCIAL_DATA`) even when the kind does not require it.
- Required fields (supplier/PO for supply, supplier/invoice/currency/net/tax/gross for invoices,
  supplier/delivery-note/PO for delivery notes, customer for customer requests) stay null when
  missing. Missing or ambiguous financial values are not converted to zero. Arithmetic
  (`net + tax = gross`), date validity and contradictory dates are checked deterministically after
  the model output; any failure marks the revision `reviewRequired` and the document
  `needs_review`.
- An extraction revision is immutable: revision 1 is `model`/`extracted`; a human correction
  creates a new `human`/`corrected` revision that supersedes it. Correction rows preserve the
  prior value, new value, actor, reason and timestamp. Optional human-provided spans are validated
  against the stored page text; a human value without a source is allowed only as an explicit
  correction.
- Each sourced field also inserts one immutable `evidence` row (`kind='document_page'`,
  locator page/start/end, content hash and captured facts) so proposals can cite the exact source.
- `GET /api/v1/documents/:documentId/extraction` (viewer) returns the latest and previous
  extraction revisions plus the immutable page text. `GET /api/v1/documents/:documentId/pages`
  returns the current version's page text even when no structured extraction exists, so hostile or
  unprocessed content remains inspectable as inert text.
- `PATCH /api/v1/documents/:documentId/extraction` requires operator role, CSRF, `If-Match` with
  the current revision number and a correction body. A stale revision is 409 `STALE_STATE`.
  Corrections invalidate open proposals citing the old extraction evidence (their evidence from
  the version) and expire the proposal/revision; if an execution derived from that evidence is
  `pending|in_progress|retryable_failure|unknown`, the correction is refused with 409 `CONFLICT`
  and the operator must reconcile first. The new revision, fields, correction rows, document
  status and proposal invalidation commit in one database transaction, so an invalidation failure
  rolls the correction back instead of leaving an approval bound to superseded evidence. Each
  correction row stores the field, prior value, new value, per-field reason, actor and timestamp;
  the request-level reason is stored on the immutable correction revision as `requestReason`.
  Before writing the new revision, the correction marks the prior extraction evidence rows with
  `superseded_at`/`superseded_reason` in the same transaction. Proposal creation and revision
  share-lock every cited evidence row and recheck availability inside their own transaction, so a
  proposal cannot commit against extraction evidence that a concurrent correction superseded;
  such a request is rejected as `ACTION_EVIDENCE_MISSING`.
- Extraction revisions, fields and corrections are append-only rows in
  `document_extraction_revisions`, `document_extraction_fields` and
  `document_extraction_corrections` (migration `0015_document_extraction_revisions.sql`).
  No `document.ready` event is emitted by F17; F20 composes extraction into the supply workflow.

## Failure behavior

- Unsupported media type: 415 `UNSUPPORTED_MEDIA`.
- Signature/extension/UTF-8 mismatch, empty file, bad cursor or limit:
  400 `VALIDATION_FAILED`.
- Over 15 MiB or over the admission cap: 413 `PAYLOAD_TOO_LARGE`.
- Reused idempotency key with a different body: 409 `IDEMPOTENCY_MISMATCH`.
- Missing/unauthorized document: 404 `NOT_FOUND` or 401/403 from the normal
  session and role guard.
- Blob filesystem failure: 503 `DEPENDENCY_UNAVAILABLE`.
- Extractor timeout, refusal, process kill or unavailable parser: the job is retried with a
  bounded delay (at most three attempts) and then becomes `failed` with an audit event. A typed
  parser rejection becomes document status `rejected`; a low-text scan without an available OCR
  engine becomes `needs_review` with `OCR_REQUIRED`; an OCR failure, timeout or low confidence
  becomes `needs_review` with `OCR_FAILED`, `OCR_TIMEOUT`, `NO_TEXT` or `LOW_OCR_CONFIDENCE`. None
  of them emits `document.ready`.

Failed finalization removes only the upload's own temporary or just-created
blob file. No retention or bulk deletion is implemented in F15; F57 owns
reference-safe cleanup.

## OCR, image inputs and bounded vision fallback (F26)

The extractor now handles scanned PDF pages and PNG/JPEG uploads. The parser version is
`f26-ocr-v1`, so a cached F16 digital extraction is not reused for the new pipeline.

- **Rasterization.** Only PDF pages below the density trigger are rendered. The same pinned
  `pdfjs-dist` 6.5.438 build used for text extraction is combined with `@napi-rs/canvas` 1.2.1;
  there is no second PDF.js wrapper. A page is rendered at a 300-DPI target and reduced when
  necessary so the decoded page stays within the 40-megapixel cap; the scale is derived from the
  rounded dimensions and reduced again if needed, so a large-format page is rendered at a smaller
  scale instead of being rejected. The extractor rejects more than 20 pages and any page that still
  exceeds the pixel cap after reduction.
- **Image normalization.** `sharp` 0.35.5 decodes the upload with `limitInputPixels` set to the same
  40-megapixel cap, applies the EXIF orientation, converts to grayscale PNG and re-checks the decoded
  dimensions. A decompression bomb is rejected with `PIXEL_LIMIT`; a malformed image is `MALFORMED`.
- **Density trigger.** A PDF page needs OCR when it has fewer than 40 non-whitespace characters
  (`DOCUMENT_TEXT_DENSITY_MIN_CHARS`). Digital pages with sufficient text never invoke OCR; the
  integration test asserts the OCR binary is not called for a digital PDF. Text and email files are
  not subject to this heuristic.
- **OCR.** The extractor spawns the Tesseract CLI (`eng`, `--psm 6`, TSV output) with a bounded
  timeout, a bounded output size, a minimal environment and a temporary working directory. The CLI
  is Tesseract 5.5.4 built from the pinned source archive; the English `tessdata_fast` model is
  pinned to the `tessdata_fast` commit `923915d4ced2a7235221788285785a29c4a42d4a` and its SHA-256
  in `infra/tessdata-manifest.json`, so a rebuild does not depend on a mutable branch. The distro's
  older binary is not used.
- **Word boxes.** Each OCR page carries `words: [{ text, start, end, confidence, bbox }]` where
  `start`/`end` are exact Unicode code-point offsets into the page text and `bbox` is the engine's
  TSV box in the raster image. The shared contract rejects a word whose span does not equal its text
  or whose boxes overlap; no coordinate is invented. The page text and character count are
  persisted as before; the word boxes are transient (available to the caller for crop selection and
  verification). The F17 field locator remains the exact
  `{ documentVersionId, page, start, end }` span into the stored page text.
- **Review triggers.** An OCR page with mean word confidence below 85 is `needs_review` with
  `LOW_OCR_CONFIDENCE`; an empty OCR result is `NO_TEXT`; an OCR timeout is `OCR_TIMEOUT`; a failed
  OCR process is `OCR_FAILED`; an unavailable engine is `OCR_REQUIRED`. Confidence is not a
  correctness guarantee, and missing required extraction fields remain F17's review trigger.
- **Vision fallback.** `packages/application/src/documents/vision-fallback.ts` is the optional
  bounded fallback for a field the digital/OCR path could not read. It runs only when the feature is
  enabled and the image price is known; unknown pricing is `VISION_PRICING_UNKNOWN` and produces an
  actionable review outcome, never an unbounded provider call. It transmits at most three selected
  page crops, each within four megapixels and eight MiB of base64, as `image_data` content in the
  normal `document.vision_field.v1` gateway request, so the four-megapixel bound applies to the
  payload actually sent. Replay uses the checked-in `vision-invoice-number-success` record whose
  request carries `image_data` content; a replay miss or a failed provider call becomes
  `VISION_UNAVAILABLE`. The workbench wiring is F35; F26 provides and tests the service.
- **Resources and isolation.** One extraction runs at a time per extractor
  (`NEXUS_EXTRACTOR_CONCURRENCY`, default 1; a second request is 429 and the worker treats it as a
  retryable outage). The job timeout is 120 seconds, the per-call OCR timeout defaults to 60
  seconds and is capped at 100 seconds, and the cumulative extraction budget defaults to 90 seconds
  (maximum 100 seconds). The effective OCR budget is `min(NEXUS_OCR_TOTAL_BUDGET_MS,
  requestTimeout - 20s)`, so lowering `NEXUS_EXTRACTOR_TIMEOUT_MS` also lowers the OCR budget and
  keeps the `OCR_TIMEOUT` review outcome ahead of the request timeout. The cumulative deadline starts
  before PDF text extraction and rasterization (and at the start of the image path) and is checked
  before each OCR call, so the extraction phase stays below the request timeout and a slow
  multi-page scan or image returns `OCR_TIMEOUT` as an actionable review state instead of being
  killed as a generic outage; it does not bound the final result construction. The worker thread is
  capped at 256 MiB (below the 512 MiB container limit so Tesseract and the main thread have
  headroom), and rasterized pages are streamed to OCR one at a time instead of retaining every page
  image. The Compose extractor service has no host ports, no egress (`parser` network
  `internal: true`), a read-only root, a 64 MiB `/tmp` tmpfs, `cap_drop: ALL`,
  `no-new-privileges`, one CPU and 512 MiB memory. It receives no database, broker, cache or model
  secret.
- **License inventory.** `pdfjs-dist` is Apache-2.0; `@napi-rs/canvas` is MIT source with native/Skia
  third-party notices; `sharp` is Apache-2.0 with bundled libvips LGPL-2.1; Tesseract and
  `tessdata_fast` are Apache-2.0; Leptonica (the Tesseract image-processing dependency installed as
  `libleptonica-dev`/`liblept5`) is BSD-2-Clause. The image is not wholly MIT/Apache, and the native
  notices are inventoried by `pnpm licenses:check` and `THIRD_PARTY_NOTICES.md`.
- **Measured accuracy.** The F26 integration test uses a deterministic fake Tesseract binary to
  prove the pipeline, TSV parsing, boxes, review states, caps, concurrency, timeout and
  reproducibility. The real-engine measurement was made against the checked-in fixtures through the
  built extractor image (`docker build -f infra/Dockerfile.extractor`, then the image's HTTP
  `/v1/extract`): `fixtures/documents/scans/scan-invoice.pdf` returned `ready` with 43 word boxes and
  the exact ground-truth lines (`BALTIC COMPONENTS OU`, `SUPPLIER INVOICE`, `Invoice number:
  INV-2026-0042`, `Purchase order: PO-2026-1001`, and the amount/date lines);
  `fixtures/documents/scans/scan-invoice.png` through the CLI returned the same 43 words; and
  `fixtures/documents/images/rotated-invoice.jpg` returned `ready` with 43 word boxes and the same
  upright text after EXIF normalization. The image reports Tesseract 5.5.4 with Leptonica 1.82.0.
  These are measurements of these synthetic fixtures only, not a general OCR accuracy claim; other
  scans, fonts, languages and camera conditions are unmeasured.

## Document center (F35)

`/documents` lists current document versions, streams uploads through the ordinary intake service
and links duplicate bytes. `/documents/:id` shows metadata, parser/revision/status, an inert
page-text viewer, exact per-field source spans, the previous revision value and a correction form
that sends the current revision in `If-Match` with a required reason. A corrected revision can
resume a waiting case run through the ordinary run control; a successful correction invalidates open
proposals that cited the superseded evidence and the UI explains that outcome. Inline PDF rendering
is intentionally not enabled: the source bytes are offered as a restricted attachment download.
The reconciliation report and finance approval link are rendered on the case Reconciliation tab,
not duplicated in the document page.

## Standalone document AI (F85)

The document detail page exposes **Standalone document AI** for an un-attached document once
deterministic parsing has produced page text (`ready`) or the parser needs review. The panel shows
parser, model and human-review status separately. Uploading and parsing never spend inference money.

- An operator previews and admits a `document` operation (explicit Replay/Live, a maximum no higher
  than the 50000 micro-USD document ceiling and, for Live, explicit spending consent). The accepted
  request creates a durable `nexus.structured_extraction_jobs` row pinned to the immutable execution
  context; an absent or invalid admission cannot start provider I/O.
- The worker claims the job after parser readiness, runs the ordinary classify/extract services with
  a document-owned budget account, and may invoke the bounded vision fallback only for unreadable
  required fields when the capability is enabled, admitted and conservatively priced. Crop bytes
  come from the controlled worker fetch; the parser has no database or model key.
- The first extraction is a normal model revision; a human correction creates the F17 corrected
  revision and invalidates dependent proposals. Earlier independent document spend is disclosed when
  the document is later attached to a case; attaching does not rewrite the ledger ownership. A case
  run uses its own admitted parent context and cap for work it owns.
- Replay uses recorded inference fixtures and costs zero. Disabled, unpriced or failed vision and
  deterministic OCR reuse are shown with their typed reason; uncertain values stay null and require
  review.

`tests/integration/f85-document-ai.test.ts` and `tests/e2e/f85-document-ai.spec.ts` cover the
standalone flow, and `tests/e2e/f89-provider-gate.spec.ts` exercises the live path with unique source
text and source-derived fields against the controlled fake HTTP provider. No real provider request,
real image price or paid spend is involved.

## Out of scope

The F15/F16 stages do not implement OCR, rasterization, vision fallback, image field extraction,
preview rendering, content searching or document workbench UI; F26 implements the OCR/image path,
F35 the workbench, and F85 the bounded standalone extraction/vision composition. The API never
executes a document, and parsing never runs in the API or browser process.
