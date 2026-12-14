# Third-party notices

PDFify is licensed under AGPL-3.0-only (see `LICENSE`). It was built by
studying and adapting the code and feature designs of the open-source
Telegram bots below. Licence texts are in `LICENSES/`.

## Bots whose code/ideas were adapted

### zeshuaro/telegram-pdf-bot — AGPL-3.0
- Source: https://github.com/zeshuaro/telegram-pdf-bot
- Used as the reference design for the PDF toolset (watermark, crop,
  scale, split/extract, encrypt/decrypt, OCR and preview flows) and for
  the feedback/report system structure.
- Licence: `LICENSES/AGPL-3.0.txt`. Same licence as PDFify; copyright
  notices preserved here per AGPL §5, and network users are offered the
  source via the bot's `/source` command per AGPL §13.

### nabilanavab/ilovepdf — Apache-2.0
- Source: https://github.com/nabilanavab/ilovepdf
- Copyright © 2021 nabilanavab (headers in the original files).
- Feature designs adapted: ordered multi-image PDF creation, n-up page
  combining (2/3/4 pages per sheet), header/footer, stamp/watermark,
  link removal, compression with a minimum-saving check, and the
  Arabic text-to-PDF approach (arabic-reshaper + python-bidi) used by
  the Hugging Face helper.
- Licence: `LICENSES/Apache-2.0.txt`. No code was copied verbatim; the
  original repository's embedded third-party API secret and bundled
  fonts were deliberately not used.

### yshalsager/telegram-utils-bot — MIT
- Source: https://github.com/yshalsager/telegram-utils-bot
- Copyright (c) 2020 Youssif Shaaban Alsager (yshalsager).
- Feature designs adapted: rich PDF info (fonts/images/permissions),
  privacy sanitize, repair-by-resave, paper-size normalization,
  white-border cropping, archive handling, and refusing conversion to
  the file's current format (the source format is hidden from menus).
- Licence: `LICENSES/MIT-telegram-utils-bot.txt`.

### aahnik/telewater — MIT
- Source: https://github.com/aahnik/telewater
- Copyright (c) 2021 Aahnik Daw.
- Feature design adapted: a saved per-user logo watermark with
  set/get commands (PDFify adds opacity choice and PDF support).
- Licence: `LICENSES/MIT-telewater.txt`.

### revolter/FileConvertBot — GPL-3.0
- Source: https://github.com/revolter/FileConvertBot
- Author: Iulian Onofrei.
- Feature designs adapted: 512px sticker output, first-page preview
  sizing, in-memory processing and clean size-limit errors.
- Licence: `LICENSES/GPL-3.0.txt`. GPL-3.0 and AGPL-3.0 may be combined
  under §13 of both licences; the combined work is offered under
  AGPL-3.0 with source available to network users.

## Libraries

| Library | Licence | Used for |
|---|---|---|
| @cantoo/pdf-lib | MIT | PDF creation/editing/encryption |
| jpeg-js | BSD-3-Clause | JPEG decode/encode |
| upng-js (+ pako) | MIT | PNG decode/encode |
| fflate | MIT | ZIP create/extract, OOXML packages |
| utif | MIT | TIFF decode/encode |
| omggif | MIT | GIF decode/encode |
| @jsquash/webp (libwebp) | Apache-2.0 / BSD | WebP WASM codec |
| Pillow | HPND | image conversion (HF helper) |
| pillow-heif | BSD-3-Clause (libheif LGPL) | HEIC/AVIF (HF helper) |
| PyMuPDF | AGPL-3.0 | PDF rendering/text (HF helper) |
| FastAPI / Uvicorn | MIT / BSD | helper API |
| arabic-reshaper, python-bidi | MIT / LGPL | Arabic text shaping |
| Tesseract, Ghostscript, LibreOffice | Apache-2.0 / AGPL / MPL | OCR, compression, Office conversion (system packages) |

Changes made by the PDFify project (2026): the entire Cloudflare Worker
implementation, ordered Durable Object queue, menu hierarchy, format
codecs, PPTX/DOCX generators, smart compression, watermark opacity,
report system, security hardening and the Hugging Face helper are new
code written for PDFify, informed by the designs above.
