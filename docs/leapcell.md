# Heavy helper on Leapcell (free, no card)

The Telegram-facing bot stays on Cloudflare. The heavy helper in
`huggingface/` (kept under that name for history; it is a plain
FastAPI service) runs on Leapcell's free Hobby plan instead of a
Hugging Face Space, because creating a Docker/Gradio Space now
requires a paid Hugging Face plan, while Leapcell's Hobby plan is
free without a payment card (verified 2026-12-14 against
<https://docs.leapcell.io/service/> and the pricing summaries:
20 projects, up to 3 vCPUs / 4 GB RAM per project, 100,000
serverless invocations and 3 GB-hours per month, 60 build
minutes/month, 10-minute maximum per build).

Leapcell deploys from a GitHub repository with a build command and
a start command; it does not use the `Dockerfile`. Its docs show
`apt-get` inside the build command as the supported way to install
system packages, and only `/tmp` is writable at runtime — the
helper already does all file work in temp directories.

## Service settings

Create a Leapcell service from this repository (branch `main`) with:

- **Runtime:** Python
- **Build command** (one line; installs system packages, then Python deps):

  ```bash
  apt-get update && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-ara ghostscript libreoffice-nogui fonts-noto-core fonts-dejavu-core && pip install --no-cache-dir -r huggingface/requirements.txt
  ```

- **Start command:**

  ```bash
  cd huggingface && uvicorn app:api --host 0.0.0.0 --port 8080
  ```

- **Port:** `8080`
- **Memory:** 2048 MB is a good starting point (LibreOffice + OCR);
  raise toward 4096 MB only if jobs run out of memory. CPU scales
  with the configured memory.
- **Environment variable:** `PDFIFY_SHARED_SECRET` — a long random
  value, set only in Leapcell's Environment section, never in git.

Leapcell polls `/kaithhealth` on the serving port; the helper
answers it with the same payload as `/health`.

## Connect the Cloudflare Worker

After the first successful deploy, Leapcell gives the service a
`*.leapcell.dev` URL. Set these two Worker secrets (the names are
historical; the values now point at Leapcell):

- `HF_SPACE_URL` = the Leapcell service URL (no trailing slash)
- `HF_SHARED_SECRET` = the same value as `PDFIFY_SHARED_SECRET`

Then check the Worker's health endpoint: `hf_helper` should flip
to `true`. Verify end to end from Telegram: AVIF/HEIC conversion,
PDF→images, Arabic OCR, Office→PDF, Ghostscript compression.

## Caveats

- Serverless mode sleeps when idle, so the first heavy job after a
  quiet period pays a cold start. The Cloudflare side already
  waits on the HTTPS response, so this shows up as a slower first
  job, not an error.
- The 10-minute build cap is the main risk: `libreoffice-nogui` is
  a large apt install. If a build times out, drop to
  `libreoffice-core libreoffice-writer libreoffice-impress libreoffice-calc`
  (still with `--no-install-recommends`) and rebuild.
- Only the shared secret lives on Leapcell. Never put the Telegram
  bot token or the bridge key there.
- Files sent to the helper are processed in `/tmp` and deleted with
  the temp directory; nothing is logged with file contents.
