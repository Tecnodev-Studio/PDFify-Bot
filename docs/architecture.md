# Architecture

## Why two hosts?

Cloudflare Workers is fast, free at this scale, and has Durable Objects
for strongly consistent per-user state — perfect for the Telegram-facing
bot. It cannot run native tools (Tesseract, LibreOffice, Ghostscript,
libheif), so those few heavy jobs optionally go to a Hugging Face Space.
The user base is small; the split is a precaution so heavy work never
blocks or breaks the main bot.

## Cloudflare Worker (`cloudflare/src.js`)

- `POST /telegram/webhook` — secret-checked Telegram updates.
- One **Durable Object per user** (`BatchQueue`): ordered image/PDF/file
  queues sorted by Telegram `message_id`, awaiting-prompt state, logo,
  output name, watermark opacity, rate-limit windows, job state.
  Serialized writes make concurrent album uploads safe — the v1 bug
  (only the last photo converted) came from a single KV slot being
  overwritten by each new file.
- **Job engine:** per-file jobs chain one Worker invocation per file via
  `POST /internal/step` (service binding `SELF`), so CPU limits apply
  per file. Combined jobs (merge, images→PDF/PPTX/DOCX/ZIP) run in one
  invocation with parallel downloads. Passwords travel only in this
  in-memory chain, never into storage.
- **Codecs:** jpeg-js, upng-js, utif, omggif, hand-written BMP/PPM/ICO,
  and libwebp WASM (`@jsquash/webp`) bound as WASM modules.
- **OOXML:** PPTX/DOCX are generated as ZIP+XML with fflate and
  validated against python-pptx/python-docx.
- KV holds only the (paused) Muse bridge queue and user reports.

## Hugging Face helper (`huggingface/app.py`)

FastAPI service (Docker or Gradio Server) with one endpoint:
`POST /convert` (multipart: `operation`, `options` JSON, `file`),
authenticated by `X-PDFify-Key`. Operations: `image-convert`
(Pillow + pillow-heif, Arabic watermark text), `pdf-to-images`
(PyMuPDF), `pdf-ocr` (ocrmypdf/Tesseract ara+eng), `office-to-pdf`
(LibreOffice headless), `pdf-compress` (Ghostscript), `extract-text`.
Temp files are deleted after every job.

## Failure behaviour

If the helper is not configured or is asleep/down, heavy buttons return
a clear Arabic message and the file stays in the queue for retry.
Everything else keeps working on Cloudflare alone.
