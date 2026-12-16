# PDFify Bot 🤖

بوت تلجرام مفتوح المصدر للصور وPDF والملفات، مصمم للمبتدئين: أرسل صورة أو ملفاً، واختر من الأزرار.

An open-source Telegram bot for images, PDFs and documents, built to be beginner-friendly: send a photo or file, then tap a button.

**Live bot:** [@PDFify_IQ_Bot](https://t.me/PDFify_IQ_Bot)
**License:** [AGPL-3.0](LICENSE)
**Version:** 3.3

## Features / الوظائف

- **Ordered batches:** send an album or many files; everything is queued per user and processed sequentially in send order (up to 20 images / 10 PDFs), each result numbered `1/3, 2/3…`.
- **Beginner menus:** two big choices first — 📄 documents (PDF/PPTX/DOCX) or 🖼 image formats — then submenus. The source format is detected automatically and never offered as a conversion target.
- **Image formats:** JPG, PNG, WEBP, GIF, BMP, TIFF, ICO, PPM convert between each other on Cloudflare; AVIF/HEIC/SVG go to the optional heavy helper.
- **Documents from images:** one PDF (original size or A4), PowerPoint PPTX (one slide per image), Word DOCX, ZIP — with a custom output filename (`/name`).
- **Smart compression** that keeps quality high: images try JPG/WebP/quantized-PNG candidates and keep the smallest; PDFs recompress embedded JPEGs; files ZIP at level 9. Never returns something bigger than the input.
- **Watermarks you choose:** text or your own logo (`/logo`), on images and PDFs, with opacity you pick (10–90%).
- **PDF tools:** merge, split (direct or ZIP), extract/delete/reverse pages, page numbers, n-up sheets (2/4 per page), header/footer, rotate, A4 scaling, margin crop, rename/metadata, remove links, privacy sanitize, repair, AES-256 encrypt/decrypt, embedded-image extraction, text-to-PDF.
- **Files:** DOCX/PPTX/XLSX/TXT/CSV/MD/ZIP — info, text extraction, image extraction, safe unzip, ZIP compression, TXT→DOCX/PDF, ZIP images→PDF.
- **Heavy jobs (optional helper service):** PDF→images, Arabic+English OCR, Office→PDF via LibreOffice, Ghostscript compression, AVIF/HEIC.
- **Large files by link:** send a direct URL (or `/url <link>`) and the bot downloads it itself — up to **60MB**, past Telegram's 20MB bot download limit. Public Google Drive and Dropbox links are converted automatically. Downloads use parallel ranged chunks and a 1-hour byte cache, so picking an operation never re-downloads the file. SSRF protections block private/metadata addresses and unsafe redirects.
- **Auto-compress over 50MB:** any result bigger than Telegram's ~50MB send limit is compressed to 49MB or less with quality stepped down gradually (dimensions only as a last resort); if it still cannot fit, it is split into parts with a **«دمج الملفات بملف واحد»** (merge back into one file) button that reassembles the parts.
- **Source on demand:** `/source` sends the public repo link **and** the bot's own source code as a ZIP file (clean source only — no token or secrets), rate-limited per user.
- **Report command:** `/report` sends a complaint/bug report to the maintainer (one per 15 minutes per user).
- **Side menu button:** all commands are registered with Telegram's command menu next to the message box.
- **Privacy:** private chats only, per-user queues, passwords never stored, `/forgetme` deletes all your bot data.

## Architecture / المعمارية

```text
Telegram ──webhook──▶ Cloudflare Worker (cloudflare/src.js)
                        ├─ Durable Object per user: ordered queue + state
                        ├─ KV: bridge queue + reports
                        ├─ WebP WASM modules
                        └─ optional ──HTTPS + shared secret──▶ Heavy helper (Leapcell)
                                                                (huggingface/app.py)
                                                                Pillow · PyMuPDF · Tesseract
                                                                LibreOffice · Ghostscript
```

Cloudflare is the only Telegram-facing host and handles everything light and fast. The helper service (deployed on Leapcell's free plan; see [docs/leapcell.md](docs/leapcell.md)) is a precautionary heavy worker for the few jobs a Worker cannot do; the bot keeps working without it, and those buttons explain what is missing instead of failing silently.

## Run your own / شغّل نسختك

See [docs/deployment.md](docs/deployment.md). Short version:

1. Create a bot with [@BotFather](https://t.me/BotFather).
2. Deploy `cloudflare/` to Cloudflare Workers with bindings `QUEUE` (KV), `BATCH` (Durable Object `BatchQueue`), `SELF` (service binding to itself) and the two WebP WASM modules; set secrets `BOT_TOKEN`, `WEBHOOK_SECRET`, `INTERNAL_SECRET`, `MUSE_BRIDGE_KEY`.
3. Register the webhook and commands (the Worker exposes `/muse/setup-webhook` and `/muse/setup-commands` behind the bridge key).
4. Optional: deploy the `huggingface/` helper (Leapcell settings in [docs/leapcell.md](docs/leapcell.md)), set its `PDFIFY_SHARED_SECRET`, and set `HF_SPACE_URL` + `HF_SHARED_SECRET` on the Worker.

## Tests

```bash
cd cloudflare && npm install && npm run build && npm test
```

156 local end-to-end checks with mocked Telegram + Durable Object: ordered albums, every image format round-trip, PPTX/DOCX generation, smart compression, watermark opacity, PDF tools, office/ZIP handling, report rate limit, URL import (SSRF blocks, parallel ranges, cache), auto-compress/split/merge-back over 50MB, /source link + clean source ZIP, and security behaviour.

## Credits / الشكر والتراخيص

PDFify's feature set builds on five open-source Telegram bots. Their code and ideas were studied and adapted where the licences allow; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full attribution:

- [zeshuaro/telegram-pdf-bot](https://github.com/zeshuaro/telegram-pdf-bot) (AGPL-3.0)
- [nabilanavab/ilovepdf](https://github.com/nabilanavab/ilovepdf) (Apache-2.0)
- [yshalsager/telegram-utils-bot](https://github.com/yshalsager/telegram-utils-bot) (MIT)
- [aahnik/telewater](https://github.com/aahnik/telewater) (MIT)
- [revolter/FileConvertBot](https://github.com/revolter/FileConvertBot) (GPL-3.0)

## Security

See [SECURITY.md](SECURITY.md) for the threat model, the audit findings that were fixed, and how to report a vulnerability.
