#!/usr/bin/env python3
"""Build the clean PDFify source ZIP sent by the bot's /source command,
scan it for secrets, and upload it to the Worker's KV namespace.

The ZIP contains only clean source files (no build artifacts such as
worker.js / worker.test.js, no node_modules, no secrets). The bot reads
it from KV key `source:zip:v<version>` and sends it as a document.

Usage:
  make_source_zip.py            # build + scan + upload to KV
  make_source_zip.py --no-upload  # build + scan only (writes /tmp zip)
"""
import io
import json
import re
import sys
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent  # pdfify-bot/
VERSION = "3.3"
KV_KEY = f"source:zip:v{VERSION}"
ZIP_NAME = f"PDFify-{VERSION}-source.zip"

# Explicit allowlist: clean source only. Never add build artifacts
# (worker.js, worker.test.js), node_modules, or credential files.
FILES = [
    "README.md",
    "LICENSE",
    "SECURITY.md",
    "THIRD_PARTY_NOTICES.md",
    "cloudflare/src.js",
    "cloudflare/test-worker.mjs",
    "cloudflare/build.mjs",
    "cloudflare/package.json",
    "cloudflare/package-lock.json",
    "cloudflare/wrangler.toml",
    "cloudflare/make_source_zip.py",
    "huggingface/Dockerfile",
    "huggingface/README.md",
    "huggingface/app.py",
    "huggingface/packages.txt",
    "huggingface/requirements.txt",
]
GLOBS = ["LICENSES/*.txt", "docs/*.md"]

SECRET_PATTERNS = [
    (r"\b\d{8,10}:[A-Za-z0-9_-]{30,}\b", "telegram bot token"),
    (r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----", "private key"),
    (r"\bghp_[A-Za-z0-9]{30,}\b", "github token"),
    (r"\bgithub_pat_[A-Za-z0-9_]{30,}\b", "github token"),
    (r"\bsk-[A-Za-z0-9_-]{20,}\b", "api key"),
    (r"\bAKIA[0-9A-Z]{16}\b", "aws key"),
    (r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b", "slack token"),
    # assignment of a literal value to a secret-looking name
    (r"(?i)\b(BOT_TOKEN|MUSE_BRIDGE_KEY|WEBHOOK_SECRET|PAIR_CODE|"
     r"INTERNAL_SECRET|HF_SHARED_SECRET|PDFIFY_SHARED_SECRET|API_KEY|"
     r"PASSWORD)\s*[:=]\s*[\"'](?!REPLACE|your_|YOUR_|TEST_|test-|dummy|fake|<|\$\{)[^\"'\s]{8,}[\"']",
     "secret assignment"),
]


def collect():
    paths = [ROOT / f for f in FILES]
    for pattern in GLOBS:
        paths += sorted(ROOT.glob(pattern))
    missing = [str(p) for p in paths if not p.is_file()]
    if missing:
        raise SystemExit(f"missing files: {missing}")
    return paths


def scan(paths):
    hits = []
    for path in paths:
        text = path.read_bytes().decode("utf-8", "replace")
        for pattern, label in SECRET_PATTERNS:
            for m in re.finditer(pattern, text):
                # never print the matched value
                hits.append(f"{path.relative_to(ROOT)}: {label}")
    return hits


def build_zip(paths):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for path in paths:
            info = zipfile.ZipInfo(
                f"PDFify-{VERSION}/{path.relative_to(ROOT)}",
                date_time=(2026, 12, 16, 0, 0, 0),
            )
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, path.read_bytes())
    return buf.getvalue()


def upload_kv(data):
    sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
    from dynamic_credentials import add_surrogate_to_request, read_json_response

    base = "https://api.cloudflare.com/client/v4"

    def call(method, path, raw=None, content_type=None):
        req = urllib.request.Request(base + path, data=raw, method=method)
        if content_type:
            req.add_header("Content-Type", content_type)
        add_surrogate_to_request(req, "custom.cloudflare",
                                 allowed_hosts=["api.cloudflare.com"])
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                return read_json_response(resp)
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "replace")
            try:
                return json.loads(body)
            except json.JSONDecodeError:
                return {"success": False,
                        "errors": [{"code": exc.code, "message": body[:300]}]}

    accounts = call("GET", "/accounts")
    if not accounts.get("success"):
        raise SystemExit(f"list accounts failed: {accounts.get('errors')}")
    account_id = accounts["result"][0]["id"]
    namespaces = call(
        "GET", f"/accounts/{account_id}/storage/kv/namespaces?per_page=100")
    if not namespaces.get("success"):
        raise SystemExit(f"list kv failed: {namespaces.get('errors')}")
    ns = next((n for n in namespaces["result"]
               if n.get("title") == "pdfify-bridge-queue"), None)
    if not ns:
        raise SystemExit("KV namespace pdfify-bridge-queue not found")
    result = call(
        "PUT",
        f"/accounts/{account_id}/storage/kv/namespaces/{ns['id']}"
        f"/values/{urllib.parse.quote(KV_KEY, safe='')}",
        raw=data, content_type="application/zip")
    if not result.get("success"):
        raise SystemExit(f"kv put failed: {result.get('errors')}")
    return {"kv_key": KV_KEY, "uploaded_bytes": len(data)}


def main():
    paths = collect()
    hits = scan(paths)
    if hits:
        print(json.dumps({"ok": False, "secret_scan_hits": hits},
                         ensure_ascii=False, indent=2))
        return 1
    data = build_zip(paths)
    # re-scan the final ZIP contents as packaged
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = z.namelist()
        for name in names:
            text = z.read(name).decode("utf-8", "replace")
            for pattern, label in SECRET_PATTERNS:
                if re.search(pattern, text):
                    print(json.dumps(
                        {"ok": False, "zip_scan_hit": f"{name}: {label}"},
                        ensure_ascii=False))
                    return 1
    out = Path("/tmp") / ZIP_NAME
    out.write_bytes(data)
    result = {
        "ok": True,
        "zip": str(out),
        "zip_bytes": len(data),
        "files": names,
        "secret_scan": "clean",
    }
    if "--no-upload" not in sys.argv:
        result.update(upload_kv(data))
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
