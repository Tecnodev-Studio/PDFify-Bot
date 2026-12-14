---
title: PDFify Helper
emoji: 🤖
colorFrom: green
colorTo: yellow
sdk: gradio
sdk_version: 5.0.0
app_file: app.py
pinned: false
license: agpl-3.0
---

# PDFify Helper (Hugging Face Space)

Heavy-conversion backend for the PDFify Telegram bot. The bot itself runs
on Cloudflare Workers and calls this Space's `/convert` endpoint with a
shared secret (`PDFIFY_SHARED_SECRET` Space secret) for AVIF/HEIC images,
PDF-to-images, Arabic/English OCR, Office-to-PDF and Ghostscript
compression. Files are processed in memory/temp and deleted; there is no
public upload UI.

For a Docker Space (requires Hugging Face PRO), use the included
`Dockerfile` instead of the Gradio SDK.
