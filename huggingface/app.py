#!/usr/bin/env python3
"""PDFify heavy-conversion helper for Hugging Face Spaces.

The Telegram-facing bot lives on Cloudflare Workers (../cloudflare). This
service only receives signed-off heavy jobs from that Worker over HTTPS:
image formats Pillow handles better (AVIF/HEIC), PDF -> images, OCR
(Arabic + English), Office -> PDF via LibreOffice, and Ghostscript PDF
compression. Every request must carry the shared secret header
``X-PDFify-Key``; files are processed in a temp directory and deleted.

Run modes:
- Docker Space / local:  uvicorn app:api --host 0.0.0.0 --port 7860
- Gradio Space:          python app.py   (uses gradio.Server if present)

Licence: AGPL-3.0-only. Feature set follows the open-source Telegram bots
listed in ../THIRD_PARTY_NOTICES.md (telegram-pdf-bot, ilovepdf,
telegram-utils-bot, telewater, FileConvertBot); this implementation is
written for PDFify.
"""

import hmac
import io
import os
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import JSONResponse, Response

MAX_BYTES = 20 * 1024 * 1024
MAX_PIXELS = 36_000_000
MAX_PAGES = 200
SHARED_SECRET = os.environ.get("PDFIFY_SHARED_SECRET", "")

api = FastAPI(title="PDFify helper", docs_url=None, redoc_url=None)


def require_secret(header_value):
    if not SHARED_SECRET:
        raise HTTPException(503, "helper secret is not configured")
    if not header_value or not hmac.compare_digest(header_value, SHARED_SECRET):
        raise HTTPException(401, "bad key")


@api.get("/health")
@api.get("/kaithhealth")  # Leapcell polls this path to check the port
def health():
    return {"ok": True, "service": "pdfify-helper",
            "operations": ["image-convert", "pdf-to-images", "pdf-ocr",
                           "office-to-pdf", "pdf-compress", "extract-text"]}


def _pillow_image(data: bytes):
    from PIL import Image, ImageOps
    try:
        from pillow_heif import register_avif_opener, register_heif_opener
        register_heif_opener()
        register_avif_opener()
    except Exception:
        pass
    image = Image.open(io.BytesIO(data))
    if image.width * image.height > MAX_PIXELS:
        raise HTTPException(413, "image pixels exceed limit")
    image = ImageOps.exif_transpose(image)
    image.load()
    return image


def image_convert(data: bytes, filename: str, options: dict):
    from PIL import Image, ImageDraw, ImageFont
    target = str(options.get("target", "png")).lower().replace("jpeg", "jpg")
    quality = int(options.get("quality", 88))
    image = _pillow_image(data)

    watermark_text = options.get("watermark_text")
    if watermark_text:
        opacity = float(options.get("opacity", 0.35))
        text = str(watermark_text)[:60]
        try:
            import arabic_reshaper
            from bidi.algorithm import get_display
            text = get_display(arabic_reshaper.reshape(text))
        except Exception:
            pass
        overlay = Image.new("RGBA", image.size, (0, 0, 0, 0))
        draw = ImageDraw.Draw(overlay)
        font_size = max(16, min(image.size) // 12)
        font = None
        for candidate in (
            "/usr/share/fonts/truetype/noto/NotoSansArabic-Bold.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        ):
            if Path(candidate).exists():
                font = ImageFont.truetype(candidate, font_size)
                break
        if font is None:
            font = ImageFont.load_default()
        bbox = draw.textbbox((0, 0), text, font=font)
        x = (image.width - (bbox[2] - bbox[0])) // 2
        y = (image.height - (bbox[3] - bbox[1])) // 2
        draw.text((x + 2, y + 2), text, font=font, fill=(0, 0, 0, int(255 * opacity * 0.7)))
        draw.text((x, y), text, font=font, fill=(255, 255, 255, int(255 * opacity)))
        image = Image.alpha_composite(image.convert("RGBA"), overlay)

    formats = {
        "jpg": ("JPEG", "image/jpeg"), "png": ("PNG", "image/png"),
        "webp": ("WEBP", "image/webp"), "avif": ("AVIF", "image/avif"),
        "heic": ("HEIF", "image/heic"), "gif": ("GIF", "image/gif"),
        "bmp": ("BMP", "image/bmp"), "tiff": ("TIFF", "image/tiff"),
        "ico": ("ICO", "image/x-icon"), "ppm": ("PPM", "image/x-portable-pixmap"),
    }
    if target not in formats:
        raise HTTPException(400, f"unsupported target {target}")
    pil_format, mime = formats[target]
    if target in ("jpg", "bmp", "ppm") and image.mode in ("RGBA", "LA", "P"):
        background = Image.new("RGB", image.size, (255, 255, 255))
        rgba = image.convert("RGBA")
        background.paste(rgba, mask=rgba.split()[-1])
        image = background
    elif target not in ("png", "webp", "avif", "heic", "gif", "tiff", "ico"):
        image = image.convert("RGB")
    if target == "ico":
        image.thumbnail((256, 256))
    out = io.BytesIO()
    save_kwargs = {}
    if target in ("jpg", "webp", "avif", "heic"):
        save_kwargs["quality"] = max(1, min(100, quality))
    if target == "png":
        save_kwargs["optimize"] = True
    image.save(out, format=pil_format, **save_kwargs)
    stem = Path(filename).stem or "image"
    return out.getvalue(), f"{stem}.{target}", mime


def pdf_to_images(data: bytes, filename: str, options: dict):
    import fitz
    dpi = max(72, min(300, int(options.get("dpi", 200))))
    doc = fitz.open(stream=data, filetype="pdf")
    if doc.page_count > MAX_PAGES:
        raise HTTPException(413, "too many pages")
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for index, page in enumerate(doc):
            pixmap = page.get_pixmap(dpi=dpi)
            if pixmap.width * pixmap.height > MAX_PIXELS:
                raise HTTPException(413, "page render exceeds pixel limit")
            archive.writestr(f"page-{index + 1:03d}.png", pixmap.tobytes("png"))
    stem = Path(filename).stem or "document"
    return buffer.getvalue(), f"{stem}-pages.zip", "application/zip"


def pdf_ocr(data: bytes, filename: str, options: dict):
    """Searchable PDF via ocrmypdf when available; else OCR text PDF."""
    languages = str(options.get("languages", "ara+eng"))
    if shutil.which("ocrmypdf") and shutil.which("tesseract"):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "in.pdf"
            dst = Path(tmp) / "out.pdf"
            src.write_bytes(data)
            result = subprocess.run(
                ["ocrmypdf", "--language", languages, "--skip-text",
                 "--output-type", "pdf", str(src), str(dst)],
                capture_output=True, timeout=600, check=False)
            if result.returncode == 0 and dst.exists():
                stem = Path(filename).stem or "document"
                return dst.read_bytes(), f"{stem}-ocr.pdf", "application/pdf"
    # Fallback: extract text with Tesseract per rendered page into a TXT.
    import fitz
    import pytesseract
    doc = fitz.open(stream=data, filetype="pdf")
    if doc.page_count > 50:
        raise HTTPException(413, "too many pages for OCR fallback")
    pages_text = []
    for index, page in enumerate(doc):
        pixmap = page.get_pixmap(dpi=300)
        image = _pillow_image(pixmap.tobytes("png"))
        text = pytesseract.image_to_string(image, lang=languages)
        pages_text.append(f"--- Page {index + 1} ---\n{text}")
    stem = Path(filename).stem or "document"
    return ("\n\n".join(pages_text).encode("utf-8"),
            f"{stem}-ocr.txt", "text/plain; charset=utf-8")


def office_to_pdf(data: bytes, filename: str, options: dict):
    if not shutil.which("libreoffice") and not shutil.which("soffice"):
        raise HTTPException(503, "LibreOffice is not installed on this Space")
    suffix = Path(filename).suffix.lower()
    if suffix not in (".docx", ".pptx", ".xlsx", ".odt", ".odp", ".ods", ".rtf"):
        raise HTTPException(400, "unsupported office format")
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / f"input{suffix}"
        src.write_bytes(data)
        profile = Path(tmp) / "profile"
        result = subprocess.run(
            ["libreoffice", "--headless", f"-env:UserInstallation=file://{profile}",
             "--convert-to", "pdf", "--outdir", tmp, str(src)],
            capture_output=True, timeout=300, check=False)
        out = Path(tmp) / "input.pdf"
        if result.returncode != 0 or not out.exists():
            raise HTTPException(502, "LibreOffice conversion failed")
        stem = Path(filename).stem or "document"
        return out.read_bytes(), f"{stem}.pdf", "application/pdf"


def pdf_compress(data: bytes, filename: str, options: dict):
    if not shutil.which("gs"):
        raise HTTPException(503, "Ghostscript is not installed on this Space")
    level = str(options.get("level", "balanced"))
    setting = {"high": "/printer", "balanced": "/ebook", "strong": "/screen"}.get(level, "/ebook")
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "in.pdf"
        dst = Path(tmp) / "out.pdf"
        src.write_bytes(data)
        result = subprocess.run(
            ["gs", "-sDEVICE=pdfwrite", "-dCompatibilityLevel=1.6",
             f"-dPDFSETTINGS={setting}", "-dNOPAUSE", "-dQUIET", "-dBATCH",
             f"-sOutputFile={dst}", str(src)],
            capture_output=True, timeout=300, check=False)
        if result.returncode != 0 or not dst.exists():
            raise HTTPException(502, "Ghostscript compression failed")
        out = dst.read_bytes()
        if len(out) >= len(data):
            out = data
        stem = Path(filename).stem or "document"
        return out, f"{stem}-compressed.pdf", "application/pdf"


def extract_text(data: bytes, filename: str, options: dict):
    import fitz
    doc = fitz.open(stream=data, filetype="pdf")
    if doc.page_count > MAX_PAGES:
        raise HTTPException(413, "too many pages")
    text = "\n\n".join(page.get_text() for page in doc)
    stem = Path(filename).stem or "document"
    return text.encode("utf-8"), f"{stem}.txt", "text/plain; charset=utf-8"


OPERATIONS = {
    "image-convert": image_convert,
    "pdf-to-images": pdf_to_images,
    "pdf-ocr": pdf_ocr,
    "office-to-pdf": office_to_pdf,
    "pdf-compress": pdf_compress,
    "extract-text": extract_text,
}


@api.post("/convert")
async def convert(
    operation: str = Form(...),
    options: str = Form("{}"),
    file: UploadFile = File(...),
    x_pdfify_key: str = Header(default=""),
):
    require_secret(x_pdfify_key)
    handler = OPERATIONS.get(operation)
    if handler is None:
        raise HTTPException(400, f"unknown operation {operation}")
    import json
    try:
        parsed_options = json.loads(options or "{}")
    except json.JSONDecodeError:
        raise HTTPException(400, "options must be JSON")
    data = await file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "file exceeds 20MB")
    try:
        result, result_name, mime = handler(data, file.filename or "file", parsed_options)
    except HTTPException:
        raise
    except Exception as error:  # keep internals out of the response
        raise HTTPException(502, f"conversion failed: {type(error).__name__}")
    return Response(
        content=result, media_type=mime,
        headers={"X-Result-Filename": result_name})


@api.exception_handler(HTTPException)
async def http_error(_, error):
    return JSONResponse({"ok": False, "error": error.detail},
                        status_code=error.status_code)


def _launch_gradio():
    """Gradio Space entrypoint: same FastAPI routes plus a small UI."""
    try:
        from gradio import Server
        import gradio as gr

        class PDFifyServer(Server):
            pass

        app = PDFifyServer()
        app.include_router(api.router)
        with gr.Blocks(title="PDFify helper") as demo:
            gr.Markdown(
                "# PDFify helper\n"
                "Heavy-conversion backend for the PDFify Telegram bot. "
                "The bot on Cloudflare calls this Space's `/convert` API "
                "with a shared secret; there is no public upload here.")
        app.mount_gradio_app(demo, path="/")
        app.launch(server_name="0.0.0.0", server_port=7860)
    except Exception:
        import uvicorn
        uvicorn.run(api, host="0.0.0.0", port=7860)


if __name__ == "__main__":
    if os.environ.get("USE_GRADIO") == "1" or os.environ.get("SPACE_ID"):
        _launch_gradio()
    else:
        import uvicorn
        uvicorn.run(api, host="0.0.0.0", port=int(os.environ.get("PORT", "7860")))
