// PDFify bot v3 — ordered batch queue + complete image/PDF/file tools.
// Copyright (C) 2026 Saif (Tecnodev) and PDFify contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU Affero General Public License v3. See LICENSE.
// Source code: see the /source command in the bot and NOTICE.md for the
// open-source Telegram bots whose code and ideas this project builds on.
// Muse link is PAUSED by owner request: /muse never queues.
//
// Why v1 converted only the last photo: every incoming file overwrote a
// single KV slot `pending:{userId}`, so choosing an operation acted on
// whichever file arrived last. v2 keeps an ordered queue per user in a
// Durable Object (one instance per user, serialized writes, strongly
// consistent), sorts by Telegram message_id, and processes the whole
// queue sequentially — each file in its own Worker invocation chained
// through /internal/step, so CPU limits apply per file, not per batch.
//
// Built with reference to the code of open-source Telegram bots:
// zeshuaro/telegram-pdf-bot (AGPL-3.0), nabilanavab/ilovepdf (Apache-2.0),
// yshalsager/telegram-utils-bot (MIT), aahnik/telewater (MIT) and
// revolter/FileConvertBot (GPL-3.0). Those bots are Python; their logic
// is ported here to JavaScript for Cloudflare Workers (batch queue and
// feedback from telegram-pdf-bot, n-up/header-footer/compression-saving
// check from ilovepdf, same-format refusal, paper sizes, sanitize and
// repair from telegram-utils-bot, saved-logo watermark from telewater,
// 512px sticker output from FileConvertBot). See THIRD_PARTY_NOTICES.md.
import {
  PDFDocument, degrees, StandardFonts, rgb,
  PDFName, PDFNumber, PDFRawStream, decodePDFRawStream,
} from "@cantoo/pdf-lib";
import jpeg from "jpeg-js";
import UPNG from "upng-js";
import { zipSync, unzipSync } from "fflate";
import UTIF from "utif";
import { GifReader, GifWriter } from "omggif";
import encodeWebp, { init as initWebpEncode } from "@jsquash/webp/encode";
import decodeWebp, { init as initWebpDecode } from "@jsquash/webp/decode";
// WASM modules are uploaded alongside worker.js and imported here, as
// Cloudflare requires for module Workers (no wasm bindings).
import webpEncWasmModule from "./webp_enc_simd.wasm";
import webpDecWasmModule from "./webp_dec.wasm";
// Secrets required: BOT_TOKEN, MUSE_BRIDGE_KEY, WEBHOOK_SECRET, PAIR_CODE
// Bindings required: QUEUE (KV), BATCH (Durable Object BatchQueue),
// SELF (service), WEBP_ENC_WASM + WEBP_DEC_WASM (wasm modules).
// Optional: HF_SPACE_URL + HF_SHARED_SECRET for heavy conversions.

const TG = "https://api.telegram.org";
const MAX_IMAGES = 20;
const MAX_PDFS = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
// URL import bypasses Telegram's 20MB bot download limit because the
// Worker fetches the file itself; 60MB is the cap Workers memory allows
// alongside PDF/image processing (128MB isolate limit).
const MAX_URL_BYTES = 60 * 1024 * 1024;
const URL_TIMEOUT_MS = 120 * 1000;
const URL_MAX_REDIRECTS = 5;
const URL_IMPORTS_PER_HOUR = 20;
// Fast path: parallel ranged chunks + Cache API byte cache (R2 needs a
// payment method to enable, so it is not used). Cache entries live 1h.
const URL_CHUNK_BYTES = 6 * 1024 * 1024;
const URL_PARALLEL = 6;
const URL_RANGE_MIN_BYTES = 8 * 1024 * 1024;
const URL_DNS_CACHE_MS = 5 * 60 * 1000;
const URL_CACHE_TTL_S = 3600;
// Telegram bot send limit is 50MB; target 49MB for safety margin.
const TG_SEND_TARGET_BYTES = 49 * 1024 * 1024;
const BATCH_TTL_MS = 24 * 3600 * 1000;
const JOB_TTL_MS = 10 * 60 * 1000;
const CLAIM_TTL_MS = 120 * 1000;
const MAX_FILES = 10;
const MAX_BATCH_BYTES = 120 * 1024 * 1024;
const MAX_PIXELS = 36_000_000;
const MAX_DIMENSION = 12000;
const MAX_PDF_PAGES = 500;
const REPORT_COOLDOWN_MS = 15 * 60 * 1000;
const SOURCE_URL = "https://github.com/Tecnodev-Studio/PDFify-Bot";
const BOT_VERSION = "3.3";
// Clean source ZIP (no tokens/secrets) uploaded to KV at deploy time by
// make_source_zip.py; /source sends it as a Telegram document.
const SOURCE_ZIP_KV_KEY = "source:zip:v3.3";
const SOURCE_ZIP_NAME = "PDFify-3.3-source.zip";
const SOURCE_SENDS_PER_HOUR = 5;
const IMAGE_FORMATS = ["jpg", "png", "webp", "gif", "bmp", "tiff", "ico", "ppm"];
const FILE_FORMATS = ["pdf", "pptx", "docx", "xlsx", "txt", "csv", "md", "zip", "svg", "heic", "avif"];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bridgeAuthorized(request, env) {
  return safeEqual(request.headers.get("X-Muse-Key") || "", env.MUSE_BRIDGE_KEY || "");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fmtSize(bytes) {
  if (!bytes && bytes !== 0) return "؟";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function sanitizeName(name, fallback) {
  const cleaned = String(name || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

function baseName(item, index) {
  if (item && item.file_name) return sanitizeName(item.file_name.replace(/\.[^.]+$/, ""), `file-${index + 1}`);
  return `${item && item.kind === "pdf" ? "document" : "image"}-${String(index + 1).padStart(2, "0")}`;
}

function displayName(item) {
  const fallback = item.kind === "pdf" ? "ملف PDF" : item.kind === "file" ? "ملف" : "صورة";
  return sanitizeName(item.file_name || fallback, fallback).slice(0, 60);
}

// ---------------------------------------------------------------- Telegram

async function tgCall(env, method, payload) {
  const res = await fetch(`${TG}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json();
}

async function sendText(env, chatId, text, replyTo, replyMarkup) {
  const payload = { chat_id: chatId, text: String(text).slice(0, 4096) };
  if (replyTo) payload.reply_to_message_id = replyTo;
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgCall(env, "sendMessage", payload);
}

// /source: send ONLY the public repo link plus a download button; the
// clean source ZIP (stored in KV at deploy time, scanned for secrets
// before packaging; never contains BOT_TOKEN or any secret) is sent
// only when the user presses the button. Rate-limited per user.
async function handleSource(env, chatId, userId) {
  const link = env.SOURCE_URL || SOURCE_URL;
  await sendText(env, chatId,
    `PDFify بوت مفتوح المصدر بترخيص AGPL-3.0 (إصدار ${BOT_VERSION}).\nالكود كاملاً على GitHub: ${link}\n\nإذا تريد ملف الكود نفسه مضغوطاً (بدون أي توكن أو أسرار) اضغط الزر 👇`,
    null, {
      inline_keyboard: [[{ text: "📦 تنزيل ملف السورس", callback_data: "sys:sourcedl" }]],
    });
}

async function handleSourceDownload(env, chatId, userId) {
  const check = await storeCall(env, userId, "sourceCheck", {});
  const link = env.SOURCE_URL || SOURCE_URL;
  if (!check.allowed) {
    await sendText(env, chatId,
      `وصلت حد إرسال ملف الكود لهذه الساعة، جرّب بعد ${check.waitMinutes} دقيقة.\nوالكود كاملاً موجود بالرابط: ${link}`);
    return;
  }
  let bytes = null;
  try {
    const raw = await env.QUEUE.get(SOURCE_ZIP_KV_KEY, { type: "arrayBuffer" });
    if (raw) bytes = new Uint8Array(raw);
  } catch { bytes = null; }
  if (!bytes || !bytes.length) {
    await sendText(env, chatId,
      "ملف الكود غير متاح حالياً، بس الكود كاملاً موجود بالرابط أعلاه.");
    return;
  }
  await sendDocumentRaw(env, chatId, bytes, SOURCE_ZIP_NAME,
    `كود PDFify إصدار ${BOT_VERSION} — AGPL-3.0، بدون توكن أو أسرار. شغّل نسختك: شوف README وdocs/deployment.md داخل الملف.`);
}

async function downloadFile(env, fileId) {
  const info = await tgCall(env, "getFile", { file_id: fileId });
  if (!info.ok) throw new Error("getFile failed");
  const res = await fetch(`${TG}/file/bot${env.BOT_TOKEN}/${info.result.file_path}`);
  if (!res.ok) throw new Error("download failed " + res.status);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_FILE_BYTES) throw new Error("الملف أكبر من حد 20MB");
  return bytes;
}

async function sendDocumentRaw(env, chatId, bytes, filename, caption) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) form.append("caption", caption.slice(0, 1024));
  form.append("document", new Blob([bytes]), filename);
  const res = await fetch(`${TG}/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  const result = await res.json();
  if (!result.ok) throw new Error("sendDocument failed: " + (result.description || res.status));
  return result;
}

// Try to shrink bytes to <= TG_SEND_TARGET_BYTES preserving quality as
// much as possible. Returns {bytes, filename, note} or null if it
// cannot fit (caller then splits). Never upscales.
async function compressToFit(env, bytes, filename, target = TG_SEND_TARGET_BYTES) {
  if (bytes.length <= target) return { bytes, filename, note: null };
  const format = magicFormat(bytes) || extOf(filename);
  const base = filename.replace(/\.[^.]+$/, "");
  let best = null;
  const consider = (candidate, name, method) => {
    if (candidate && candidate.length < bytes.length &&
        (!best || candidate.length < best.bytes.length)) {
      best = { bytes: candidate, filename: name, method };
    }
    return candidate && candidate.length <= target;
  };
  try {
    if (format === "pdf") {
      for (const [quality, maxDim] of [[88, 2400], [80, 1800], [68, 1200], [55, 900]]) {
        const doc = await loadPdf(bytes, null);
        await recompressPdfImages(doc, quality, maxDim);
        const out = await doc.save({ useObjectStreams: true });
        if (consider(out, filename, `ضغط صور PDF بجودة ${quality}`)) break;
      }
    } else if (["jpg", "png", "webp", "bmp", "tiff", "gif", "ico", "ppm"].includes(format)) {
      const img = await decodeImageAsync(env, bytes);
      const hasAlpha = (() => {
        for (let i = 3; i < img.data.length; i += 16) if (img.data[i] < 250) return true;
        return false;
      })();
      let fitted = false;
      for (const quality of [92, 85, 78, 70, 62, 55]) {
        const out = hasAlpha
          ? await encodeWebpAsync(env, img, quality).catch(() => encodeJpg(img, quality))
          : encodeJpg(img, quality);
        const ext = hasAlpha && magicFormat(out) === "webp" ? "webp" : "jpg";
        if (consider(out, `${base}.${ext}`, `إعادة ترميز الصورة بجودة ${quality}`)) {
          fitted = true; break;
        }
      }
      if (!fitted) {
        for (const scale of [0.85, 0.7, 0.55, 0.4]) {
          const resized = resizeBilinear(img, img.width * scale, img.height * scale);
          const out = encodeJpg(resized, 70);
          if (consider(out, `${base}.jpg`,
              `تصغير الأبعاد إلى ${Math.round(scale * 100)}% مع جودة 70`)) break;
        }
      }
    } else if (["zip", "docx", "pptx", "xlsx"].includes(format)) {
      const entries = unzipSync(bytes);
      const outEntries = {};
      let mediaChanged = 0;
      for (const [name, data] of Object.entries(entries)) {
        const ext = extOf(name);
        if (["jpg", "jpeg", "png"].includes(ext) && data.length > 200 * 1024) {
          try {
            const img = await decodeImageAsync(env, data);
            let work = img;
            const longest = Math.max(img.width, img.height);
            if (longest > 1920) {
              const scale = 1920 / longest;
              work = resizeBilinear(img, img.width * scale, img.height * scale);
            }
            const out = encodeJpg(work, 80);
            if (out.length < data.length) {
              outEntries[name.replace(/\.[^.]+$/, ".jpg")] = out;
              mediaChanged++;
              continue;
            }
          } catch { /* keep original entry */ }
        }
        outEntries[name] = data;
      }
      const rezipped = zipSync(outEntries, { level: 9 });
      consider(rezipped, filename,
        mediaChanged ? `ضغط ${mediaChanged} صورة مضمّنة وإعادة ضغط الحزمة`
                     : "إعادة ضغط الحزمة بأقوى مستوى");
    }
  } catch { /* fall through to split */ }
  if (best && best.bytes.length <= target) {
    return {
      bytes: best.bytes, filename: best.filename,
      note: `انضغط تلقائياً حتى يوصلك عبر تلجرام: ${fmtSize(bytes.length)} ← ${fmtSize(best.bytes.length)} (${best.method})`,
    };
  }
  return null;
}

// Split into sendable parts. PDF splits by page groups when possible;
// anything else splits into binary .partNNN chunks that reassemble
// byte-for-byte. Returns [{bytes, filename, kind}] kind pdf|binary.
async function splitToFit(bytes, filename, target = TG_SEND_TARGET_BYTES) {
  const base = filename.replace(/\.[^.]+$/, "");
  if ((magicFormat(bytes) || extOf(filename)) === "pdf") {
    try {
      const doc = await loadPdf(bytes, null);
      const pages = doc.getPageCount();
      if (pages > 1) {
        const parts = [];
        let group = [];
        const flush = async () => {
          if (!group.length) return;
          const out = await copyToNew(doc, group);
          parts.push(await out.save());
          group = [];
        };
        for (let i = 0; i < pages; i++) {
          group.push(i);
          const probe = await copyToNew(doc, group);
          const size = (await probe.save()).length;
          if (size > target && group.length > 1) {
            group.pop();
            await flush();
            group = [i];
          }
        }
        await flush();
        if (parts.length > 1 && parts.every((part) => part.length <= target)) {
          return parts.map((part, i) => ({
            bytes: part, kind: "pdf",
            filename: `${base}-part${String(i + 1).padStart(2, "0")}.pdf`,
          }));
        }
      }
    } catch { /* binary split below */ }
  }
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += target) {
    parts.push({
      bytes: bytes.slice(offset, offset + target), kind: "binary",
      filename: `${filename}.part${String(parts.length + 1).padStart(3, "0")}`,
    });
  }
  return parts;
}

// Cache split parts + manifest so «دمج الملفات بملف واحد» works for
// URL_CACHE_TTL_S without re-upload. Returns merge id or null.
async function storeSplitForMerge(userId, parts, originalName) {
  if (userId === null || userId === undefined) return null;
  try {
    const id = [...crypto.getRandomValues(new Uint8Array(6))]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    for (let i = 0; i < parts.length; i++) {
      const ok = await cachePutBytes(`merge:${userId}:${id}:part:${i}`, parts[i].bytes);
      if (!ok) return null;
    }
    const manifest = textEncoder.encode(JSON.stringify({
      originalName,
      kind: parts[0].kind,
      names: parts.map((part) => part.filename),
      sizes: parts.map((part) => part.bytes.length),
      created: Date.now(),
    }));
    const ok = await cachePutBytes(`merge:${userId}:${id}:manifest`, manifest);
    return ok ? id : null;
  } catch { return null; }
}

async function offerMergeButton(env, chatId, mergeId, text) {
  if (!mergeId) return;
  await tgCall(env, "sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: {
      inline_keyboard: [[
        { text: "دمج الملفات بملف واحد", callback_data: `merge:${mergeId}` },
      ]],
    },
  }).catch(() => null);
}

// Send a result document, auto-compressing to <=49MB when needed and
// splitting into parts (with a merge-back button) as last resort.
async function sendDocumentBytes(env, chatId, bytes, filename, caption, userId = null) {
  if (bytes.length <= TG_SEND_TARGET_BYTES) {
    return sendDocumentRaw(env, chatId, bytes, filename, caption);
  }
  const fitted = await compressToFit(env, bytes, filename);
  if (fitted) {
    const note = fitted.note ? `\n${fitted.note}` : "";
    return sendDocumentRaw(env, chatId, fitted.bytes, fitted.filename,
      `${caption || ""}${note}`.trim());
  }
  const parts = await splitToFit(bytes, filename);
  await sendText(env, chatId,
    `النتيجة ${fmtSize(bytes.length)} أكبر من حد إرسال تلجرام (50MB) وما انضغطت كفاية، فقسّمتها إلى ${parts.length} أجزاء:`);
  let last = null;
  for (let i = 0; i < parts.length; i++) {
    last = await sendDocumentRaw(env, chatId, parts[i].bytes, parts[i].filename,
      `${caption || filename} — جزء ${i + 1} من ${parts.length}`);
  }
  const mergeId = await storeSplitForMerge(userId, parts, filename);
  await offerMergeButton(env, chatId, mergeId,
    `إذا تريد أرجع أدمج الأجزاء بملف واحد اضغط الزر (يبقى متاحاً ساعة وحدة):`);
  return last;
}

// Merge previously split parts back into one file.
async function handleMergeParts(env, chatId, userId, mergeId) {
  const manifestBytes = await cacheGetBytes(`merge:${userId}:${mergeId}:manifest`);
  if (!manifestBytes) {
    await sendText(env, chatId,
      "انتهت صلاحية الأجزاء المحفوظة (ساعة وحدة) أو ما لگيتها. أعد العملية من جديد أو أرسل الأجزاء للبوت.");
    return;
  }
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  const parts = [];
  for (let i = 0; i < manifest.names.length; i++) {
    const part = await cacheGetBytes(`merge:${userId}:${mergeId}:part:${i}`);
    if (!part || part.length !== manifest.sizes[i]) {
      await sendText(env, chatId,
        "انتهت صلاحية بعض الأجزاء المحفوظة. أعد العملية من جديد أو أرسل الأجزاء للبوت.");
      return;
    }
    parts.push(part);
  }
  let merged;
  if (manifest.kind === "pdf") {
    const out = await PDFDocument.create();
    for (const part of parts) {
      const doc = await loadPdf(part, null);
      const copied = await out.copyPages(doc, doc.getPageIndices());
      for (const page of copied) out.addPage(page);
    }
    merged = await out.save({ useObjectStreams: true });
  } else {
    merged = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) { merged.set(part, offset); offset += part.length; }
  }
  if (merged.length <= TG_SEND_TARGET_BYTES) {
    await sendDocumentRaw(env, chatId, merged, manifest.originalName,
      `اندمجت الأجزاء بملف واحد ✅ (${fmtSize(merged.length)})`);
    return;
  }
  const fitted = await compressToFit(env, merged, manifest.originalName);
  if (fitted) {
    await sendDocumentRaw(env, chatId, fitted.bytes, fitted.filename,
      `اندمجت الأجزاء بملف واحد ✅\n${fitted.note || ""}`.trim());
    return;
  }
  await sendText(env, chatId,
    `الملف المدمج ${fmtSize(merged.length)} أكبر من حد إرسال تلجرام (50MB) وما انضغط كفاية، فالأجزاء اللي عندك هي الحل الأفضل. إذا تريد أعيد إرسالها أجزاء اضغط الزر:`);
  await offerMergeButton(env, chatId, mergeId, "دمج الملفات بملف واحد");
}

function attachmentOf(message) {
  const kinds = [
    ["document", message.document],
    ["photo", message.photo && message.photo[message.photo.length - 1]],
    ["video", message.video],
    ["audio", message.audio],
    ["voice", message.voice],
    ["animation", message.animation],
    ["sticker", message.sticker],
  ];
  for (const [type, item] of kinds) {
    if (item && item.file_id) {
      return {
        type,
        file_id: item.file_id,
        file_unique_id: item.file_unique_id || null,
        file_name: item.file_name || null,
        mime_type: item.mime_type || null,
        file_size: item.file_size || null,
        width: item.width || null,
        height: item.height || null,
        is_animated: Boolean(item.is_animated || item.is_video),
      };
    }
  }
  return null;
}

function isPdf(att) {
  return att && ((att.mime_type || "").includes("pdf") || (att.file_name || "").toLowerCase().endsWith(".pdf"));
}
function isImage(att) {
  if (!att) return false;
  const format = detectFormat(att);
  return att.type === "photo" || att.type === "sticker" ||
    IMAGE_FORMATS.includes(format) || ["svg", "heic", "avif"].includes(format) ||
    (att.mime_type || "").startsWith("image/");
}
function isFile(att) {
  if (!att) return false;
  if (/\.part\d{3}$/i.test(att.file_name || "")) return true;
  return FILE_FORMATS.includes(detectFormat(att)) && !isPdf(att);
}

// ------------------------------------------------------------- URL import
// The user sends a direct link; the Worker downloads the file itself, so
// files up to MAX_URL_BYTES work even though Telegram caps bot downloads
// at 20MB. Downloaded bytes go to the colo Cache API for 1h (keyed by
// user+URL+size) so running an operation does not re-download; on a
// cache miss the URL is re-fetched. Downloads use parallel ranged
// chunks when the origin supports them.
//
// SSRF defence, in layers: http/https only, no credentials, ports
// 80/443/8080/8443 only, literal private/reserved IPs rejected, hostnames
// resolved over DNS-over-HTTPS and rejected if any A/AAAA answer is
// private/reserved, and every redirect hop re-validated the same way.
// Workers cannot pin the resolved IP for the actual fetch, so a hostile
// DNS server flipping answers between check and fetch (rebinding) is a
// residual risk; Cloudflare's own fetch layer also refuses most
// non-public destinations.

class UrlImportError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function isPrivateIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;               // this-host, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return true;               // CGNAT 100.64/10
  if (a === 169 && b === 254) return true;                         // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;                // private 172.16/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;   // 192.0.0/24, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true;              // 6to4 relay (deprecated)
  if (a === 192 && b === 168) return true;                         // private
  if (a === 198 && (b === 18 || b === 19)) return true;             // benchmarking 198.18/15
  if (a === 198 && b === 51 && c === 100) return true;             // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true;               // TEST-NET-3
  if (a >= 224) return true;                                       // multicast + reserved + broadcast
  return false;
}

function expandIpv6(host) {
  let h = host.replace(/^\[|\]$/g, "").toLowerCase().split("%")[0];
  const v4 = h.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const p = v4[1].split(".").map(Number);
    h = h.slice(0, -v4[1].length) +
      ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => parseInt(g || "0", 16));
  return nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : nums;
}

function isPrivateIpv6(host) {
  const g = expandIpv6(host);
  if (!g) return true;
  if (g.every((n) => n === 0)) return true;                        // :: unspecified
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true; // ::1 loopback
  if (g[0] >= 0xfe80 && g[0] <= 0xfebf) return true;               // link-local fe80::/10
  if ((g[0] & 0xfe00) === 0xfc00) return true;                     // unique-local fc00::/7
  if ((g[0] & 0xff00) === 0xff00) return true;                     // multicast ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;             // documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard 100::/64
  // IPv4-mapped / translated: check the embedded IPv4.
  if (g.slice(0, 5).every((n) => n === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return isPrivateIpv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  return false;
}

function isBlockedHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return true;
  if (host === "metadata.google.internal" || host === "metadata.google") return true;
  if (host.startsWith("[")) return isPrivateIpv6(host);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isPrivateIpv4(host);
  if (!host.includes(".")) return true; // single-label intranet names
  return false;
}

// Resolve A/AAAA over Cloudflare DoH and reject if any answer is
// private/reserved. Fail closed on DoH errors for names we cannot check.
// A and AAAA run in parallel; validated hosts are cached briefly so
// ranged chunks / redirects to the same host skip repeat DoH lookups.
const dnsValidatedHosts = new Map();
async function assertHostResolvesPublic(hostname, signal) {
  const host = String(hostname).toLowerCase().replace(/\.$/, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith("[")) return; // literal already checked
  const cachedUntil = dnsValidatedHosts.get(host);
  if (cachedUntil && cachedUntil > Date.now()) return;
  const lookup = async (type) => {
    let res;
    try {
      res = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
        { headers: { Accept: "application/dns-json" }, signal });
    } catch {
      throw new UrlImportError("unreachable", "تعذر التحقق من عنوان الرابط، جرّب بعد شوية");
    }
    if (!res.ok) throw new UrlImportError("unreachable", "تعذر التحقق من عنوان الرابط، جرّب بعد شوية");
    const data = await res.json().catch(() => null);
    return ((data && data.Answer) || [])
      .filter((a) => a.type === 1 || a.type === 28)
      .map((a) => String(a.data));
  };
  const answers = (await Promise.all([lookup("A"), lookup("AAAA")])).flat();
  if (!answers.length) {
    throw new UrlImportError("unreachable", "هذا الرابط ما يوصل لملف (العنوان غير موجود)");
  }
  for (const ip of answers) {
    const blocked = ip.includes(":") ? isPrivateIpv6(ip) : isPrivateIpv4(ip);
    if (blocked) {
      throw new UrlImportError("blocked", "هذا الرابط يشير لعنوان داخلي/خاص، وما أگدر أنزّل منه");
    }
  }
  if (dnsValidatedHosts.size > 500) dnsValidatedHosts.clear();
  dnsValidatedHosts.set(host, Date.now() + URL_DNS_CACHE_MS);
}

function validateImportUrl(raw) {
  let url;
  try { url = new URL(String(raw).trim()); } catch {
    throw new UrlImportError("badurl", "هذا مو رابط صالح. أرسل رابطاً مباشراً يبدأ بـ https://");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UrlImportError("blocked", "بس روابط http وhttps مدعومة");
  }
  if (url.username || url.password) {
    throw new UrlImportError("blocked", "الروابط اللي بيها اسم مستخدم وكلمة سر غير مدعومة");
  }
  const port = url.port ? Number(url.port) : (url.protocol === "https:" ? 443 : 80);
  if (![80, 443, 8080, 8443].includes(port)) {
    throw new UrlImportError("blocked", "هذا المنفذ بالرابط غير مدعوم");
  }
  if (isBlockedHost(url.hostname)) {
    throw new UrlImportError("blocked", "هذا الرابط يشير لعنوان داخلي/خاص، وما أگدر أنزّل منه");
  }
  return url;
}

// Turn common share links into direct-download links.
function normalizeShareUrl(raw) {
  let url;
  try { url = new URL(String(raw).trim()); } catch { return raw; }
  const host = url.hostname.toLowerCase();
  if (host === "drive.google.com" || host === "docs.google.com") {
    const fileMatch = url.pathname.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/);
    const docMatch = url.pathname.match(/\/(document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]{10,})/);
    const idParam = url.searchParams.get("id");
    const id = (fileMatch && fileMatch[1]) || (docMatch && docMatch[2]) ||
      (idParam && /^[A-Za-z0-9_-]{10,}$/.test(idParam) ? idParam : null);
    if (id && docMatch && !fileMatch) {
      return `https://docs.google.com/${docMatch[1]}/d/${id}/export?format=pdf`;
    }
    if (id) {
      return `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`;
    }
  }
  if ((host === "www.dropbox.com" || host === "dropbox.com") && url.searchParams.get("dl") === "0") {
    url.searchParams.set("dl", "1");
    return url.toString();
  }
  return raw;
}

function fileNameFromResponse(url, headers, format) {
  const disposition = headers.get("Content-Disposition") || "";
  const star = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  const plain = disposition.match(/filename\s*=\s*"?([^";]+)"?/i);
  let name = null;
  if (star) { try { name = decodeURIComponent(star[1]); } catch { name = star[1]; } }
  else if (plain) name = plain[1];
  if (!name) {
    const segment = url.pathname.split("/").filter(Boolean).pop();
    if (segment) { try { name = decodeURIComponent(segment); } catch { name = segment; } }
  }
  name = sanitizeName(name || "", "");
  if (!name || !extOf(name)) {
    name = `${name || "file"}.${format || "bin"}`;
  } else if (format && extOf(name) !== format) {
    name = `${name.replace(/\.[^.]+$/, "")}.${format}`;
  }
  return name.slice(0, 100);
}

// Decide kind/format from magic bytes first, then content-type, then
// extension. Returns null for anything the bot cannot process.
function classifyDownload(bytes, contentType, url) {
  const magic = magicFormat(bytes);
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  const ext = extOf(url.pathname.split("/").pop() || "");
  if (magic === "pdf") return { kind: "pdf", format: "pdf" };
  if (magic && IMAGE_FORMATS.includes(magic)) return { kind: "image", format: magic };
  if (magic === "zip") {
    // Office files are ZIP containers; keep their real type.
    const office = ["docx", "pptx", "xlsx"].includes(ext) ? ext
      : detectFormat({ mime_type: mime });
    return { kind: "file", format: ["docx", "pptx", "xlsx"].includes(office) ? office : "zip" };
  }
  if (mime === "text/html" || mime === "application/xhtml+xml") return null;
  const byMime = detectFormat({ mime_type: mime });
  const format = byMime || ext;
  if (!format) return null;
  if (format === "pdf") return null; // claimed PDF but magic says otherwise
  if (IMAGE_FORMATS.includes(format) || ["svg", "heic", "avif"].includes(format)) {
    return { kind: "image", format };
  }
  if (FILE_FORMATS.includes(format)) return { kind: "file", format };
  return null;
}

// Download a user-supplied URL with SSRF checks on every hop, a hard
// size cap, parallel ranged chunks when the origin supports them, and
// an overall timeout. onProgress(doneBytes, totalBytesOrNull) is
// optional and already throttled by the caller.
const URL_FETCH_HEADERS = {
  "User-Agent": "PDFifyBot/3.3 (+https://github.com/Tecnodev-Studio/PDFify-Bot)",
  Accept: "*/*",
};

function urlHttpError(status) {
  return new UrlImportError("unreachable",
    status === 404 ? "الملف غير موجود بهذا الرابط (404)"
      : status === 401 || status === 403
        ? "هذا الرابط يحتاج تسجيل دخول أو صلاحية، فما أگدر أنزّله. خلّي الملف عاماً وأرسل الرابط من جديد"
        : `الموقع رد بخطأ ${status}، ما گدرت أنزّل الملف`);
}

function urlFetchFailure(e) {
  if (e instanceof UrlImportError) return e;
  if (e && e.name === "AbortError") {
    return new UrlImportError("timeout", "طوّل التنزيل أكثر من اللازم وانقطع. جرّب رابطاً أسرع أو ملفاً أصغر");
  }
  return new UrlImportError("unreachable", "ما گدرت أوصل لهذا الرابط. تأكد إنه شغال ومباشر");
}

// One logical request: manual redirects, every hop re-validated
// (scheme/port/host + public DNS) before it is fetched.
async function fetchImportHop(startUrl, signal, extraHeaders = {}) {
  let url = startUrl;
  for (let hop = 0; hop <= URL_MAX_REDIRECTS; hop++) {
    await assertHostResolvesPublic(url.hostname, signal);
    let res;
    try {
      res = await fetch(url.toString(), {
        redirect: "manual",
        signal,
        headers: { ...URL_FETCH_HEADERS, ...extraHeaders },
        cf: { cacheTtl: 0, cacheEverything: false },
      });
    } catch (e) {
      throw urlFetchFailure(e);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get("Location");
      try { await res.body?.cancel(); } catch { /* ignore */ }
      if (!location) throw new UrlImportError("unreachable", "الرابط يحوّل لمكان غير واضح");
      if (hop === URL_MAX_REDIRECTS) {
        throw new UrlImportError("unreachable", "الرابط يحوّل مرات كثيرة، أرسل الرابط المباشر للملف");
      }
      url = validateImportUrl(new URL(location, url).toString());
      continue;
    }
    return { res, url };
  }
  throw new UrlImportError("unreachable", "الرابط يحوّل مرات كثيرة، أرسل الرابط المباشر للملف");
}

// Stream a body with a hard cap; preallocates when length is known so
// there is no extra concat copy.
async function readBodyCapped(res, signal, declared, onProgress) {
  const known = declared > 0 ? declared : 0;
  if (known > MAX_URL_BYTES) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    throw new UrlImportError("toolarge",
      `الملف ${fmtSize(known)}، وحد الاستيراد من رابط ${fmtSize(MAX_URL_BYTES)}`);
  }
  if (!res.body || !res.body.getReader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > MAX_URL_BYTES) {
      throw new UrlImportError("toolarge",
        `الملف أكبر من حد الاستيراد من رابط (${fmtSize(MAX_URL_BYTES)})`);
    }
    if (onProgress) onProgress(buf.length, buf.length);
    return buf;
  }
  const reader = res.body.getReader();
  const out = known ? new Uint8Array(known) : null;
  const chunks = out ? null : [];
  let total = 0;
  for (;;) {
    let chunk;
    try { chunk = await reader.read(); } catch (e) { throw urlFetchFailure(e); }
    if (chunk.done) break;
    total += chunk.value.length;
    if (total > MAX_URL_BYTES || (out && total > out.length)) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new UrlImportError("toolarge",
        `الملف أكبر من حد الاستيراد من رابط (${fmtSize(MAX_URL_BYTES)})`);
    }
    if (out) out.set(chunk.value, total - chunk.value.length);
    else chunks.push(chunk.value);
    if (onProgress) onProgress(total, known || null);
  }
  if (out) return total === out.length ? out : out.slice(0, total);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

// Fetch one byte range with retries; every attempt re-runs the full
// redirect + SSRF validation chain.
async function fetchRangeChunk(url, start, end, signal) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(250 * attempt);
    try {
      const { res } = await fetchImportHop(url, signal,
        { Range: `bytes=${start}-${end}` });
      if (res.status !== 206) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        if (res.status === 200) {
          throw new UrlImportError("norange", "الموقع ما يدعم التنزيل المتوازي");
        }
        throw urlHttpError(res.status);
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length !== end - start + 1) {
        throw new UrlImportError("unreachable", "انقطع التنزيل بنص الطريق، جرّب مرة ثانية");
      }
      return buf;
    } catch (e) {
      lastError = urlFetchFailure(e);
      if (lastError.code === "blocked" || lastError.code === "timeout" ||
          lastError.code === "norange") throw lastError;
    }
  }
  throw lastError;
}

async function fetchUrlFile(rawUrl, onProgress = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), URL_TIMEOUT_MS);
  const signal = controller.signal;
  try {
    const startUrl = validateImportUrl(normalizeShareUrl(rawUrl));
    // Probe with a first ranged chunk: a 206 tells us the total size
    // and that parallel ranges will work; a 200 means single-stream.
    let { res, url } = await fetchImportHop(startUrl, signal,
      { Range: `bytes=0-${URL_CHUNK_BYTES - 1}` });
    if (res.status === 416) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      ({ res, url } = await fetchImportHop(startUrl, signal));
    }
    if (res.status === 206) {
      const range = res.headers.get("Content-Range") || "";
      const m = range.match(/bytes\s+(\d+)-(\d+)\/(\d+)/i);
      const total = m ? Number(m[3]) : 0;
      if (total > MAX_URL_BYTES) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        throw new UrlImportError("toolarge",
          `الملف ${fmtSize(total)}، وحد الاستيراد من رابط ${fmtSize(MAX_URL_BYTES)}`);
      }
      if (total > 0 && total <= URL_CHUNK_BYTES) {
        const bytes = await readBodyCapped(res, signal, total, onProgress);
        return { bytes, finalUrl: url.toString(), headers: res.headers, url };
      }
      if (total >= URL_RANGE_MIN_BYTES) {
        // Parallel path: first chunk is already in flight.
        const out = new Uint8Array(total);
        const headers = res.headers;
        let done = 0;
        const report = (n) => { done += n; if (onProgress) onProgress(done, total); };
        const tasks = [{
          start: 0,
          run: async () => {
            try {
              const buf = new Uint8Array(await res.arrayBuffer());
              if (buf.length !== URL_CHUNK_BYTES) throw new Error("short first chunk");
              return buf;
            } catch (e) {
              if (e && e.name === "AbortError") throw urlFetchFailure(e);
              return fetchRangeChunk(url, 0, URL_CHUNK_BYTES - 1, signal);
            }
          },
        }];
        for (let s0 = URL_CHUNK_BYTES; s0 < total; s0 += URL_CHUNK_BYTES) {
          const start = s0;
          const end = Math.min(total, s0 + URL_CHUNK_BYTES) - 1;
          tasks.push({ start, run: () => fetchRangeChunk(url, start, end, signal) });
        }
        let next = 0;
        const workers = Array.from(
          { length: Math.min(URL_PARALLEL, tasks.length) }, async () => {
            while (next < tasks.length) {
              const task = tasks[next++];
              const buf = await task.run();
              out.set(buf, task.start);
              report(buf.length);
            }
          });
        await Promise.all(workers);
        return { bytes: out, finalUrl: url.toString(), headers, url };
      }
      // Ranged but small/unknown total: finish with one sequential
      // remainder range when total is known, else plain re-fetch.
      if (total > URL_CHUNK_BYTES) {
        const head = new Uint8Array(await res.arrayBuffer());
        const tail = await fetchRangeChunk(url, head.length, total - 1, signal);
        const bytes = new Uint8Array(total);
        bytes.set(head, 0);
        bytes.set(tail, head.length);
        if (onProgress) onProgress(total, total);
        return { bytes, finalUrl: url.toString(), headers: res.headers, url };
      }
      try { await res.body?.cancel(); } catch { /* ignore */ }
      ({ res, url } = await fetchImportHop(startUrl, signal));
    }
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      throw urlHttpError(res.status);
    }
    const declared = Number(res.headers.get("Content-Length") || 0);
    const bytes = await readBodyCapped(res, signal, declared, onProgress);
    return { bytes, finalUrl: url.toString(), headers: res.headers, url };
  } finally {
    clearTimeout(timer);
  }
}

// ---- Byte cache for imported files (Cache API, colo-local, 1h TTL) --
// R2 would be the durable option but enabling it requires a payment
// method on the account; the Cache API is free and needs no binding.
// A miss (eviction, other colo, expiry) simply re-downloads.
async function cacheKeyRequest(material) {
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(material));
  const hex = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://pdfify-import-cache.invalid/${hex}`);
}

async function cachePutBytes(material, bytes, contentType = "application/octet-stream") {
  try {
    if (typeof caches === "undefined" || !caches.default) return false;
    const key = await cacheKeyRequest(material);
    await caches.default.put(key, new Response(bytes, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(bytes.length),
        "Cache-Control": `public, max-age=${URL_CACHE_TTL_S}`,
        "X-Pdfify-Expires": String(Date.now() + URL_CACHE_TTL_S * 1000),
      },
    }));
    return true;
  } catch { return false; }
}

async function cacheGetBytes(material) {
  try {
    if (typeof caches === "undefined" || !caches.default) return null;
    const key = await cacheKeyRequest(material);
    const hit = await caches.default.match(key);
    if (!hit) return null;
    const expires = Number(hit.headers.get("X-Pdfify-Expires") || 0);
    if (expires && expires < Date.now()) {
      try { await caches.default.delete(key); } catch { /* ignore */ }
      return null;
    }
    const bytes = new Uint8Array(await hit.arrayBuffer());
    return bytes.length ? bytes : null;
  } catch { return null; }
}

async function cacheImportedBytes(userId, item, bytes) {
  return cachePutBytes(
    `${userId}|${item.source_url}|${item.file_size || 0}`,
    bytes, item.mime_type || "application/octet-stream");
}

async function cachedImportedBytes(userId, item) {
  const bytes = await cacheGetBytes(
    `${userId}|${item.source_url}|${item.file_size || 0}`);
  if (!bytes) return null;
  if (item.file_size && bytes.length !== item.file_size) return null;
  if (bytes.length > MAX_URL_BYTES) return null;
  return bytes;
}

async function downloadItemBytes(env, item, userId = null) {
  if (item && item.source_url) {
    if (userId !== null && userId !== undefined) {
      const cached = await cachedImportedBytes(userId, item);
      if (cached) return cached;
    }
    const { bytes } = await fetchUrlFile(item.source_url);
    if (userId !== null && userId !== undefined) {
      await cacheImportedBytes(userId, item, bytes);
    }
    return bytes;
  }
  return downloadFile(env, item.file_id);
}

function extractImportUrl(text) {
  const trimmed = String(text || "").trim();
  // Any scheme:// token goes through validation so ftp:// etc. get a
  // clear rejection instead of the generic help text.
  if (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(trimmed)) return trimmed;
  return null;
}

async function handleUrlImport(env, message, rawUrl) {
  const chatId = message.chat.id;
  const userId = message.from.id;
  const check = await storeCall(env, userId, "urlImportCheck", {});
  if (!check.allowed) {
    await sendText(env, chatId,
      `وصلت حد الاستيراد من روابط (${URL_IMPORTS_PER_HOUR} بالساعة). جرّب بعد ${check.waitMinutes} دقيقة.`);
    return;
  }
  const progress = await tgCall(env, "sendMessage", {
    chat_id: chatId,
    text: `⏳ دا أنزّل الملف من الرابط… (الحد الأقصى ${fmtSize(MAX_URL_BYTES)})`,
  });
  const progressId = progress.ok && progress.result ? progress.result.message_id : null;
  const finishProgress = async (text) => {
    if (progressId) {
      const edited = await tgCall(env, "editMessageText", {
        chat_id: chatId, message_id: progressId, text,
      }).catch(() => null);
      if (edited && edited.ok) return;
    }
    await sendText(env, chatId, text);
  };
  try {
    let lastProgressAt = 0;
    let lastProgressPct = -1;
    const onProgress = (done, total) => {
      if (!progressId || !total) return;
      const pct = Math.floor((done / total) * 100);
      const now = Date.now();
      if (pct >= 100 || pct - lastProgressPct < 10 || now - lastProgressAt < 2500) return;
      lastProgressPct = pct;
      lastProgressAt = now;
      tgCall(env, "editMessageText", {
        chat_id: chatId, message_id: progressId,
        text: `⏳ دا أنزّل الملف من الرابط… ${pct}% (${fmtSize(done)} من ${fmtSize(total)})`,
      }).catch(() => null);
    };
    const { bytes, finalUrl, headers, url } = await fetchUrlFile(rawUrl, onProgress);
    const classified = classifyDownload(bytes, headers.get("Content-Type"), url);
    if (!classified) {
      await finishProgress(
        "هذا الرابط ما نزّل ملفاً مدعوماً (يمكن صفحة ويب أو صيغة غير مدعومة).\n" +
        "المدعوم: PDF وصور JPG/PNG/WEBP/GIF/BMP/TIFF/ICO/PPM وملفات DOCX/PPTX/XLSX/TXT/CSV/ZIP.\n" +
        "أرسل رابطاً مباشراً للملف نفسه.");
      return;
    }
    const fileName = fileNameFromResponse(url, headers, classified.format);
    const item = {
      message_id: message.message_id,
      date: message.date || Math.floor(Date.now() / 1000),
      file_id: null,
      source_url: finalUrl,
      file_name: fileName,
      file_size: bytes.length,
      mime_type: (headers.get("Content-Type") || "").split(";")[0] || null,
      format: classified.format,
    };
    const result = await storeCall(env, userId, "add", { kind: classified.kind, item });
    if (!result.added && result.full) {
      await finishProgress(
        `القائمة امتلأت (${result.limit} كحد أقصى). اختر عملية من القائمة أو /clear للبدء من جديد.`);
      await showMenu(env, chatId, userId, classified.kind);
      return;
    }
    if (!result.added && result.tooBig) {
      await finishProgress("مجموع حجم القائمة وصل حد 120MB. عالج الموجود أولاً أو /clear.");
      return;
    }
    await cacheImportedBytes(userId, item, bytes);
    await finishProgress(`نزّلته ✅ ${fileName} (${fmtSize(bytes.length)})`);
    await showMenu(env, chatId, userId, classified.kind, "main", true);
  } catch (e) {
    const text = e instanceof UrlImportError ? `⚠️ ${e.message}`
      : "⚠️ ما گدرت أنزّل الملف من هذا الرابط. تأكد إنه رابط مباشر وشغال، وجرّب مرة ثانية.";
    await finishProgress(text);
  }
}

// ------------------------------------------------------------------- Images

function imageFormat(bytes) {
  return magicFormat(bytes);
}

function imageDims(bytes) {
  const format = imageFormat(bytes);
  if (format === "png" && bytes.length >= 24) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { format, width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (format === "jpg") {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const marker = bytes[i + 1];
      const length = (bytes[i + 2] << 8) | bytes[i + 3];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format, height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
      }
      i += 2 + length;
    }
  }
  if (format === "gif" && bytes.length >= 10) {
    return { format, width: bytes[6] | bytes[7] << 8, height: bytes[8] | bytes[9] << 8 };
  }
  if (format === "bmp" && bytes.length >= 26) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { format, width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) };
  }
  if (format === "ico" && bytes.length >= 8) {
    return { format, width: bytes[6] || 256, height: bytes[7] || 256 };
  }
  if (format === "webp" && bytes.length >= 30) {
    const chunk = String.fromCharCode(...bytes.subarray(12, 16));
    if (chunk === "VP8X") {
      const w = 1 + (bytes[24] | bytes[25] << 8 | bytes[26] << 16);
      const h = 1 + (bytes[27] | bytes[28] << 8 | bytes[29] << 16);
      return { format, width: w, height: h };
    }
    if (chunk === "VP8L") {
      const bits = bytes[21] | bytes[22] << 8 | bytes[23] << 16 | bytes[24] << 24;
      return { format, width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8 ") {
      const w = (bytes[26] | bytes[27] << 8) & 0x3fff;
      const h = (bytes[28] | bytes[29] << 8) & 0x3fff;
      return { format, width: w, height: h };
    }
  }
  return { format, width: 0, height: 0 };
}

function decodeImage(bytes) {
  const format = imageFormat(bytes);
  if (format === "gif") return decodeGif(bytes);
  if (format === "bmp") return decodeBmp(bytes);
  if (format === "tiff") return decodeTiff(bytes);
  if (format === "ico") return decodeIco(bytes);
  if (format === "ppm") return decodePpm(bytes);
  if (format === "webp") throw new Error("WEBP يحتاج فك ترميز غير متزامن");
  if (format === "png") {
    const headerDims = imageDims(bytes);
    assertPixelLimits(headerDims.width, headerDims.height);
    const img = UPNG.decode(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    assertPixelLimits(img.width, img.height);
    const rgba = new Uint8Array(UPNG.toRGBA8(img)[0]);
    return { data: rgba, width: img.width, height: img.height, format };
  }
  if (format === "jpg") {
    const dims = imageDims(bytes);
    assertPixelLimits(dims.width, dims.height);
    const img = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
    return { data: new Uint8Array(img.data), width: img.width, height: img.height, format };
  }
  throw new Error("صيغة صورة غير مدعومة هنا. الصيغ المدعومة: JPG PNG WEBP GIF BMP TIFF ICO PPM");
}

function encodePng(img) {
  return new Uint8Array(UPNG.encode(
    [img.data.buffer.slice(img.data.byteOffset, img.data.byteOffset + img.data.byteLength)],
    img.width, img.height, 0));
}

function encodeJpg(img, quality = 90) {
  const d = new Uint8Array(img.data);
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3] / 255;
    d[i] = Math.round(d[i] * a + 255 * (1 - a));
    d[i + 1] = Math.round(d[i + 1] * a + 255 * (1 - a));
    d[i + 2] = Math.round(d[i + 2] * a + 255 * (1 - a));
    d[i + 3] = 255;
  }
  return new Uint8Array(jpeg.encode({ data: d, width: img.width, height: img.height }, quality).data);
}

function grayscale(img) {
  const d = new Uint8Array(img.data);
  for (let i = 0; i < d.length; i += 4) {
    const g = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  return { data: d, width: img.width, height: img.height };
}

// Document-scan cleanup: adaptive threshold via integral image, so text on
// unevenly lit paper becomes clean black on white.
function scanClean(img) {
  const { width: w, height: h } = img;
  const gray = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < img.data.length; i += 4, p++) {
    gray[p] = Math.round(0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2]);
  }
  const integral = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += gray[y * w + x];
      integral[(y + 1) * (w + 1) + x + 1] = integral[y * (w + 1) + x + 1] + rowSum;
    }
  }
  const radius = Math.max(8, Math.floor(Math.min(w, h) / 24));
  const d = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius), y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius), x1 = Math.min(w - 1, x + radius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum = integral[(y1 + 1) * (w + 1) + x1 + 1] - integral[y0 * (w + 1) + x1 + 1]
        - integral[(y1 + 1) * (w + 1) + x0] + integral[y0 * (w + 1) + x0];
      const mean = sum / area;
      const v = gray[y * w + x] < mean - 12 ? 0 : 255;
      const di = (y * w + x) * 4;
      d[di] = d[di + 1] = d[di + 2] = v;
      d[di + 3] = 255;
    }
  }
  return { data: d, width: w, height: h };
}

function resizeBilinear(img, w, h) {
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  assertPixelLimits(w, h);
  const d = new Uint8Array(w * h * 4);
  const xRatio = img.width / w, yRatio = img.height / h;
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.height - 1, (y + 0.5) * yRatio - 0.5);
    const y0 = Math.max(0, Math.floor(sy)), y1 = Math.min(img.height - 1, y0 + 1);
    const fy = Math.max(0, sy - y0);
    for (let x = 0; x < w; x++) {
      const sx = Math.min(img.width - 1, (x + 0.5) * xRatio - 0.5);
      const x0 = Math.max(0, Math.floor(sx)), x1 = Math.min(img.width - 1, x0 + 1);
      const fx = Math.max(0, sx - x0);
      const di = (y * w + x) * 4;
      for (let c = 0; c < 4; c++) {
        const top = img.data[(y0 * img.width + x0) * 4 + c] * (1 - fx)
          + img.data[(y0 * img.width + x1) * 4 + c] * fx;
        const bottom = img.data[(y1 * img.width + x0) * 4 + c] * (1 - fx)
          + img.data[(y1 * img.width + x1) * 4 + c] * fx;
        d[di + c] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return { data: d, width: w, height: h };
}

function rotate90(img) {
  const w = img.height, h = img.width;
  const d = new Uint8Array(w * h * 4);
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const si = (y * img.width + x) * 4;
    const di = (x * w + (img.height - 1 - y)) * 4;
    d.set(img.data.subarray(si, si + 4), di);
  }
  return { data: d, width: w, height: h };
}

function flipHorizontal(img) {
  const d = new Uint8Array(img.data.length);
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const si = (y * img.width + x) * 4;
    const di = (y * img.width + (img.width - 1 - x)) * 4;
    d.set(img.data.subarray(si, si + 4), di);
  }
  return { data: d, width: img.width, height: img.height };
}

function squareCrop(img) {
  const side = Math.min(img.width, img.height);
  const ox = Math.floor((img.width - side) / 2), oy = Math.floor((img.height - side) / 2);
  const d = new Uint8Array(side * side * 4);
  for (let y = 0; y < side; y++) {
    const si = ((y + oy) * img.width + ox) * 4;
    d.set(img.data.subarray(si, si + side * 4), y * side * 4);
  }
  return { data: d, width: side, height: side };
}

function compositeLogo(img, logo, opacity = 0.9) {
  const targetW = Math.max(16, Math.round(img.width * 0.22));
  const scaled = resizeBilinear(logo, targetW, Math.max(1, Math.round(logo.height * targetW / logo.width)));
  const margin = Math.max(8, Math.round(img.width * 0.02));
  const ox = img.width - scaled.width - margin;
  const oy = img.height - scaled.height - margin;
  const d = new Uint8Array(img.data);
  for (let y = 0; y < scaled.height; y++) {
    const ty = oy + y;
    if (ty < 0 || ty >= img.height) continue;
    for (let x = 0; x < scaled.width; x++) {
      const tx = ox + x;
      if (tx < 0 || tx >= img.width) continue;
      const si = (y * scaled.width + x) * 4;
      const di = (ty * img.width + tx) * 4;
      const a = (scaled.data[si + 3] / 255) * opacity;
      for (let c = 0; c < 3; c++) d[di + c] = Math.round(scaled.data[si + c] * a + d[di + c] * (1 - a));
    }
  }
  return { data: d, width: img.width, height: img.height };
}


// ------------------------------------------------------- Image format codecs
// Supported image formats on Cloudflare: JPG, PNG, WEBP (WASM), GIF, BMP,
// TIFF, ICO, PPM. AVIF/HEIC/SVG rasterizing is delegated to the optional
// Hugging Face helper when configured.

function extOf(name) {
  const match = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/);
  return match ? match[1].replace("jpeg", "jpg").replace("tif", "tiff") : null;
}

function detectFormat(att) {
  const ext = extOf(att && att.file_name);
  if (ext) return ext;
  const mime = (att && att.mime_type) || "";
  const byMime = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
    "image/gif": "gif", "image/bmp": "bmp", "image/tiff": "tiff",
    "image/x-icon": "ico", "image/vnd.microsoft.icon": "ico",
    "image/x-portable-pixmap": "ppm", "image/svg+xml": "svg",
    "image/heic": "heic", "image/avif": "avif",
    "application/pdf": "pdf",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "text/plain": "txt", "text/csv": "csv", "text/markdown": "md",
    "application/zip": "zip",
  };
  if (byMime[mime]) return byMime[mime];
  if (att && att.type === "photo") return "jpg";
  if (att && att.type === "sticker") return "webp";
  return null;
}

function magicFormat(bytes) {
  if (!bytes || bytes.length < 12) return null;
  const ascii = (from, to) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "gif";
  if (ascii(0, 2) === "BM") return "bmp";
  if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[3] === 0x2a)) return "tiff";
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return "ico";
  if (bytes[0] === 0x50 && bytes[1] >= 0x31 && bytes[1] <= 0x36) return "ppm";
  if (ascii(0, 4) === "%PDF") return "pdf";
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return "zip";
  return null;
}

function assertPixelLimits(width, height) {
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION ||
      width * height > MAX_PIXELS) {
    throw new Error(`أبعاد الصورة كبيرة جداً (${width}×${height})، الحد ${MAX_DIMENSION}px و36 ميغابكسل`);
  }
}

function decodeBmp(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dataOffset = view.getUint32(10, true);
  const headerSize = view.getUint32(14, true);
  if (headerSize < 40) throw new Error("BMP قديم غير مدعوم");
  const width = view.getInt32(18, true);
  const rawHeight = view.getInt32(22, true);
  const height = Math.abs(rawHeight);
  const bpp = view.getUint16(28, true);
  const compression = view.getUint32(30, true);
  assertPixelLimits(width, height);
  if (compression !== 0 || ![24, 32].includes(bpp)) {
    throw new Error("BMP مضغوط أو بعمق لون غير مدعوم (24/32 بت فقط)");
  }
  const bytesPerPixel = bpp / 8;
  const rowSize = Math.floor((bpp * width + 31) / 32) * 4;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcY = rawHeight > 0 ? height - 1 - y : y;
    for (let x = 0; x < width; x++) {
      const si = dataOffset + srcY * rowSize + x * bytesPerPixel;
      const di = (y * width + x) * 4;
      data[di] = bytes[si + 2];
      data[di + 1] = bytes[si + 1];
      data[di + 2] = bytes[si];
      data[di + 3] = bpp === 32 ? bytes[si + 3] : 255;
    }
  }
  return { data, width, height, format: "bmp" };
}

function encodeBmp(img) {
  const rowSize = Math.floor((24 * img.width + 31) / 32) * 4;
  const pixelBytes = rowSize * img.height;
  const out = new Uint8Array(54 + pixelBytes);
  const view = new DataView(out.buffer);
  out[0] = 0x42; out[1] = 0x4d;
  view.setUint32(2, out.length, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, img.width, true);
  view.setInt32(22, img.height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, pixelBytes, true);
  for (let y = 0; y < img.height; y++) {
    const srcY = img.height - 1 - y;
    for (let x = 0; x < img.width; x++) {
      const si = (srcY * img.width + x) * 4;
      const di = 54 + y * rowSize + x * 3;
      const a = img.data[si + 3] / 255;
      out[di] = Math.round(img.data[si + 2] * a + 255 * (1 - a));
      out[di + 1] = Math.round(img.data[si + 1] * a + 255 * (1 - a));
      out[di + 2] = Math.round(img.data[si] * a + 255 * (1 - a));
    }
  }
  return out;
}

function decodePpm(bytes) {
  const text = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
  const tokens = [];
  let pos = 0;
  while (tokens.length < 4 && pos < text.length) {
    if (text[pos] === "#") { while (pos < text.length && text[pos] !== "\n") pos++; continue; }
    if (/\s/.test(text[pos])) { pos++; continue; }
    let end = pos;
    while (end < text.length && !/\s/.test(text[end])) end++;
    tokens.push(text.slice(pos, end));
    pos = end;
  }
  const [magic, widthS, heightS, maxS] = tokens;
  const width = parseInt(widthS, 10), height = parseInt(heightS, 10);
  const maxVal = parseInt(maxS, 10) || 255;
  assertPixelLimits(width, height);
  const data = new Uint8Array(width * height * 4);
  if (magic === "P6" || magic === "P5") {
    const channels = magic === "P6" ? 3 : 1;
    const start = pos + 1;
    for (let p = 0; p < width * height; p++) {
      const si = start + p * channels, di = p * 4;
      const scale = (v) => Math.round((v || 0) * 255 / maxVal);
      if (channels === 3) {
        data[di] = scale(bytes[si]); data[di + 1] = scale(bytes[si + 1]); data[di + 2] = scale(bytes[si + 2]);
      } else {
        data[di] = data[di + 1] = data[di + 2] = scale(bytes[si]);
      }
      data[di + 3] = 255;
    }
  } else if (magic === "P3" || magic === "P2") {
    const rest = new TextDecoder("latin1").decode(bytes.subarray(pos)).trim().split(/\s+/).map(Number);
    const channels = magic === "P3" ? 3 : 1;
    for (let p = 0; p < width * height; p++) {
      const si = p * channels, di = p * 4;
      const scale = (v) => Math.round((v || 0) * 255 / maxVal);
      if (channels === 3) {
        data[di] = scale(rest[si]); data[di + 1] = scale(rest[si + 1]); data[di + 2] = scale(rest[si + 2]);
      } else {
        data[di] = data[di + 1] = data[di + 2] = scale(rest[si]);
      }
      data[di + 3] = 255;
    }
  } else {
    throw new Error("صيغة PPM غير مدعومة");
  }
  return { data, width, height, format: "ppm" };
}

function encodePpm(img) {
  const header = new TextEncoder().encode(`P6\n${img.width} ${img.height}\n255\n`);
  const out = new Uint8Array(header.length + img.width * img.height * 3);
  out.set(header);
  for (let p = 0, di = header.length; p < img.width * img.height; p++, di += 3) {
    const si = p * 4;
    const a = img.data[si + 3] / 255;
    out[di] = Math.round(img.data[si] * a + 255 * (1 - a));
    out[di + 1] = Math.round(img.data[si + 1] * a + 255 * (1 - a));
    out[di + 2] = Math.round(img.data[si + 2] * a + 255 * (1 - a));
  }
  return out;
}

function decodeIco(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(4, true);
  if (!count) throw new Error("ملف ICO فارغ");
  let best = null;
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    const size = view.getUint32(off + 8, true);
    const imageOffset = view.getUint32(off + 12, true);
    if (!best || size > best.size) best = { size, imageOffset };
  }
  const inner = bytes.subarray(best.imageOffset, best.imageOffset + best.size);
  if (magicFormat(inner) === "png") return { ...decodeImage(inner), format: "ico" };
  // BMP/DIB inside ICO: wrap it in a BMP file header. Height is doubled
  // (image + mask), so halve it in the DIB header copy.
  const dib = new Uint8Array(inner);
  const dibView = new DataView(dib.buffer, dib.byteOffset, dib.byteLength);
  dibView.setInt32(8, Math.floor(dibView.getInt32(8, true) / 2), true);
  const bmp = new Uint8Array(14 + dib.length);
  bmp[0] = 0x42; bmp[1] = 0x4d;
  const bmpView = new DataView(bmp.buffer);
  bmpView.setUint32(2, bmp.length, true);
  bmpView.setUint32(10, 14 + dibView.getUint32(0, true) + 0, true);
  bmp.set(dib, 14);
  return { ...decodeBmp(bmp), format: "ico" };
}

function encodeIco(img) {
  const scale = Math.min(1, 256 / Math.max(img.width, img.height));
  const resized = scale < 1 ? resizeBilinear(img, img.width * scale, img.height * scale) : img;
  const png = encodePng(resized);
  const out = new Uint8Array(6 + 16 + png.length);
  const view = new DataView(out.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, 1, true);
  out[6] = resized.width >= 256 ? 0 : resized.width;
  out[7] = resized.height >= 256 ? 0 : resized.height;
  view.setUint16(10, 1, true);
  view.setUint16(12, 32, true);
  view.setUint32(14, png.length, true);
  view.setUint32(18, 22, true);
  out.set(png, 22);
  return out;
}

// Median-cut quantization to at most 255 colours (+1 transparent slot).
function quantize(img) {
  const pixels = [];
  const step = Math.max(1, Math.floor(img.width * img.height / 60000));
  for (let p = 0; p < img.width * img.height; p += step) {
    const si = p * 4;
    if (img.data[si + 3] >= 128) pixels.push([img.data[si], img.data[si + 1], img.data[si + 2]]);
  }
  if (!pixels.length) pixels.push([255, 255, 255]);
  let boxes = [pixels];
  while (boxes.length < 255) {
    let splitIndex = -1, splitRange = -1, splitChannel = 0;
    boxes.forEach((box, index) => {
      if (box.length < 2) return;
      for (let c = 0; c < 3; c++) {
        let min = 255, max = 0;
        for (const px of box) { if (px[c] < min) min = px[c]; if (px[c] > max) max = px[c]; }
        if (max - min > splitRange) { splitRange = max - min; splitIndex = index; splitChannel = c; }
      }
    });
    if (splitIndex < 0 || splitRange <= 0) break;
    const box = boxes.splice(splitIndex, 1)[0].sort((a, b) => a[splitChannel] - b[splitChannel]);
    const mid = Math.floor(box.length / 2);
    boxes.push(box.slice(0, mid), box.slice(mid));
  }
  const palette = boxes.map((box) => {
    const avg = [0, 0, 0];
    for (const px of box) { avg[0] += px[0]; avg[1] += px[1]; avg[2] += px[2]; }
    const [r, g, b] = avg.map((v) => Math.round(v / box.length));
    return (r << 16) | (g << 8) | b;
  });
  const transparentIndex = palette.length;
  palette.push(0x000000);
  const cache = new Map();
  const indexed = new Uint8Array(img.width * img.height);
  for (let p = 0; p < img.width * img.height; p++) {
    const si = p * 4;
    if (img.data[si + 3] < 128) { indexed[p] = transparentIndex; continue; }
    const key = (img.data[si] >> 3 << 10) | (img.data[si + 1] >> 3 << 5) | (img.data[si + 2] >> 3);
    let best = cache.get(key);
    if (best === undefined) {
      let bestDist = Infinity;
      best = 0;
      for (let i = 0; i < palette.length - 1; i++) {
        const dr = img.data[si] - (palette[i] >> 16 & 255);
        const dg = img.data[si + 1] - (palette[i] >> 8 & 255);
        const db = img.data[si + 2] - (palette[i] & 255);
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestDist) { bestDist = dist; best = i; }
      }
      cache.set(key, best);
    }
    indexed[p] = best;
  }
  return { palette, indexed, transparentIndex };
}

function encodeGif(img) {
  const { palette, indexed, transparentIndex } = quantize(img);
  let paletteSize = 2;
  while (paletteSize < palette.length) paletteSize *= 2;
  while (palette.length < paletteSize) palette.push(0);
  const buffer = new Uint8Array(img.width * img.height * 2 + 4096);
  const writer = new GifWriter(buffer, img.width, img.height, { palette });
  writer.addFrame(0, 0, img.width, img.height, indexed, { transparent: transparentIndex });
  return buffer.slice(0, writer.end());
}

function decodeGif(bytes) {
  const reader = new GifReader(bytes);
  assertPixelLimits(reader.width, reader.height);
  const data = new Uint8Array(reader.width * reader.height * 4);
  reader.decodeAndBlitFrameRGBA(0, data);
  return { data, width: reader.width, height: reader.height, format: "gif" };
}

function decodeTiff(bytes) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const ifds = UTIF.decode(buffer);
  if (!ifds.length) throw new Error("TIFF فارغ");
  assertPixelLimits(
    ifds[0].width || (ifds[0].t256 && ifds[0].t256[0]),
    ifds[0].height || (ifds[0].t257 && ifds[0].t257[0]));
  UTIF.decodeImage(buffer, ifds[0]);
  return {
    data: new Uint8Array(UTIF.toRGBA8(ifds[0])),
    width: ifds[0].width, height: ifds[0].height, format: "tiff",
  };
}

function encodeTiff(img) {
  return new Uint8Array(UTIF.encodeImage(img.data, img.width, img.height));
}

let webpEncodeReady = null;
let webpDecodeReady = null;
async function encodeWebpAsync(env, img, quality = 85) {
  const wasmModule = env.WEBP_ENC_WASM || webpEncWasmModule;
  if (!wasmModule) throw new Error("تحويل WEBP غير مفعّل على هذه الاستضافة");
  if (!webpEncodeReady) webpEncodeReady = initWebpEncode(wasmModule);
  await webpEncodeReady;
  const result = await encodeWebp(
    { data: new Uint8ClampedArray(img.data), width: img.width, height: img.height },
    { quality });
  return new Uint8Array(result);
}

async function decodeWebpAsync(env, bytes) {
  const wasmModule = env.WEBP_DEC_WASM || webpDecWasmModule;
  if (!wasmModule) throw new Error("قراءة WEBP غير مفعّلة على هذه الاستضافة");
  if (!webpDecodeReady) webpDecodeReady = initWebpDecode(wasmModule);
  await webpDecodeReady;
  const result = await decodeWebp(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  assertPixelLimits(result.width, result.height);
  return { data: new Uint8Array(result.data), width: result.width, height: result.height, format: "webp" };
}

async function decodeImageAsync(env, bytes) {
  if (magicFormat(bytes) === "webp") return decodeWebpAsync(env, bytes);
  return decodeImage(bytes);
}

async function encodeImageAs(env, img, format, quality = 90) {
  switch (format) {
    case "png": return encodePng(img);
    case "jpg": return encodeJpg(img, quality);
    case "webp": return encodeWebpAsync(env, img, quality);
    case "gif": return encodeGif(img);
    case "bmp": return encodeBmp(img);
    case "tiff": return encodeTiff(img);
    case "ico": return encodeIco(img);
    case "ppm": return encodePpm(img);
    default: throw new Error(`صيغة غير مدعومة: ${format}`);
  }
}

function encodePngQuantized(img, colors = 256) {
  return new Uint8Array(UPNG.encode(
    [img.data.buffer.slice(img.data.byteOffset, img.data.byteOffset + img.data.byteLength)],
    img.width, img.height, colors));
}

// Smart compression: try the candidates that keep quality high first and
// keep the smallest result; never return something bigger than the input.
async function smartCompressImage(env, img, originalBytes, sourceFormat, level) {
  const settings = {
    high: { quality: 92, maxDim: 2560 },
    balanced: { quality: 82, maxDim: 1920 },
    strong: { quality: 68, maxDim: 1280 },
  }[level] || { quality: 82, maxDim: 1920 };
  let work = img;
  const longest = Math.max(img.width, img.height);
  if (longest > settings.maxDim) {
    const scale = settings.maxDim / longest;
    work = resizeBilinear(img, img.width * scale, img.height * scale);
  }
  const candidates = [];
  const hasAlpha = (() => {
    for (let i = 3; i < work.data.length; i += 16) if (work.data[i] < 250) return true;
    return false;
  })();
  if (!hasAlpha || level === "strong") {
    candidates.push({ bytes: encodeJpg(work, settings.quality), ext: "jpg" });
  }
  if (sourceFormat === "png" || hasAlpha) {
    candidates.push({
      bytes: encodePngQuantized(work, level === "high" ? 0 : 256), ext: "png",
    });
  }
  try {
    candidates.push({ bytes: await encodeWebpAsync(env, work, settings.quality), ext: "webp" });
  } catch { /* webp optional */ }
  candidates.sort((a, b) => a.bytes.length - b.bytes.length);
  const best = candidates[0];
  if (best && best.bytes.length < originalBytes.length) return { ...best, resized: work !== img };
  return { bytes: originalBytes, ext: sourceFormat || "jpg", unchanged: true };
}

// 5x7 bitmap font (uppercase + digits) for text watermarks on images.
const FONT_5X7 = {
  A: [0x7e, 0x11, 0x11, 0x11, 0x7e], B: [0x7f, 0x49, 0x49, 0x49, 0x36],
  C: [0x3e, 0x41, 0x41, 0x41, 0x22], D: [0x7f, 0x41, 0x41, 0x22, 0x1c],
  E: [0x7f, 0x49, 0x49, 0x49, 0x41], F: [0x7f, 0x48, 0x48, 0x48, 0x40],
  G: [0x3e, 0x41, 0x49, 0x49, 0x2e], H: [0x7f, 0x08, 0x08, 0x08, 0x7f],
  I: [0x00, 0x41, 0x7f, 0x41, 0x00], J: [0x20, 0x40, 0x41, 0x3f, 0x01],
  K: [0x7f, 0x08, 0x14, 0x22, 0x41], L: [0x7f, 0x01, 0x01, 0x01, 0x01],
  M: [0x7f, 0x20, 0x10, 0x20, 0x7f], N: [0x7f, 0x10, 0x08, 0x04, 0x7f],
  O: [0x3e, 0x41, 0x41, 0x41, 0x3e], P: [0x7f, 0x48, 0x48, 0x48, 0x30],
  Q: [0x3e, 0x41, 0x51, 0x21, 0x5e], R: [0x7f, 0x48, 0x4c, 0x4a, 0x31],
  S: [0x26, 0x49, 0x49, 0x49, 0x32], T: [0x40, 0x40, 0x7f, 0x40, 0x40],
  U: [0x7e, 0x01, 0x01, 0x01, 0x7e], V: [0x7c, 0x02, 0x01, 0x02, 0x7c],
  W: [0x7e, 0x01, 0x0e, 0x01, 0x7e], X: [0x63, 0x14, 0x08, 0x14, 0x63],
  Y: [0x70, 0x08, 0x07, 0x08, 0x70], Z: [0x61, 0x51, 0x49, 0x45, 0x43],
  "0": [0x3e, 0x51, 0x49, 0x45, 0x3e], "1": [0x00, 0x42, 0x7f, 0x40, 0x00],
  "2": [0x42, 0x61, 0x51, 0x49, 0x46], "3": [0x22, 0x41, 0x49, 0x49, 0x36],
  "4": [0x18, 0x14, 0x12, 0x7f, 0x10], "5": [0x27, 0x45, 0x45, 0x45, 0x39],
  "6": [0x3c, 0x4a, 0x49, 0x49, 0x30], "7": [0x01, 0x71, 0x09, 0x05, 0x03],
  "8": [0x36, 0x49, 0x49, 0x49, 0x36], "9": [0x06, 0x49, 0x49, 0x29, 0x1e],
  " ": [0, 0, 0, 0, 0], ".": [0x00, 0x60, 0x60, 0x00, 0x00],
  "-": [0x08, 0x08, 0x08, 0x08, 0x08], "_": [0x01, 0x01, 0x01, 0x01, 0x01],
  "@": [0x3e, 0x41, 0x5d, 0x55, 0x1e], "!": [0x00, 0x00, 0x5f, 0x00, 0x00],
  "/": [0x20, 0x10, 0x08, 0x04, 0x02], ":": [0x00, 0x36, 0x36, 0x00, 0x00],
};

function textWatermarkImage(img, text, opacity = 0.35) {
  assertLatin(text, "العلامة المائية النصية على الصورة");
  const clean = text.toUpperCase().slice(0, 40);
  const scale = Math.max(2, Math.floor(Math.min(img.width, img.height) / 90));
  const textW = clean.length * 6 * scale;
  const textH = 7 * scale;
  const mask = new Uint8Array(textW * textH);
  [...clean].forEach((char, index) => {
    const glyph = FONT_5X7[char] || FONT_5X7[" "];
    glyph.forEach((column, cx) => {
      for (let row = 0; row < 7; row++) {
        if (column & (1 << row)) {
          for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
            const x = (index * 6 + cx) * scale + dx;
            const y = row * scale + dy;
            if (x < textW && y < textH) mask[y * textW + x] = 1;
          }
        }
      }
    });
  });
  const d = new Uint8Array(img.data);
  const angle = -Math.PI / 6;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const cx = img.width / 2, cy = img.height / 2;
  const blend = (x, y, value, alpha) => {
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
    const di = (y * img.width + x) * 4;
    for (let c = 0; c < 3; c++) d[di + c] = Math.round(value * alpha + d[di + c] * (1 - alpha));
  };
  for (let my = 0; my < textH; my++) for (let mx = 0; mx < textW; mx++) {
    if (!mask[my * textW + mx]) continue;
    const rx = mx - textW / 2, ry = my - textH / 2;
    const x = Math.round(cx + rx * cos - ry * sin);
    const y = Math.round(cy + rx * sin + ry * cos);
    blend(x + 1, y + 1, 0, opacity * 0.7);
    blend(x, y, 255, opacity);
  }
  return { data: d, width: img.width, height: img.height };
}


// ---------------------------------------------------------------------- PDF

async function loadPdf(bytes, password) {
  if (magicFormat(bytes) !== "pdf") throw new Error("هذا الملف ليس PDF صالحاً");
  if (password) {
    try {
      return await PDFDocument.load(bytes, { password });
    } catch (e) {
      throw new Error("كلمة السر غير صحيحة أو الملف تالف");
    }
  }
  const probe = await PDFDocument.load(bytes, { ignoreEncryption: true });
  if (probe.getPageCount() > MAX_PDF_PAGES) {
    throw new Error(`الملف بيه ${probe.getPageCount()} صفحة، والحد هنا ${MAX_PDF_PAGES} صفحة`);
  }
  if (probe.isEncrypted) {
    throw new Error("هذا الملف محمي بكلمة سر. اختر «فك الحماية» وأدخل كلمة السر أولاً");
  }
  return probe;
}

async function copyToNew(doc, indices) {
  const out = await PDFDocument.create();
  const pages = await out.copyPages(doc, indices);
  for (const page of pages) out.addPage(page);
  return out;
}

// Parses "1-3,5,8" / "3,1,2" (order preserved) / "4-" into 0-based indices.
function parsePageRange(text, total) {
  const indices = [];
  const seen = new Set();
  for (const partRaw of String(text).split(/[,،]/)) {
    const part = partRaw.trim();
    if (!part) continue;
    const match = part.match(/^(\d+)?\s*-\s*(\d+)?$/) || part.match(/^(\d+)$/);
    if (!match) throw new Error(`صيغة غير مفهومة: «${part}». مثال: 1-3,5`);
    let from, to;
    if (part.includes("-")) {
      from = match[1] ? parseInt(match[1], 10) : 1;
      to = match[2] ? parseInt(match[2], 10) : total;
    } else {
      from = to = parseInt(match[1], 10);
    }
    if (from < 1 || to > total || from > to) {
      throw new Error(`النطاق «${part}» خارج صفحات الملف (1-${total})`);
    }
    for (let p = from; p <= to; p++) {
      if (!seen.has(p)) { seen.add(p); indices.push(p - 1); }
    }
  }
  if (!indices.length) throw new Error("ما فهمت أرقام الصفحات. مثال: 1-3,5");
  return indices;
}

function assertLatin(text, what) {
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error(`${what} يحتوي محارف تحكم غير مسموحة`);
  }
  if (/[^\x00-\x7F]/.test(text)) {
    throw new Error(`${what} يدعم الحروف الإنجليزية والأرقام فقط حالياً (خط PDF المدمج لا يدعم العربية بعد)`);
  }
}

async function addPageNumbers(doc) {
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = doc.getPages();
  pages.forEach((page, i) => {
    const { width } = page.getSize();
    const label = `${i + 1} / ${pages.length}`;
    const size = 11;
    page.drawText(label, {
      x: (width - font.widthOfTextAtSize(label, size)) / 2,
      y: 18,
      size,
      font,
      color: rgb(0.35, 0.35, 0.35),
    });
  });
}

async function addWatermark(doc, text, opacity = 0.22) {
  assertLatin(text, "العلامة المائية");
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    let size = Math.min(64, (width * 0.9) / Math.max(1, font.widthOfTextAtSize(text, 1)));
    size = Math.max(14, size);
    const textWidth = font.widthOfTextAtSize(text, size);
    page.drawText(text, {
      x: (width - textWidth * Math.cos(Math.PI / 6)) / 2,
      y: (height - textWidth * Math.sin(Math.PI / 6)) / 2,
      size,
      font,
      color: rgb(0.55, 0.55, 0.55),
      opacity,
      rotate: degrees(30),
    });
  }
}

async function scaleToA4(doc) {
  const out = await PDFDocument.create();
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    const landscape = width > height;
    const pageW = landscape ? 841.89 : 595.28;
    const pageH = landscape ? 595.28 : 841.89;
    const margin = 24;
    const scale = Math.min((pageW - margin * 2) / width, (pageH - margin * 2) / height);
    const embedded = await out.embedPage(page);
    const newPage = out.addPage([pageW, pageH]);
    newPage.drawPage(embedded, {
      x: (pageW - width * scale) / 2,
      y: (pageH - height * scale) / 2,
      width: width * scale,
      height: height * scale,
    });
  }
  return out;
}

function cropMargins(doc, fraction = 0.05) {
  for (const page of doc.getPages()) {
    const { x, y, width, height } = page.getCropBox();
    const dx = width * fraction, dy = height * fraction;
    page.setCropBox(x + dx, y + dy, width - dx * 2, height - dy * 2);
  }
}

// Extracts embedded raster images. JPEG (DCTDecode) streams come out as-is;
// raw Flate pixels (DeviceRGB/DeviceGray, 8-bit) are re-encoded as PNG.
// JPEG2000/CCITT/JBIG2 images are counted as unsupported.
function extractEmbeddedImages(doc) {
  const images = [];
  let unsupported = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    const dict = object.dict;
    const subtype = dict.get(PDFName.of("Subtype"));
    if (!subtype || subtype.toString() !== "/Image") continue;
    const widthObj = dict.get(PDFName.of("Width"));
    const heightObj = dict.get(PDFName.of("Height"));
    const width = widthObj && widthObj.asNumber ? widthObj.asNumber() : 0;
    const height = heightObj && heightObj.asNumber ? heightObj.asNumber() : 0;
    if (!width || !height || width * height > MAX_PIXELS) { unsupported++; continue; }
    const filterObj = dict.get(PDFName.of("Filter"));
    const filter = filterObj ? filterObj.toString() : "";
    try {
      if (filter.includes("DCTDecode")) {
        const contents = object.getContents();
        if (magicFormat(contents) !== "jpg" || contents.length > 20 * 1024 * 1024) { unsupported++; continue; }
        images.push({ bytes: contents, ext: "jpg", width, height });
      } else if (filter.includes("FlateDecode") || filter === "") {
        const colorSpaceObj = dict.get(PDFName.of("ColorSpace"));
        const colorSpace = colorSpaceObj ? colorSpaceObj.toString() : "";
        const bitsObj = dict.get(PDFName.of("BitsPerComponent"));
        const bits = bitsObj && bitsObj.asNumber ? bitsObj.asNumber() : 8;
        const expected = width * height * 4;
        if (object.getContentsSize() > 25 * 1024 * 1024 || expected > MAX_PIXELS * 4) {
          unsupported++;
          continue;
        }
        const raw = decodePDFRawStream(object).decode();
        if (raw.length > expected + height * 8) { unsupported++; continue; }
        const components = colorSpace.includes("DeviceRGB") ? 3
          : colorSpace.includes("DeviceCMYK") ? 4
          : colorSpace.includes("DeviceGray") ? 1 : 0;
        if (!components || bits !== 8 || raw.length < width * height * components) {
          unsupported++;
          continue;
        }
        const rgba = new Uint8Array(width * height * 4);
        for (let p = 0; p < width * height; p++) {
          const si = p * components, di = p * 4;
          if (components === 3) {
            rgba[di] = raw[si]; rgba[di + 1] = raw[si + 1]; rgba[di + 2] = raw[si + 2];
          } else if (components === 1) {
            rgba[di] = rgba[di + 1] = rgba[di + 2] = raw[si];
          } else {
            rgba[di] = 255 - Math.min(255, raw[si] + raw[si + 3]);
            rgba[di + 1] = 255 - Math.min(255, raw[si + 1] + raw[si + 3]);
            rgba[di + 2] = 255 - Math.min(255, raw[si + 2] + raw[si + 3]);
          }
          rgba[di + 3] = 255;
        }
        images.push({ bytes: encodePng({ data: rgba, width, height }), ext: "png", width, height });
      } else {
        unsupported++;
      }
    } catch {
      unsupported++;
    }
    if (images.length >= 20) break;
  }
  return { images, unsupported };
}

async function textToPdf(text) {
  assertLatin(text, "إنشاء PDF من نص");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const size = 12, lineHeight = 17, margin = 48;
  const pageW = 595.28, pageH = 841.89;
  const maxWidth = pageW - margin * 2;
  const lines = [];
  for (const paragraph of String(text).split(/\r?\n/)) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }
  let page = doc.addPage([pageW, pageH]);
  let y = pageH - margin;
  for (const line of lines) {
    if (y < margin) { page = doc.addPage([pageW, pageH]); y = pageH - margin; }
    if (line) page.drawText(line, { x: margin, y, size, font, color: rgb(0.1, 0.1, 0.1) });
    y -= lineHeight;
  }
  return doc.save();
}


// ------------------------------------------- Extra PDF tools (from upstream
// bots' feature sets, reimplemented): n-up sheets, header/footer, link
// removal, sanitize/repair, rich info, embedded-JPEG recompression.

const PAPER_SIZES = {
  a3: [841.89, 1190.55], a4: [595.28, 841.89], a5: [419.53, 595.28],
  letter: [612, 792], legal: [612, 1008],
};

async function scaleToPaper(doc, paper) {
  const [paperW, paperH] = PAPER_SIZES[paper] || PAPER_SIZES.a4;
  const out = await PDFDocument.create();
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    const landscape = width > height;
    const pageW = landscape ? Math.max(paperW, paperH) : Math.min(paperW, paperH);
    const pageH = landscape ? Math.min(paperW, paperH) : Math.max(paperW, paperH);
    const margin = 24;
    const scale = Math.min((pageW - margin * 2) / width, (pageH - margin * 2) / height);
    const embedded = await out.embedPage(page);
    const newPage = out.addPage([pageW, pageH]);
    newPage.drawPage(embedded, {
      x: (pageW - width * scale) / 2, y: (pageH - height * scale) / 2,
      width: width * scale, height: height * scale,
    });
  }
  return out;
}

// 2 or 4 source pages on one A4 sheet (n-up), reading order preserved.
async function nUpPdf(doc, perSheet) {
  const cols = perSheet === 4 ? 2 : 1;
  const rows = perSheet === 4 ? 2 : 2;
  const sheetW = perSheet === 4 ? 595.28 : 841.89;
  const sheetH = perSheet === 4 ? 841.89 : 595.28;
  const margin = 18, gap = 12;
  const cellW = (sheetW - margin * 2 - gap * (cols - 1)) / cols;
  const cellH = (sheetH - margin * 2 - gap * (rows - 1)) / rows;
  const out = await PDFDocument.create();
  const pages = doc.getPages();
  for (let start = 0; start < pages.length; start += perSheet) {
    const sheet = out.addPage([sheetW, sheetH]);
    for (let i = 0; i < perSheet && start + i < pages.length; i++) {
      const page = pages[start + i];
      const { width, height } = page.getSize();
      const scale = Math.min(cellW / width, cellH / height);
      const col = i % cols;
      const row = Math.floor(i / cols);
      const embedded = await out.embedPage(page);
      sheet.drawPage(embedded, {
        x: margin + col * (cellW + gap) + (cellW - width * scale) / 2,
        y: sheetH - margin - (row + 1) * cellH - row * gap + (cellH - height * scale) / 2,
        width: width * scale, height: height * scale,
      });
    }
  }
  return out;
}

async function addHeaderFooter(doc, header, footer) {
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = doc.getPages();
  pages.forEach((page, i) => {
    const { width, height } = page.getSize();
    const draw = (text, y) => {
      if (!text) return;
      assertLatin(text, "الترويسة والتذييل");
      const label = text.replace(/\{page\}/g, String(i + 1)).replace(/\{pages\}/g, String(pages.length));
      const size = 10;
      page.drawText(label, {
        x: (width - font.widthOfTextAtSize(label, size)) / 2, y, size, font,
        color: rgb(0.3, 0.3, 0.3),
      });
    };
    draw(header, height - 24);
    draw(footer, 14);
  });
}

function removeLinksAndAnnotations(doc) {
  let removed = 0;
  for (const page of doc.getPages()) {
    if (page.node.get(PDFName.of("Annots"))) {
      page.node.delete(PDFName.of("Annots"));
      removed++;
    }
  }
  return removed;
}

// Privacy scrub: metadata, annotations/links, JavaScript, attachments.
function sanitizePdf(doc) {
  doc.setTitle("");
  doc.setAuthor("");
  doc.setCreator("");
  doc.setProducer("");
  doc.setSubject("");
  doc.setKeywords([]);
  removeLinksAndAnnotations(doc);
  try {
    const catalog = doc.catalog;
    const names = catalog.get(PDFName.of("Names"));
    if (names && names.delete) {
      names.delete(PDFName.of("JavaScript"));
      names.delete(PDFName.of("EmbeddedFiles"));
    }
    catalog.delete(PDFName.of("OpenAction"));
    catalog.delete(PDFName.of("AA"));
  } catch { /* best effort */ }
}

function pdfRichStats(doc) {
  let images = 0, fonts = 0, attachments = 0, javascript = false;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFRawStream) {
      const subtype = object.dict.get(PDFName.of("Subtype"));
      if (subtype && subtype.toString() === "/Image") images++;
    }
    if (object && object.get) {
      const type = object.get(PDFName.of("Type"));
      if (type && type.toString() === "/Font") fonts++;
      if (type && type.toString() === "/EmbeddedFile") attachments++;
      const subtype = object.get(PDFName.of("Subtype"));
      if (subtype && subtype.toString() === "/JavaScript") javascript = true;
    }
  }
  return { images, fonts, attachments, javascript };
}

// Recompress embedded JPEG images in place; the real size win in scanned
// PDFs. Returns how many images were recompressed.
async function recompressPdfImages(doc, quality, maxDim) {
  let changed = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    const dict = object.dict;
    const subtype = dict.get(PDFName.of("Subtype"));
    if (!subtype || subtype.toString() !== "/Image") continue;
    const filter = dict.get(PDFName.of("Filter"));
    if (!filter || !filter.toString().includes("DCTDecode")) continue;
    const contents = object.getContents();
    if (contents.length < 30 * 1024) continue;
    if (magicFormat(contents) !== "jpg") continue;
    try {
      const dims = imageDims(contents);
      if (!dims.width || dims.width * dims.height > MAX_PIXELS) continue;
      let img = decodeImage(contents);
      const longest = Math.max(img.width, img.height);
      if (longest > maxDim) {
        const scale = maxDim / longest;
        img = resizeBilinear(img, img.width * scale, img.height * scale);
      }
      const out = encodeJpg(img, quality);
      if (out.length >= contents.length) continue;
      object.updateContents(out);
      dict.set(PDFName.of("Width"), PDFNumber.of(img.width));
      dict.set(PDFName.of("Height"), PDFNumber.of(img.height));
      dict.set(PDFName.of("BitsPerComponent"), PDFNumber.of(8));
      dict.set(PDFName.of("ColorSpace"), PDFName.of("DeviceRGB"));
      dict.set(PDFName.of("Filter"), PDFName.of("DCTDecode"));
      dict.delete(PDFName.of("DecodeParms"));
      dict.delete(PDFName.of("SMask"));
      changed++;
    } catch { /* skip unreadable image */ }
  }
  return changed;
}

async function addLogoWatermarkPdf(doc, logoBytes, logoFormat, opacity) {
  const embedded = logoFormat === "png"
    ? await doc.embedPng(logoBytes) : await doc.embedJpg(logoBytes);
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    const targetW = width * 0.45;
    const scale = targetW / embedded.width;
    const targetH = embedded.height * scale;
    page.drawImage(embedded, {
      x: (width - targetW) / 2, y: (height - targetH) / 2,
      width: targetW, height: targetH, opacity,
    });
  }
}

function cropWhiteBorders(img) {
  const isWhite = (x, y) => {
    const si = (y * img.width + x) * 4;
    return img.data[si + 3] < 10 ||
      (img.data[si] > 245 && img.data[si + 1] > 245 && img.data[si + 2] > 245);
  };
  let top = 0, bottom = img.height - 1, left = 0, right = img.width - 1;
  const rowWhite = (y) => { for (let x = 0; x < img.width; x += 4) if (!isWhite(x, y)) return false; return true; };
  const colWhite = (x) => { for (let y = 0; y < img.height; y += 4) if (!isWhite(x, y)) return false; return true; };
  while (top < bottom && rowWhite(top)) top++;
  while (bottom > top && rowWhite(bottom)) bottom--;
  while (left < right && colWhite(left)) left++;
  while (right > left && colWhite(right)) right--;
  const width = right - left + 1, height = bottom - top + 1;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const si = ((y + top) * img.width + left) * 4;
    data.set(img.data.subarray(si, si + width * 4), y * width * 4);
  }
  return { data, width, height };
}

// ------------------------------------------ PPTX / DOCX generation (OOXML)
// Minimal valid Office Open XML packages built with fflate; each image
// becomes one slide / one paragraph, fitted and centred.

function xmlEscape(text) {
  return String(text || "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

const textEncoder = new TextEncoder();
const xmlBytes = (xml) => textEncoder.encode(xml);

function buildPptx(images, title) {
  // images: [{bytes, ext: 'png'|'jpg', width, height}]
  const slideW = 12192000, slideH = 6858000;
  const files = {};
  const contentTypes = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Default Extension="png" ContentType="image/png"/>',
    '<Default Extension="jpg" ContentType="image/jpeg"/>',
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    ...images.map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`),
    "</Types>",
  ].join("");
  files["[Content_Types].xml"] = xmlBytes(contentTypes);
  files["_rels/.rels"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
    "</Relationships>");
  const slideIds = images.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join("");
  files["ppt/presentation.xml"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    `<p:sldIdLst>${slideIds}</p:sldIdLst>` +
    `<p:sldSz cx="${slideW}" cy="${slideH}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`);
  files["ppt/_rels/presentation.xml.rels"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
    images.map((_, i) => `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join("") +
    "</Relationships>");
  files["ppt/slideMasters/slideMaster1.xml"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    "<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>" +
    "<p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/>" +
    "<a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>" +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>');
  files["ppt/slideMasters/_rels/slideMaster1.xml.rels"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
    "</Relationships>");
  files["ppt/slideLayouts/slideLayout1.xml"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">' +
    "<p:cSld name=\"Blank\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>" +
    "<p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/>" +
    "<a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>" +
    "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>");
  files["ppt/slideLayouts/_rels/slideLayout1.xml.rels"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
    "</Relationships>");
  files["ppt/theme/theme1.xml"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="PDFify">' +
    "<a:themeElements>" +
    '<a:clrScheme name="PDFify"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>' +
    '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="12372A"/></a:dk2>' +
    '<a:lt2><a:srgbClr val="F2F2F2"/></a:lt2><a:accent1><a:srgbClr val="D9824B"/></a:accent1>' +
    '<a:accent2><a:srgbClr val="2E7D5B"/></a:accent2><a:accent3><a:srgbClr val="5B7C99"/></a:accent3>' +
    '<a:accent4><a:srgbClr val="8A6D3B"/></a:accent4><a:accent5><a:srgbClr val="6B5B95"/></a:accent5>' +
    '<a:accent6><a:srgbClr val="88B04B"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink>' +
    '<a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>' +
    '<a:fontScheme name="PDFify"><a:majorFont><a:latin typeface="Calibri"/></a:majorFont>' +
    '<a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme>' +
    '<a:fmtScheme name="PDFify"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
    '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
    '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
    "</a:themeElements></a:theme>");

  images.forEach((image, i) => {
    const mediaName = `image${i + 1}.${image.ext}`;
    files[`ppt/media/${mediaName}`] = image.bytes;
    const scale = Math.min(slideW / image.width, slideH / image.height);
    const cx = Math.round(image.width * scale), cy = Math.round(image.height * scale);
    const x = Math.round((slideW - cx) / 2), y = Math.round((slideH - cy) / 2);
    files[`ppt/slides/slide${i + 1}.xml`] = xmlBytes(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      "<p:cSld><p:spTree>" +
      "<p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>" +
      "<p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/>" +
      "<a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr>" +
      `<p:pic><p:nvPicPr><p:cNvPr id="2" name="${xmlEscape(title || "Image")} ${i + 1}"/>` +
      "<p:cNvPicPr><a:picLocks noChangeAspect=\"1\"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>" +
      '<p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
      `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>' +
      "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>");
    files[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = xmlBytes(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${mediaName}"/>` +
      "</Relationships>");
  });
  return zipSync(files, { level: 6 });
}

function buildDocx({ paragraphs = [], images = [], title = "" }) {
  const files = {};
  files["[Content_Types].xml"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="png" ContentType="image/png"/>' +
    '<Default Extension="jpg" ContentType="image/jpeg"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    "</Types>");
  files["_rels/.rels"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    "</Relationships>");
  const pageW = 595.28, margin = 48;
  const maxW = (pageW - margin * 2) * 12700;
  const body = [];
  if (title) {
    body.push(`<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr>` +
      `<w:t xml:space="preserve">${xmlEscape(title)}</w:t></w:r></w:p>`);
  }
  for (const paragraph of paragraphs) {
    body.push(`<w:p><w:r><w:t xml:space="preserve">${xmlEscape(paragraph)}</w:t></w:r></w:p>`);
  }
  images.forEach((image, i) => {
    const scale = Math.min(1, maxW / (image.width * 9525));
    const cx = Math.round(image.width * 9525 * scale);
    const cy = Math.round(image.height * 9525 * scale);
    body.push(
      "<w:p><w:pPr><w:jc w:val=\"center\"/></w:pPr><w:r><w:drawing>" +
      '<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0">' +
      `<wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${i + 1}" name="Image ${i + 1}"/>` +
      '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      `<pic:nvPicPr><pic:cNvPr id="${i + 1}" name="image${i + 1}.${image.ext}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="rId${i + 1}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>` +
      "<a:stretch><a:fillRect/></a:stretch></pic:blipFill>" +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
      "</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>");
  });
  files["word/document.xml"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    body.join("") +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="960" w:right="960" w:bottom="960" w:left="960"/></w:sectPr>' +
    "</w:body></w:document>");
  files["word/_rels/document.xml.rels"] = xmlBytes(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    images.map((image, i) =>
      `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${i + 1}.${image.ext}"/>`).join("") +
    "</Relationships>");
  images.forEach((image, i) => {
    files[`word/media/image${i + 1}.${image.ext}`] = image.bytes;
  });
  return zipSync(files, { level: 6 });
}

// ------------------------------------------- ZIP / Office input handling
// Guarded unzip: entry count, per-entry and total size, compression ratio,
// path traversal and executable extensions are all checked before use.

const BLOCKED_EXTENSIONS = new Set([
  "exe", "dll", "bat", "cmd", "com", "scr", "msi", "ps1", "vbs", "js",
  "jar", "apk", "sh", "elf", "so", "dylib",
]);

function unzipSafe(bytes, { maxEntries = 100, maxTotal = 50 * 1024 * 1024 } = {}) {
  let total = 0;
  let count = 0;
  const entries = unzipSync(bytes, {
    filter(file) {
      count++;
      if (count > maxEntries) return false;
      if (file.originalSize > 20 * 1024 * 1024) return false;
      total += file.originalSize;
      if (total > maxTotal) return false;
      if (file.size > 0 && file.originalSize / file.size > 200) return false;
      return true;
    },
  });
  const safe = {};
  for (const [name, data] of Object.entries(entries)) {
    const clean = name.replace(/\\/g, "/").split("/").filter((part) => part && part !== "." && part !== "..").join("/");
    if (!clean || clean.endsWith("/")) continue;
    safe[clean] = data;
  }
  return safe;
}

function xmlTextExtract(xml, tagPattern) {
  const texts = [];
  const regex = new RegExp(`<${tagPattern}[^>]*>([^<]*)</${tagPattern}>`, "g");
  let match;
  while ((match = regex.exec(xml)) !== null) {
    texts.push(match[1]
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'").replace(/&amp;/g, "&"));
  }
  return texts;
}

function officeExtract(bytes, format) {
  const entries = unzipSafe(bytes);
  const decoder = new TextDecoder();
  const images = [];
  const paragraphs = [];
  for (const [name, data] of Object.entries(entries)) {
    const ext = extOf(name);
    if (/\/(media)\//.test(name) && ["png", "jpg", "gif", "bmp", "tiff", "webp"].includes(ext)) {
      images.push({ name, bytes: data, ext });
    }
  }
  if (format === "docx" && entries["word/document.xml"]) {
    const xml = decoder.decode(entries["word/document.xml"]);
    for (const para of xml.split(/<\/w:p>/)) {
      const text = xmlTextExtract(para, "w:t").join("");
      if (text.trim()) paragraphs.push(text);
    }
  } else if (format === "pptx") {
    const slideNames = Object.keys(entries)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    slideNames.forEach((name, i) => {
      const texts = xmlTextExtract(decoder.decode(entries[name]), "a:t");
      if (texts.length) paragraphs.push(`--- Slide ${i + 1} ---\n${texts.join("\n")}`);
    });
  } else if (format === "xlsx") {
    const shared = entries["xl/sharedStrings.xml"]
      ? xmlTextExtract(decoder.decode(entries["xl/sharedStrings.xml"]), "t") : [];
    const sheetNames = Object.keys(entries)
      .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const name of sheetNames) {
      const xml = decoder.decode(entries[name]);
      for (const row of xml.split(/<\/row>/)) {
        const cells = [];
        const cellRegex = /<c[^>]*(?:t="([^"]*)")?[^>]*>(?:<v>([^<]*)<\/v>|<is>.*?<t[^>]*>([^<]*)<\/t>.*?<\/is>)?<\/c>/g;
        let match;
        while ((match = cellRegex.exec(row)) !== null) {
          const [, type, value, inline] = match;
          if (inline !== undefined) cells.push(inline);
          else if (value === undefined) cells.push("");
          else if (type === "s") cells.push(shared[parseInt(value, 10)] || "");
          else cells.push(value);
        }
        if (cells.some((cell) => cell !== "")) {
          paragraphs.push(cells.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(","));
        }
      }
    }
  }
  return { entries, images, paragraphs };
}

// Optional Hugging Face helper for heavy work (OCR, PDF->images, AVIF/HEIC,
// Office->PDF). Cloudflare stays the only Telegram-facing host; the helper
// is called with a shared secret and returns result bytes directly.
async function hfConvert(env, operation, bytes, filename, options = {}) {
  if (!env.HF_SPACE_URL || !env.HF_SHARED_SECRET) {
    throw new Error("هذه الخدمة الثقيلة تحتاج ربط Hugging Face Space، وهو غير مفعّل بعد على هذا البوت");
  }
  const form = new FormData();
  form.append("operation", operation);
  form.append("options", JSON.stringify(options));
  form.append("file", new Blob([bytes]), filename);
  const res = await fetch(`${env.HF_SPACE_URL.replace(/\/$/, "")}/convert`, {
    method: "POST",
    headers: { "X-PDFify-Key": env.HF_SHARED_SECRET },
    body: form,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`خدمة Hugging Face ردت بخطأ ${res.status}: ${detail.slice(0, 160)}`);
  }
  const result = new Uint8Array(await res.arrayBuffer());
  if (result.length > 49 * 1024 * 1024) throw new Error("النتيجة أكبر من حد إرسال تلجرام");
  return {
    bytes: result,
    filename: res.headers.get("X-Result-Filename") || filename,
    contentType: res.headers.get("Content-Type") || "",
  };
}


// ------------------------------------------------- Per-user ordered queue
// One state object per user. applyStoreOp is the single place that mutates
// it; the Durable Object serializes calls so concurrent album uploads can
// never overwrite each other. KV is only a fallback if the DO binding is
// missing (best effort, racy under concurrency).

function defaultState() {
  return {
    images: [], pdfs: [], files: [], awaiting: null, logo: null, job: null,
    menus: {}, menuCounts: {}, outputName: null, watermarkOpacity: 0.35,
    lastReportAt: 0, jobWindow: { start: 0, count: 0 },
    decryptWindow: { start: 0, count: 0 }, recentUpdates: [],
    urlWindow: { start: 0, count: 0 }, sourceWindow: { start: 0, count: 0 },
  };
}

function pruneBatch(items, now) {
  return (items || []).filter((item) => !item.added_at || now - item.added_at < BATCH_TTL_MS);
}

function sortBatch(items) {
  items.sort((a, b) => (a.date - b.date) || (a.message_id - b.message_id));
  return items;
}

function kindKey(kind) {
  return kind === "pdf" ? "pdfs" : kind === "file" ? "files" : "images";
}
function kindLimit(kind) {
  return kind === "image" ? MAX_IMAGES : kind === "pdf" ? MAX_PDFS : MAX_FILES;
}

function applyStoreOp(data, op, args) {
  const now = Date.now();
  // Migrate older state shapes in place.
  Object.assign(data, { ...defaultState(), ...data });
  switch (op) {
    case "checkUpdate": {
      if (!args.updateId) return { duplicate: false };
      if (data.recentUpdates.includes(args.updateId)) return { duplicate: true };
      data.recentUpdates = [...data.recentUpdates.slice(-99), args.updateId];
      return { duplicate: false };
    }
    case "add": {
      const key = kindKey(args.kind);
      data[key] = pruneBatch(data[key], now);
      if (data[key].some((item) => item.message_id === args.item.message_id)) {
        return { added: false, duplicate: true, count: data[key].length, items: data[key] };
      }
      const limit = kindLimit(args.kind);
      if (data[key].length >= limit) {
        return { added: false, full: true, limit, count: data[key].length, items: data[key] };
      }
      const totalBytes = data[key].reduce((sum, item) => sum + (item.file_size || 0), 0)
        + (args.item.file_size || 0);
      if (totalBytes > MAX_BATCH_BYTES) {
        return { added: false, tooBig: true, count: data[key].length, items: data[key] };
      }
      data[key].push({ ...args.item, kind: args.kind, added_at: now });
      sortBatch(data[key]);
      return { added: true, count: data[key].length, items: data[key] };
    }
    case "get": {
      const key = kindKey(args.kind);
      data[key] = pruneBatch(data[key], now);
      return {
        items: sortBatch([...data[key]]), count: data[key].length,
        outputName: data.outputName, watermarkOpacity: data.watermarkOpacity,
        hasLogo: Boolean(data.logo),
      };
    }
    case "snapshot":
      data.images = pruneBatch(data.images, now);
      data.pdfs = pruneBatch(data.pdfs, now);
      data.files = pruneBatch(data.files, now);
      return {
        images: sortBatch([...data.images]), pdfs: sortBatch([...data.pdfs]),
        files: sortBatch([...data.files]),
        awaiting: data.awaiting, hasLogo: Boolean(data.logo),
        outputName: data.outputName, watermarkOpacity: data.watermarkOpacity,
        jobActive: Boolean(data.job && now - data.job.started_at < JOB_TTL_MS),
      };
    case "clear": {
      const kinds = args.kind ? [args.kind] : ["image", "pdf", "file"];
      for (const kind of kinds) {
        data[kindKey(kind)] = [];
        delete data.menus[kind];
        delete data.menuCounts[kind];
      }
      if (!args.kind) { data.awaiting = null; data.outputName = null; }
      return { ok: true };
    }
    case "undo": {
      const candidates = ["images", "pdfs", "files"]
        .filter((key) => data[key].length)
        .sort((a, b) => data[b][data[b].length - 1].added_at - data[a][data[a].length - 1].added_at);
      if (!candidates.length) return { removed: null, images: 0, pdfs: 0, files: 0 };
      const key = candidates[0];
      const removed = data[key].pop();
      delete data.menuCounts[removed.kind];
      return {
        removed, images: data.images.length, pdfs: data.pdfs.length, files: data.files.length,
      };
    }
    case "setMenu":
      data.menus[args.kind] = args.messageId;
      data.menuCounts[args.kind] = args.count;
      return { ok: true };
    case "getMenu":
      return { messageId: data.menus[args.kind] || null, count: data.menuCounts[args.kind] || 0 };
    case "setAwaiting":
      data.awaiting = { ...args.awaiting, createdAt: now };
      return { ok: true };
    case "peekAwaiting": {
      if (data.awaiting && now - (data.awaiting.createdAt || 0) > 5 * 60 * 1000) {
        data.awaiting = null;
      }
      return { awaiting: data.awaiting };
    }
    case "takeAwaiting": {
      let awaiting = data.awaiting;
      if (awaiting && now - (awaiting.createdAt || 0) > 5 * 60 * 1000) awaiting = null;
      data.awaiting = null;
      return { awaiting };
    }
    case "setLogo":
      data.logo = args.logo;
      return { ok: true };
    case "getLogo":
      return { logo: data.logo };
    case "clearLogo":
      data.logo = null;
      return { ok: true };
    case "setOutputName":
      data.outputName = args.name || null;
      return { ok: true, outputName: data.outputName };
    case "setOpacity":
      data.watermarkOpacity = Math.min(1, Math.max(0.05, Number(args.opacity) || 0.35));
      return { ok: true, watermarkOpacity: data.watermarkOpacity };
    case "reportCheck": {
      const waitMs = REPORT_COOLDOWN_MS - (now - (data.lastReportAt || 0));
      if (waitMs > 0 && !args.consume) {
        return { allowed: false, waitMinutes: Math.ceil(waitMs / 60000) };
      }
      if (args.consume) {
        if (waitMs > 0) return { allowed: false, waitMinutes: Math.ceil(waitMs / 60000) };
        data.lastReportAt = now;
      }
      return { allowed: true };
    }
    case "urlImportCheck": {
      if (now - data.urlWindow.start > 3600 * 1000) {
        data.urlWindow = { start: now, count: 0 };
      }
      if (data.urlWindow.count >= URL_IMPORTS_PER_HOUR) {
        return {
          allowed: false,
          waitMinutes: Math.max(1, Math.ceil((data.urlWindow.start + 3600 * 1000 - now) / 60000)),
        };
      }
      data.urlWindow.count++;
      return { allowed: true };
    }
    case "sourceCheck": {
      if (!data.sourceWindow) data.sourceWindow = { start: 0, count: 0 };
      if (now - data.sourceWindow.start > 3600 * 1000) {
        data.sourceWindow = { start: now, count: 0 };
      }
      if (data.sourceWindow.count >= SOURCE_SENDS_PER_HOUR) {
        return {
          allowed: false,
          waitMinutes: Math.max(1, Math.ceil((data.sourceWindow.start + 3600 * 1000 - now) / 60000)),
        };
      }
      data.sourceWindow.count++;
      return { allowed: true };
    }
    case "reset": {
      const fresh = defaultState();
      for (const key of Object.keys(data)) delete data[key];
      Object.assign(data, fresh);
      return { ok: true };
    }
    case "startJob": {
      if (data.job && now - data.job.started_at < JOB_TTL_MS) {
        return { ok: false, active: true, action: data.job.action };
      }
      // Rate limit: at most 120 jobs per hour per user (few real users,
      // this only stops abuse loops from draining the free quota).
      if (now - data.jobWindow.start > 3600 * 1000) {
        data.jobWindow = { start: now, count: 0 };
      }
      if (data.jobWindow.count >= 120) {
        return { ok: false, rateLimited: true };
      }
      if (args.job.action === "pdf:decrypt") {
        if (now - data.decryptWindow.start > 3600 * 1000) {
          data.decryptWindow = { start: now, count: 0 };
        }
        if (data.decryptWindow.count >= 10) {
          return { ok: false, rateLimited: true, decrypt: true };
        }
        data.decryptWindow.count++;
      }
      data.jobWindow.count++;
      const outputName = data.outputName;
      data.outputName = null;
      data.job = {
        ...args.job, outputName, index: 0, claimedIndex: -1, claimAt: 0,
        claimToken: null, done: 0, failed: 0, failedIds: [], started_at: now,
      };
      return { ok: true, outputName };
    }
    case "jobClaim": {
      const job = data.job;
      if (!job || job.id !== args.jobId) return { missing: true };
      if (job.index >= job.items.length) return { finished: true, job };
      if (job.claimedIndex === job.index && now - job.claimAt < CLAIM_TTL_MS) {
        return { busy: true, job };
      }
      job.claimedIndex = job.index;
      job.claimAt = now;
      job.claimToken = `${now}-${Math.random().toString(36).slice(2, 12)}`;
      return {
        job, item: job.items[job.index], index: job.index,
        total: job.items.length, claimToken: job.claimToken,
      };
    }
    case "jobAdvance": {
      const job = data.job;
      if (!job || job.id !== args.jobId) return { missing: true };
      if (args.claimToken && job.claimToken && args.claimToken !== job.claimToken) {
        return { stale: true };
      }
      if (args.ok) {
        job.done++;
      } else {
        job.failed++;
        if (job.mode === "combined") job.failedIds = job.items.map((item) => item.message_id);
        else if (args.itemId) job.failedIds.push(args.itemId);
      }
      job.index = job.mode === "combined" ? job.items.length : job.index + 1;
      job.claimedIndex = -1;
      job.claimAt = 0;
      job.claimToken = null;
      return { more: job.index < job.items.length, done: job.done, failed: job.failed, total: job.items.length };
    }
    case "jobFinish": {
      const job = data.job;
      if (!job || job.id !== args.jobId) return { missing: true };
      const key = kindKey(job.kind);
      // Info is non-destructive and failed files stay queued for a retry;
      // only successfully processed files leave the queue.
      const keepAll = job.action.endsWith(":info");
      const failedIds = new Set(job.failedIds || []);
      const processedIds = new Set(job.items
        .filter((item) => !keepAll && !failedIds.has(item.message_id))
        .map((item) => item.message_id));
      data[key] = data[key].filter((item) => !processedIds.has(item.message_id));
      delete data.menuCounts[job.kind];
      const summary = { done: job.done, failed: job.failed, total: job.items.length, remaining: data[key].length, kind: job.kind };
      data.job = null;
      return summary;
    }
    case "jobAbort": {
      const had = Boolean(data.job);
      data.job = null;
      return { ok: true, had };
    }
    default:
      return { ok: false, error: "unknown op" };
  }
}

export class BatchQueue {
  async alarm() {
    // Idle user state (queues, logo, settings) is deleted after 30 days.
    try { await this.state.storage.deleteAll(); } catch { /* ignore */ }
    this.data = null;
  }

  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.data = null;
    this.chain = Promise.resolve();
  }

  async fetch(request) {
    const run = async () => {
      if (!this.data) {
        this.data = (await this.state.storage.get("state")) || defaultState();
      }
      const body = await request.json().catch(() => ({}));
      const { op, ...args } = body;
      const before = JSON.stringify(this.data);
      const result = applyStoreOp(this.data, op, args);
      if (JSON.stringify(this.data) !== before) {
        await this.state.storage.put("state", this.data);
        try {
          const alarm = await this.state.storage.getAlarm();
          if (!alarm) await this.state.storage.setAlarm(Date.now() + 30 * 24 * 3600 * 1000);
        } catch { /* alarms optional in tests */ }
      }
      return json(result);
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => {});
    return result;
  }
}

async function storeCall(env, userId, op, args = {}) {
  if (env.BATCH) {
    const stub = env.BATCH.get(env.BATCH.idFromName(String(userId)));
    const res = await stub.fetch("https://batch/op", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op, ...args }),
    });
    return res.json();
  }
  if (env.ALLOW_KV_FALLBACK !== "1") {
    throw new Error("قائمة الانتظار غير متاحة مؤقتاً (Durable Object غير مربوط)");
  }
  const key = `batch2:${userId}`;
  const raw = await env.QUEUE.get(key);
  const data = raw ? { ...defaultState(), ...JSON.parse(raw) } : defaultState();
  const result = applyStoreOp(data, op, args);
  await env.QUEUE.put(key, JSON.stringify(data), { expirationTtl: 86400 });
  return result;
}


// --------------------------------------------------------------------- Menus
// Beginner-first hierarchy: two big choices first (documents vs image
// formats), then submenus. The source format is detected automatically and
// never offered as a conversion target, to avoid confusion.

const HELP = `أهلاً بيك في PDFify 🤖 بوت الصور وPDF والملفات.

شلون يشتغل؟ ببساطة:
1️⃣ أرسل صورة أو عدة صور أو ملف PDF أو مستند.
2️⃣ تظهر لك أزرار، اختر شنو تريد.
3️⃣ توصلك النتيجة جاهزة، وبالترتيب نفسه إذا أرسلت عدة ملفات.

🔗 ملف كبير أكبر من 20MB؟ أرسل رابطه المباشر (أو /url وبعده الرابط) وأنا أنزّله بنفسي لحد 60MB، وروابط Google Drive العامة مدعومة.

📷 الصور: تحويل بين JPG وPNG وWEBP وGIF وBMP وTIFF وICO وPPM، دمجها PDF أو بوربوينت PPTX أو وورد DOCX، ضغط ذكي يحافظ على الجودة، علامة مائية بنص أو شعار وبشفافية تختارها، تنظيف مسح، ملصق، تدوير، قص، ZIP.
📄 PDF: دمج، تقسيم، استخراج وحذف وعكس صفحات، أرقام صفحات، علامة مائية، ضغط، حماية وفك حماية بكلمة سر، استخراج الصور، وأدوات متقدمة.
🗂 ملفات: DOCX وPPTX وXLSX وTXT وZIP وCSV — تحويل واستخراج نص وصور وضغط.

أوامر سريعة (موجودة أيضاً بالزر الجانبي ☰ بجانب مربع الكتابة):
/url استيراد ملف من رابط • /queue الملفات المنتظرة • /undo حذف آخر ملف • /clear مسح القائمة
/name تسمية الملف الناتج • /logo تعيين شعار • /report إرسال شكوى أو خطأ
/formats الصيغ المدعومة • /source الكود المفتوح المصدر

حد الملف المرسل مباشرة 20MB (حد تلجرام للبوتات)، ومن رابط لحد 60MB.`;

const FORMAT_LABELS = {
  jpg: "JPG", png: "PNG", webp: "WEBP", gif: "GIF", bmp: "BMP",
  tiff: "TIFF", ico: "ICO", ppm: "PPM", avif: "AVIF", heic: "HEIC",
  svg: "SVG", pdf: "PDF", pptx: "PPTX", docx: "DOCX", xlsx: "XLSX",
  txt: "TXT", csv: "CSV", md: "MD", zip: "ZIP",
};

function sourceFormats(items) {
  return [...new Set(items.map((item) => item.format).filter(Boolean))];
}

function menuText(kind, items, outputName) {
  const list = items.map((item, i) => {
    const format = item.format ? ` (${FORMAT_LABELS[item.format] || item.format.toUpperCase()})` : "";
    return `${i + 1}. ${displayName(item)}${format}`;
  }).join("\n");
  const noun = kind === "pdf" ? "ملف PDF" : kind === "file" ? "ملف" : "صورة";
  const head = items.length === 1
    ? `وصلت ${noun} وحدة ✅ تعرّفت على صيغتها تلقائياً.`
    : `وصلت ${items.length} ${kind === "image" ? "صور" : "ملفات"} ✅ محفوظة بهذا الترتيب وتنعالج كلها:`;
  const nameLine = outputName ? `\n✏️ اسم الملف الناتج: ${outputName}` : "";
  return `${head}\n${list}${nameLine}\n\nاختر شنو تريد تسوي 👇 (تكدر ترسل ملفات بعد قبل الاختيار)`;
}

function backRow(kind) {
  return [{ text: "⬅️ رجوع للقائمة الرئيسية", callback_data: `menu:${kind}:main` }];
}

function menuKeyboard(kind, items, view = "main") {
  const count = items.length;
  const sources = sourceFormats(items);
  if (kind === "image") {
    if (view === "pagesize") {
      // Paper sizes adapted from telegram-utils-bot's normalize_pdf_page_size
      // (MIT) and ilovepdf's formatPDF (Apache-2.0): fit each image on the
      // chosen sheet, preserving orientation.
      return [
        [{ text: "📄 A4 (الأشهر)", callback_data: "img:pdf_page:a4" },
         { text: "📄 A5 (صغير)", callback_data: "img:pdf_page:a5" }],
        [{ text: "📄 A3 (كبير)", callback_data: "img:pdf_page:a3" },
         { text: "📄 Letter", callback_data: "img:pdf_page:letter" }],
        [{ text: "📄 Legal (طويل)", callback_data: "img:pdf_page:legal" },
         { text: "📄 بحجم الصورة نفسه", callback_data: "img:pdf_all" }],
        backRow(kind),
      ];
    }
    if (view === "docs") {
      return [
        [{ text: count > 1 ? "📄 دمجها PDF واحد" : "📄 تحويل PDF", callback_data: "img:pdf_all" },
         { text: "📐 PDF بحجم صفحة…", callback_data: "menu:image:pagesize" }],
        [{ text: "📊 بوربوينت PPTX", callback_data: "img:pptx" },
         { text: "📝 وورد DOCX", callback_data: "img:docx" }],
        [{ text: "كل صورة PDF وحدها", callback_data: "img:pdf_each" },
         { text: "🗜 الكل ZIP", callback_data: "img:zip" }],
        backRow(kind),
      ];
    }
    if (view === "formats") {
      const targets = [...IMAGE_FORMATS, "avif"]
        .filter((format) => !(sources.length === 1 && sources[0] === format));
      const rows = [];
      for (let i = 0; i < targets.length; i += 2) {
        rows.push(targets.slice(i, i + 2).map((format) => ({
          text: `تحويل ${FORMAT_LABELS[format]}`,
          callback_data: `img:fmt:${format}`,
        })));
      }
      rows.push(backRow(kind));
      return rows;
    }
    if (view === "edit") {
      return [
        [{ text: "أبيض وأسود", callback_data: "img:gray" }, { text: "تنظيف مسح 📄", callback_data: "img:scan" }],
        [{ text: "تصغير للنصف", callback_data: "img:half" }, { text: "عرض مخصص…", callback_data: "img:width" }],
        [{ text: "ملصق 512", callback_data: "img:sticker" }, { text: "قص مربع", callback_data: "img:square" }],
        [{ text: "تدوير 90°", callback_data: "img:rot" }, { text: "قلب أفقي", callback_data: "img:flip" }],
        [{ text: "قص الحواف البيضاء", callback_data: "img:cropwhite" }, { text: "معلومات الصورة", callback_data: "img:info" }],
        backRow(kind),
      ];
    }
    if (view === "compress") {
      return [
        [{ text: "🗜 ضغط خفيف (أعلى جودة)", callback_data: "img:compress:high" }],
        [{ text: "🗜 ضغط متوازن (موصى به)", callback_data: "img:compress:balanced" }],
        [{ text: "🗜 ضغط قوي (أصغر حجم)", callback_data: "img:compress:strong" }],
        backRow(kind),
      ];
    }
    if (view === "watermark") {
      return [
        [{ text: "💧 علامة نصية…", callback_data: "img:wmtext" },
         { text: "💧 علامة شعار", callback_data: "img:logo" }],
        [{ text: "🎚 درجة الشفافية…", callback_data: "menu:image:opacity" },
         { text: "تعيين الشعار /logo", callback_data: "sys:setlogo" }],
        backRow(kind),
      ];
    }
    if (view === "opacity") {
      return [
        [10, 25, 50].map((v) => ({ text: `شفافية ${v}%`, callback_data: `sys:opacity:${v}` })),
        [75, 90].map((v) => ({ text: `شفافية ${v}%`, callback_data: `sys:opacity:${v}` })),
        [{ text: "⬅️ رجوع للعلامة المائية", callback_data: "menu:image:watermark" }],
      ];
    }
    return [
      [{ text: count > 1 ? `📄 تحويل PDF (${count} صور)` : "📄 تحويل إلى PDF", callback_data: "img:pdf_all" },
       { text: "🖼 تغيير الصيغة", callback_data: "menu:image:formats" }],
      [{ text: "🗜 ضغط الصورة", callback_data: "menu:image:compress" },
       { text: "📐 حجم صفحة PDF", callback_data: "menu:image:pagesize" }],
      [{ text: "📊 بوربوينت ومستندات", callback_data: "menu:image:docs" },
       { text: "✏️ تعديل الصورة", callback_data: "menu:image:edit" }],
      [{ text: "💧 علامة مائية", callback_data: "menu:image:watermark" },
       { text: "✏️ اسم الملف الناتج", callback_data: "sys:name" }],
      [{ text: "ℹ️ معلومات", callback_data: "img:info" },
       { text: "🗑 مسح القائمة", callback_data: "sys:clear:image" }],
    ];
  }

  if (kind === "pdf") {
    if (view === "pages") {
      return [
        [{ text: "استخراج صفحات…", callback_data: "pdf:extract" }, { text: "حذف صفحات…", callback_data: "pdf:delete" }],
        [{ text: "عكس ترتيب الصفحات", callback_data: "pdf:reverse" }, { text: "أول صفحة فقط", callback_data: "pdf:first" }],
        [{ text: "تدوير 90°", callback_data: "pdf:rot90" }, { text: "تدوير 180°", callback_data: "pdf:rot180" }],
        [{ text: "أرقام صفحات", callback_data: "pdf:numbers" }, { text: "صفحتين بورقة", callback_data: "pdf:nup2" }],
        [{ text: "4 صفحات بورقة", callback_data: "pdf:nup4" }, { text: "ترويسة وتذييل…", callback_data: "pdf:headerfooter" }],
        backRow(kind),
      ];
    }
    if (view === "compress") {
      return [
        [{ text: "🗜 ضغط خفيف (أعلى جودة)", callback_data: "pdf:compress:high" }],
        [{ text: "🗜 ضغط متوازن (موصى به)", callback_data: "pdf:compress:balanced" }],
        [{ text: "🗜 ضغط قوي (أصغر حجم)", callback_data: "pdf:compress:strong" }],
        backRow(kind),
      ];
    }
    if (view === "watermark") {
      return [
        [{ text: "💧 علامة نصية…", callback_data: "pdf:watermark" },
         { text: "💧 علامة شعار", callback_data: "pdf:logowm" }],
        [{ text: "🎚 درجة الشفافية…", callback_data: "menu:pdf:opacity" },
         { text: "تعيين الشعار /logo", callback_data: "sys:setlogo" }],
        backRow(kind),
      ];
    }
    if (view === "opacity") {
      return [
        [10, 25, 50].map((v) => ({ text: `شفافية ${v}%`, callback_data: `sys:opacity:${v}` })),
        [75, 90].map((v) => ({ text: `شفافية ${v}%`, callback_data: `sys:opacity:${v}` })),
        [{ text: "⬅️ رجوع للعلامة المائية", callback_data: "menu:pdf:watermark" }],
      ];
    }
    if (view === "advanced") {
      return [
        [{ text: "تحجيم A4", callback_data: "pdf:a4" }, { text: "قص هوامش", callback_data: "pdf:crop" }],
        [{ text: "تسمية وبيانات…", callback_data: "pdf:rename" }, { text: "حذف الروابط", callback_data: "pdf:nolinks" }],
        [{ text: "تنظيف الخصوصية", callback_data: "pdf:sanitize" }, { text: "إصلاح الملف", callback_data: "pdf:repair" }],
        [{ text: "استخراج الصور المضمّنة", callback_data: "pdf:images" }, { text: "تقسيم ZIP", callback_data: "pdf:splitzip" }],
        [{ text: "PDF إلى صور (خدمة ثقيلة)", callback_data: "pdf:toimages" },
         { text: "OCR استخراج نص (ثقيلة)", callback_data: "pdf:ocr" }],
        backRow(kind),
      ];
    }
    return [
      [{ text: count > 1 ? `📚 دمج الكل (${count}) في ملف واحد` : "📚 دمج مع ملفات أخرى", callback_data: "pdf:merge" }],
      [{ text: "✂️ تقسيم كل صفحة", callback_data: "pdf:split" },
       { text: "📑 ترتيب وصفحات", callback_data: "menu:pdf:pages" }],
      [{ text: "🗜 ضغط ذكي", callback_data: "menu:pdf:compress" },
       { text: "💧 علامة مائية", callback_data: "menu:pdf:watermark" }],
      [{ text: "🔒 حماية بكلمة سر…", callback_data: "pdf:encrypt" },
       { text: "🔓 فك الحماية…", callback_data: "pdf:decrypt" }],
      [{ text: "🛠 أدوات متقدمة", callback_data: "menu:pdf:advanced" },
       { text: "✏️ اسم الملف الناتج", callback_data: "sys:name" }],
      [{ text: "ℹ️ معلومات", callback_data: "pdf:info" },
       { text: "🗑 مسح القائمة", callback_data: "sys:clear:pdf" }],
    ];
  }

  // Generic files: DOCX/PPTX/XLSX/TXT/CSV/MD/ZIP/SVG/HEIC/AVIF
  const formats = sources;
  const rows = [
    [{ text: "ℹ️ معلومات الملف", callback_data: "file:info" },
     { text: "✏️ اسم الملف الناتج", callback_data: "sys:name" }],
  ];
  if (!formats.includes("pdf")) {
    rows.push([{ text: "📄 تحويل إلى PDF", callback_data: "file:pdf" },
               { text: "📝 استخراج النص TXT", callback_data: "file:txt" }]);
  }
  if (formats.some((f) => ["docx", "pptx", "zip"].includes(f))) {
    rows.push([{ text: "🖼 استخراج الصور", callback_data: "file:images" },
               { text: "📦 فك المحتويات", callback_data: "file:extract" }]);
  }
  if (formats.some((f) => ["txt", "md", "csv"].includes(f))) {
    rows.push([{ text: "📝 تحويل وورد DOCX", callback_data: "file:docx" }]);
  }
  if (formats.includes("part")) {
    rows.push([{ text: "دمج الملفات بملف واحد", callback_data: "file:mergeparts" }]);
  }
  rows.push([{ text: "🗜 ضغط ZIP", callback_data: "file:compress" },
             { text: "🗑 مسح القائمة", callback_data: "sys:clear:file" }]);
  return rows;
}

async function showMenu(env, chatId, userId, kind, view = "main", fresh = false) {
  const { items, outputName } = await storeCall(env, userId, "get", { kind });
  if (!items.length) return null;
  const text = menuText(kind, items, outputName);
  const reply_markup = { inline_keyboard: menuKeyboard(kind, items, view) };
  const menu = await storeCall(env, userId, "getMenu", { kind });
  if (fresh && menu.messageId) {
    // A new file arrived: remove the old menu and send a new one under
    // the file, so the user always sees the options right away.
    await tgCall(env, "deleteMessage", { chat_id: chatId, message_id: menu.messageId })
      .catch(() => null);
  } else if (menu.messageId) {
    const edited = await tgCall(env, "editMessageText", {
      chat_id: chatId, message_id: menu.messageId, text, reply_markup,
    });
    if (edited.ok) {
      await storeCall(env, userId, "setMenu", { kind, messageId: menu.messageId, count: items.length });
      return edited;
    }
  }
  const sent = await tgCall(env, "sendMessage", { chat_id: chatId, text, reply_markup });
  if (sent.ok && sent.result) {
    await storeCall(env, userId, "setMenu", { kind, messageId: sent.result.message_id, count: items.length });
  }
  return sent;
}

// A single photo/file gets its options menu immediately. Album uploads
// arrive as many near-simultaneous updates, so only those wait a beat
// for the final count; sending another file later replaces the menu
// with a fresh one showing the new count, until the user picks an action.
async function scheduleMenu(env, chatId, userId, kind, expectedCount, isAlbum) {
  if (isAlbum) await sleep(Number(env.MENU_DEBOUNCE_MS || 700));
  const { items } = await storeCall(env, userId, "get", { kind });
  if (!items.length) return;
  if (isAlbum && items.length !== expectedCount) return;
  await showMenu(env, chatId, userId, kind, "main", true);
}

// -------------------------------------------------------------- Job engine
// A job processes a snapshot of the queue in order. Per-file jobs chain
// one Worker invocation per file; combined jobs (merge, images→one PDF,
// ZIP) run in a single invocation because they produce one output.

const COMBINED_ACTIONS = new Set(["img:pdf_all", "img:pdf_a4", "img:zip", "img:pptx", "img:docx", "pdf:merge", "file:mergeparts"]);
const isCombinedAction = (action) =>
  COMBINED_ACTIONS.has(action) || action.startsWith("img:pdf_page:");
const PROMPT_ACTIONS = {
  "img:width": { kind: "image", prompt: "أرسل العرض المطلوب بالبكسل (مثال: 800). الارتفاع يتناسب تلقائياً. للإلغاء /cancel" },
  "pdf:extract": { kind: "pdf", prompt: "أرسل الصفحات المطلوب استخراجها، مثال: 1-3,5 أو حتى 3,1,2 لإعادة الترتيب. للإلغاء /cancel" },
  "pdf:delete": { kind: "pdf", prompt: "أرسل الصفحات المطلوب حذفها، مثال: 2,4-6. للإلغاء /cancel" },
  "pdf:watermark": { kind: "pdf", prompt: "أرسل نص العلامة المائية (حروف إنجليزية وأرقام فقط حالياً، مثال: Tecnodev). للإلغاء /cancel" },
  "pdf:rename": { kind: "pdf", prompt: "أرسل بصيغة: اسم الملف | العنوان | المؤلف\n(العنوان والمؤلف اختياريان، مثال: تقريري | My Report | Saif). للإلغاء /cancel" },
  "pdf:encrypt": { kind: "pdf", prompt: "أرسل كلمة السر لحماية الملف. ملاحظة: رسالتك تبقى في المحادثة، احذفها بعدها إن أردت. للإلغاء /cancel" },
  "pdf:decrypt": { kind: "pdf", prompt: "أرسل كلمة سر الملف لفك حمايته. ملاحظة: رسالتك تبقى في المحادثة، احذفها بعدها إن أردت. للإلغاء /cancel" },
  "img:wmtext": { kind: "image", prompt: "أرسل نص العلامة المائية (حروف إنجليزية وأرقام، مثال: Tecnodev). بعدها تختار درجة الشفافية. للإلغاء /cancel" },
  "pdf:headerfooter": { kind: "pdf", prompt: "أرسل بصيغة: الترويسة | التذييل\nوتكدر تستخدم {page} و{pages}. مثال: Tecnodev | Page {page} of {pages}. للإلغاء /cancel" },
};

function internalKey(env) {
  return env.INTERNAL_SECRET || env.WEBHOOK_SECRET || "";
}

function safeErrorText(error) {
  return String(error && error.message || error)
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot***")
    .replace(/https?:\/\/[^\s]*api\.telegram\.org[^\s]*/g, "telegram-api")
    .slice(0, 300);
}

async function triggerStep(env, origin, userId, jobId, secret = null) {
  const init = {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Internal-Key": internalKey(env) },
    body: JSON.stringify({ userId, jobId, secret }),
  };
  if (env.SELF) return env.SELF.fetch("https://self/internal/step", init);
  // Fallback only to our own workers.dev origin, never an arbitrary host,
  // so the internal key cannot leak to a foreign domain.
  const host = (() => { try { return new URL(origin).hostname; } catch { return ""; } })();
  if (!host.endsWith(".workers.dev")) throw new Error("خدمة المعالجة الداخلية غير مربوطة");
  return fetch(`${origin}/internal/step`, init);
}

async function startJob(env, { chatId, userId, kind, action, params = {}, origin }) {
  const { items } = await storeCall(env, userId, "get", { kind });
  if (!items.length) {
    await sendText(env, chatId, "القائمة فارغة. أرسل صورة أو ملفاً أولاً.");
    return false;
  }
  const totalBytes = items.reduce((sum, item) => sum + (item.file_size || 0), 0);
  if (isCombinedAction(action) && totalBytes > 60 * 1024 * 1024) {
    await sendText(env, chatId, "مجموع حجم الملفات أكبر من 60MB لهذه العملية المجمّعة. قسّمها على دفعتين.");
    return false;
  }
  if (action === "pdf:merge" && items.length < 2) {
    await sendText(env, chatId, "الدمج يحتاج ملفين على الأقل. أرسل ملفات PDF البقية (تنضاف للقائمة بالترتيب) وبعدين اضغط «دمج الكل».");
    return false;
  }
  const jobId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  // Passwords never enter Durable Object storage: they travel only in the
  // in-memory chain of /internal/step calls for this job.
  const { password, ...safeParams } = params;
  const started = await storeCall(env, userId, "startJob", {
    job: {
      id: jobId, kind, action, params: safeParams, chatId, origin,
      items, mode: isCombinedAction(action) ? "combined" : "each",
    },
  });
  if (!started.ok) {
    await sendText(env, chatId, started.rateLimited
      ? "وصلت حد العمليات لهذه الساعة. جرّب بعد شوية."
      : "في عملية جارية هسّه، انتظرها تخلص أولاً. للإيقاف /cancel");
    return false;
  }
  await tgCall(env, "sendChatAction", { chat_id: chatId, action: "upload_document" });
  if (items.length > 1) {
    await sendText(env, chatId, `⏳ جاري معالجة ${items.length} ملفات بالترتيب…`);
  }
  await triggerStep(env, origin, userId, jobId, password || null);
  return true;
}

async function processStep(env, userId, jobId, secret = null) {
  const claim = await storeCall(env, userId, "jobClaim", { jobId });
  if (claim.missing || claim.busy) return;
  const job = claim.job;
  if (claim.finished) {
    const summary = await storeCall(env, userId, "jobFinish", { jobId });
    await finishJobMessage(env, userId, job, summary);
    return;
  }
  let ok = true;
  const effectiveJob = secret
    ? { ...job, params: { ...job.params, password: secret } } : job;
  try {
    if (job.mode === "combined") {
      await processCombined(env, userId, effectiveJob);
    } else {
      await processItem(env, userId, effectiveJob, claim.item, claim.index, claim.total);
    }
  } catch (e) {
    ok = false;
    const label = job.mode === "combined" ? "العملية" : `الملف ${claim.index + 1} (${displayName(claim.item)})`;
    await sendText(env, job.chatId, `⚠️ فشل ${label}: ${safeErrorText(e)}`);
  }
  const advanced = await storeCall(env, userId, "jobAdvance", {
    jobId, ok, itemId: claim.item ? claim.item.message_id : null,
    claimToken: claim.claimToken,
  });
  if (advanced.missing || advanced.stale) return;
  if (advanced.more) {
    await triggerStep(env, job.origin, userId, jobId, secret);
  } else {
    const summary = await storeCall(env, userId, "jobFinish", { jobId });
    await finishJobMessage(env, userId, job, summary);
  }
}

async function finishJobMessage(env, userId, job, summary) {
  if (!summary || summary.missing) return;
  if (summary.total > 1 || summary.failed) {
    await sendText(env, job.chatId,
      `✅ خلصت: ${summary.done} من ${summary.total} نجحت${summary.failed ? `، و${summary.failed} فشلت` : ""}، وبالترتيب نفسه.`);
  }
  if (summary.remaining > 0) {
    await showMenu(env, job.chatId, userId, summary.kind);
  }
}

// ------------------------------------------------------------ Per-file work

function captionPrefix(index, total) {
  return total > 1 ? `${index + 1}/${total} • ` : "";
}

function outputBase(job, item, index, total) {
  if (job.outputName) {
    const clean = sanitizeName(job.outputName, "file");
    return total > 1 ? `${clean}-${String(index + 1).padStart(2, "0")}` : clean;
  }
  return baseName(item, index);
}

async function downloadAll(env, items, userId = null) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(4, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await downloadItemBytes(env, items[index], userId);
    }
  });
  await Promise.all(workers);
  return results;
}

// Embed any supported image into a PDF page without quality loss where
// possible: PNG/JPG bytes embed directly, other formats decode first.
async function embedImageForPdf(env, doc, bytes) {
  const dims = imageDims(bytes);
  const format = magicFormat(bytes);
  if (format === "png") return { embedded: await doc.embedPng(bytes), ...dims };
  if (format === "jpg") return { embedded: await doc.embedJpg(bytes), ...dims };
  const img = await decodeImageAsync(env, bytes);
  return { embedded: await doc.embedPng(encodePng(img)), width: img.width, height: img.height };
}

async function processItem(env, userId, job, item, index, total) {
  const sendDoc = (e2, c2, b2, f2, cap2) => sendDocumentBytes(e2, c2, b2, f2, cap2, userId);
  const chatId = job.chatId;
  const prefix = captionPrefix(index, total);
  const base = outputBase(job, item, index, total);
  let bytes = await downloadItemBytes(env, item, userId);
  const byteCap = item.source_url ? MAX_URL_BYTES : MAX_FILE_BYTES;
  if (bytes.length > byteCap) throw new Error(`الملف أكبر من حد ${fmtSize(byteCap)}`);
  const op = job.action;

  if (job.kind === "image") {
    const sourceFormat = magicFormat(bytes) || item.format;
    if (op === "img:info") {
      const dims = imageDims(bytes);
      await sendText(env, chatId,
        `${prefix}📷 ${displayName(item)}\nالصيغة: ${(FORMAT_LABELS[sourceFormat] || sourceFormat || "؟").toUpperCase()}\nالأبعاد: ${dims.width || "؟"}×${dims.height || "؟"}\nالحجم: ${fmtSize(bytes.length)}`);
      return;
    }
    // Formats Cloudflare cannot decode go to the Hugging Face helper.
    if (["avif", "heic", "svg"].includes(item.format) && !magicFormat(bytes)) {
      const converted = await hfConvert(env, "image-convert", bytes,
        item.file_name || `image.${item.format}`, { target: "png" });
      bytes = converted.bytes;
    }
    if (op === "img:pdf_each") {
      const doc = await PDFDocument.create();
      const { embedded, width, height } = await embedImageForPdf(env, doc, bytes);
      doc.addPage([width, height]).drawImage(embedded, { x: 0, y: 0, width, height });
      await sendDoc(env, chatId, await doc.save(), `${base}.pdf`, `${prefix}تحوّلت إلى PDF ✅`);
      return;
    }
    if (op.startsWith("img:fmt:")) {
      const target = op.slice("img:fmt:".length);
      if (target === sourceFormat) {
        throw new Error(`الصورة أصلاً ${FORMAT_LABELS[target]}، اختر صيغة ثانية`);
      }
      if (target === "avif") {
        const converted = await hfConvert(env, "image-convert", bytes,
          item.file_name || "image.png", { target: "avif", quality: 80 });
        return sendDoc(env, chatId, converted.bytes, `${base}.avif`,
          `${prefix}تم التحويل إلى AVIF ✅`);
      }
      const img = await decodeImageAsync(env, bytes);
      const out = await encodeImageAs(env, img, target, 92);
      return sendDoc(env, chatId, out, `${base}.${target}`,
        `${prefix}تم التحويل إلى ${FORMAT_LABELS[target]} ✅ (${fmtSize(bytes.length)} ← ${fmtSize(out.length)})`);
    }
    const img = await decodeImageAsync(env, bytes);
    const opacity = job.params.opacity ?? 0.35;
    switch (op) {
      case "img:png":
        return sendDoc(env, chatId, encodePng(img), `${base}.png`, `${prefix}تم التحويل إلى PNG ✅`);
      case "img:jpg":
        return sendDoc(env, chatId, encodeJpg(img, 92), `${base}.jpg`, `${prefix}تم التحويل إلى JPG ✅`);
      case "img:gray":
        return sendDoc(env, chatId, encodePng(grayscale(img)), `${base}-gray.png`, `${prefix}صارت أبيض وأسود ✅`);
      case "img:scan": {
        const work = Math.max(img.width, img.height) > 2400
          ? resizeBilinear(img, img.width * 2400 / Math.max(img.width, img.height),
              img.height * 2400 / Math.max(img.width, img.height))
          : img;
        return sendDoc(env, chatId, encodePng(scanClean(work)), `${base}-scan.png`, `${prefix}تنظّفت كمسح مستند ✅`);
      }
      case "img:half": {
        const out = resizeBilinear(img, img.width / 2, img.height / 2);
        return sendDoc(env, chatId, encodePng(out), `${base}-small.png`,
          `${prefix}تصغّرت إلى ${out.width}×${out.height} ✅`);
      }
      case "img:width": {
        const width = Math.min(8000, Math.max(16, Math.round(job.params.width)));
        const height = Math.round(img.height * width / img.width);
        assertPixelLimits(width, height);
        const out = resizeBilinear(img, width, height);
        return sendDoc(env, chatId, encodePng(out), `${base}-${width}px.png`,
          `${prefix}صارت ${out.width}×${out.height} ✅`);
      }
      case "img:compress":
      case "img:compress:high":
      case "img:compress:balanced":
      case "img:compress:strong": {
        const level = op.split(":")[2] || "balanced";
        const result = await smartCompressImage(env, img, bytes, sourceFormat, level);
        const saved = bytes.length - result.bytes.length;
        return sendDoc(env, chatId, result.bytes, `${base}-compressed.${result.ext}`,
          result.unchanged
            ? `${prefix}الصورة مضغوطة أصلاً بأفضل شكل، رجّعتها كما هي (${fmtSize(bytes.length)})`
            : `${prefix}انضغطت بجودة عالية: ${fmtSize(bytes.length)} ← ${fmtSize(result.bytes.length)} (وفّرت ${Math.round(saved / bytes.length * 100)}%) ✅`);
      }
      case "img:sticker": {
        const scale = 512 / Math.max(img.width, img.height);
        const out = scale < 1 ? resizeBilinear(img, img.width * scale, img.height * scale) : img;
        return sendDoc(env, chatId, encodePng(out), `${base}-sticker.png`,
          `${prefix}ملصق ${out.width}×${out.height} PNG ✅`);
      }
      case "img:rot":
        return sendDoc(env, chatId, encodePng(rotate90(img)), `${base}-rotated.png`, `${prefix}تدوّرت 90° ✅`);
      case "img:flip":
        return sendDoc(env, chatId, encodePng(flipHorizontal(img)), `${base}-flipped.png`, `${prefix}انقلبت أفقياً ✅`);
      case "img:square": {
        const out = squareCrop(img);
        return sendDoc(env, chatId, encodePng(out), `${base}-square.png`,
          `${prefix}قص مربع ${out.width}×${out.height} ✅`);
      }
      case "img:cropwhite": {
        const out = cropWhiteBorders(img);
        return sendDoc(env, chatId, encodePng(out), `${base}-cropped.png`,
          `${prefix}انقصّت الحواف البيضاء، صارت ${out.width}×${out.height} ✅`);
      }
      case "img:wmtext": {
        const out = textWatermarkImage(img, job.params.text, opacity);
        return sendDoc(env, chatId, encodePng(out), `${base}-watermarked.png`,
          `${prefix}انضافت العلامة المائية بشفافية ${Math.round(opacity * 100)}% ✅`);
      }
      case "img:logo": {
        const { logo } = await storeCall(env, userId, "getLogo");
        if (!logo) throw new Error("ما عندك شعار محفوظ. أرسل /logo وبعدين صورة الشعار (يفضّل PNG بخلفية شفافة)");
        const logoImg = await decodeImageAsync(env, await downloadFile(env, logo.file_id));
        return sendDoc(env, chatId, encodePng(compositeLogo(img, logoImg, opacity)),
          `${base}-watermarked.png`,
          `${prefix}انحط الشعار بشفافية ${Math.round(opacity * 100)}% ✅`);
      }
      default:
        throw new Error("عملية صورة غير معروفة");
    }
  }

  if (job.kind === "file") {
    return processFileItem(env, userId, job, item, bytes, base, prefix);
  }

  // PDF per-file operations
  if (op === "pdf:info") {
    if (magicFormat(bytes) !== "pdf") throw new Error("هذا الملف ليس PDF صالحاً");
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const pages = doc.getPageCount();
    const first = pages ? doc.getPage(0).getSize() : { width: 0, height: 0 };
    const stats = pdfRichStats(doc);
    const lines = [
      `${prefix}📄 ${displayName(item)}`,
      `الصفحات: ${pages}`,
      `الحجم: ${fmtSize(bytes.length)}`,
      `مقاس أول صفحة: ${Math.round(first.width / 72 * 25.4)}×${Math.round(first.height / 72 * 25.4)} مم`,
      doc.isEncrypted ? "🔒 محمي بكلمة سر" : "🔓 غير محمي",
      `صور مضمّنة: ${stats.images} • خطوط: ${stats.fonts} • مرفقات: ${stats.attachments}`,
    ];
    if (stats.javascript) lines.push("⚠️ بيه JavaScript مضمّن");
    if (doc.getTitle()) lines.push(`العنوان: ${doc.getTitle().slice(0, 120)}`);
    if (doc.getAuthor()) lines.push(`المؤلف: ${doc.getAuthor().slice(0, 120)}`);
    if (doc.getCreator()) lines.push(`المنشئ: ${doc.getCreator().slice(0, 120)}`);
    await sendText(env, chatId, lines.join("\n"));
    return;
  }
  if (op === "pdf:toimages" || op === "pdf:ocr") {
    const converted = await hfConvert(env,
      op === "pdf:ocr" ? "pdf-ocr" : "pdf-to-images", bytes,
      item.file_name || "document.pdf",
      op === "pdf:ocr" ? { languages: "ara+eng" } : { dpi: 200 });
    return sendDoc(env, chatId, converted.bytes,
      converted.filename || `${base}-${op === "pdf:ocr" ? "ocr.pdf" : "pages.zip"}`,
      `${prefix}${op === "pdf:ocr" ? "انستخرج النص وصار الملف قابلاً للبحث" : "تحوّلت الصفحات إلى صور"} ✅`);
  }

  const doc = await loadPdf(bytes, op === "pdf:decrypt" ? job.params.password : null);
  const pages = doc.getPageCount();
  const opacity = job.params.opacity ?? 0.35;

  switch (op) {
    case "pdf:split": {
      if (pages > 20) throw new Error(`الملف بيه ${pages} صفحة، والتقسيم المباشر حدّه 20. جرّب «تقسيم ZIP» من الأدوات المتقدمة`);
      const splitParts = [];
      for (let i = 0; i < pages; i++) {
        const out = await copyToNew(doc, [i]);
        const partBytes = await out.save();
        const partName = `${base}-page${String(i + 1).padStart(2, "0")}.pdf`;
        splitParts.push({ bytes: partBytes, filename: partName, kind: "pdf" });
        await sendDoc(env, chatId, partBytes, partName,
          `${prefix}صفحة ${i + 1} من ${pages}`);
      }
      if (pages > 1) {
        const mergeId = await storeSplitForMerge(userId, splitParts, `${base}.pdf`);
        await offerMergeButton(env, chatId, mergeId,
          "إذا تريد أرجع أدمج الصفحات بملف واحد اضغط الزر (يبقى متاحاً ساعة وحدة):");
      }
      return;
    }
    case "pdf:splitzip": {
      if (pages > 100) throw new Error(`الملف بيه ${pages} صفحة، وحد تقسيم ZIP هو 100 صفحة`);
      const files = {};
      for (let i = 0; i < pages; i++) {
        const out = await copyToNew(doc, [i]);
        files[`${base}-page${String(i + 1).padStart(3, "0")}.pdf`] = await out.save();
      }
      return sendDoc(env, chatId, zipSync(files, { level: 0 }), `${base}-pages.zip`,
        `${prefix}تقسّم إلى ${pages} صفحة داخل ZIP ✅`);
    }
    case "pdf:extract": {
      const indices = parsePageRange(job.params.range, pages);
      const out = await copyToNew(doc, indices);
      return sendDoc(env, chatId, await out.save(), `${base}-extracted.pdf`,
        `${prefix}استُخرجت ${indices.length} صفحة (${job.params.range}) ✅`);
    }
    case "pdf:delete": {
      const remove = new Set(parsePageRange(job.params.range, pages));
      const keep = doc.getPageIndices().filter((i) => !remove.has(i));
      if (!keep.length) throw new Error("ما يصير تحذف كل الصفحات");
      const out = await copyToNew(doc, keep);
      return sendDoc(env, chatId, await out.save(), `${base}-trimmed.pdf`,
        `${prefix}انحذفت ${remove.size} صفحة، بقى ${keep.length} ✅`);
    }
    case "pdf:reverse": {
      const out = await copyToNew(doc, [...doc.getPageIndices()].reverse());
      return sendDoc(env, chatId, await out.save(), `${base}-reversed.pdf`,
        `${prefix}انعكس ترتيب ${pages} صفحة ✅`);
    }
    case "pdf:first": {
      const out = await copyToNew(doc, [0]);
      return sendDoc(env, chatId, await out.save(), `${base}-page1.pdf`, `${prefix}أول صفحة ✅`);
    }
    case "pdf:rot90":
    case "pdf:rot180": {
      const angle = op === "pdf:rot90" ? 90 : 180;
      for (const page of doc.getPages()) {
        page.setRotation(degrees((page.getRotation().angle + angle) % 360));
      }
      return sendDoc(env, chatId, await doc.save(), `${base}-rotated.pdf`,
        `${prefix}تدوّرت كل الصفحات ${angle}° ✅`);
    }
    case "pdf:numbers": {
      await addPageNumbers(doc);
      return sendDoc(env, chatId, await doc.save(), `${base}-numbered.pdf`,
        `${prefix}انضافت أرقام الصفحات ✅`);
    }
    case "pdf:nup2":
    case "pdf:nup4": {
      const perSheet = op === "pdf:nup2" ? 2 : 4;
      const out = await nUpPdf(doc, perSheet);
      return sendDoc(env, chatId, await out.save(), `${base}-${perSheet}up.pdf`,
        `${prefix}صارت ${perSheet} صفحات بكل ورقة (${out.getPageCount()} ورقة) ✅`);
    }
    case "pdf:headerfooter": {
      await addHeaderFooter(doc, job.params.header, job.params.footer);
      return sendDoc(env, chatId, await doc.save(), `${base}-headerfooter.pdf`,
        `${prefix}انضافت الترويسة والتذييل ✅`);
    }
    case "pdf:watermark": {
      await addWatermark(doc, job.params.text, opacity);
      return sendDoc(env, chatId, await doc.save(), `${base}-watermarked.pdf`,
        `${prefix}انضافت العلامة المائية بشفافية ${Math.round(opacity * 100)}% ✅`);
    }
    case "pdf:logowm": {
      const { logo } = await storeCall(env, userId, "getLogo");
      if (!logo) throw new Error("ما عندك شعار محفوظ. أرسل /logo وبعدين صورة الشعار");
      const logoBytes = await downloadFile(env, logo.file_id);
      const logoFormat = magicFormat(logoBytes);
      if (!["png", "jpg"].includes(logoFormat)) {
        throw new Error("شعار PDF لازم يكون PNG أو JPG");
      }
      await addLogoWatermarkPdf(doc, logoBytes, logoFormat, opacity);
      return sendDoc(env, chatId, await doc.save(), `${base}-watermarked.pdf`,
        `${prefix}انحط الشعار علامة مائية بشفافية ${Math.round(opacity * 100)}% ✅`);
    }
    case "pdf:compress":
    case "pdf:compress:high":
    case "pdf:compress:balanced":
    case "pdf:compress:strong": {
      const level = op.split(":")[2] || "balanced";
      const settings = {
        high: { quality: 88, maxDim: 2400 },
        balanced: { quality: 80, maxDim: 1800 },
        strong: { quality: 68, maxDim: 1200 },
      }[level];
      const changed = await recompressPdfImages(doc, settings.quality, settings.maxDim);
      const out = await doc.save({ useObjectStreams: true });
      const smaller = out.length < bytes.length;
      return sendDoc(env, chatId, smaller ? out : bytes, `${base}-compressed.pdf`,
        smaller
          ? `${prefix}انضغط مع الحفاظ على الجودة: ${fmtSize(bytes.length)} ← ${fmtSize(out.length)} (وفّرت ${Math.round((1 - out.length / bytes.length) * 100)}%${changed ? `، أُعيد ضغط ${changed} صورة` : ""}) ✅`
          : `${prefix}الملف مضغوط أصلاً بأفضل شكل، ما صغّر أكثر (${fmtSize(bytes.length)})`);
    }
    case "pdf:a4": {
      const out = await scaleToPaper(doc, "a4");
      return sendDoc(env, chatId, await out.save(), `${base}-A4.pdf`,
        `${prefix}تحجّم إلى A4 ✅`);
    }
    case "pdf:crop": {
      cropMargins(doc);
      return sendDoc(env, chatId, await doc.save(), `${base}-cropped.pdf`,
        `${prefix}انقصّت الهوامش 5% ✅`);
    }
    case "pdf:rename": {
      if (job.params.title) doc.setTitle(job.params.title.slice(0, 200));
      if (job.params.author) doc.setAuthor(job.params.author.slice(0, 200));
      const name = sanitizeName(job.params.name, base);
      return sendDoc(env, chatId, await doc.save(), `${name}.pdf`,
        `${prefix}تغيّرت التسمية والبيانات ✅`);
    }
    case "pdf:nolinks": {
      const removed = removeLinksAndAnnotations(doc);
      return sendDoc(env, chatId, await doc.save(), `${base}-nolinks.pdf`,
        `${prefix}انحذفت الروابط والتعليقات من ${removed} صفحة ✅`);
    }
    case "pdf:sanitize": {
      sanitizePdf(doc);
      return sendDoc(env, chatId, await doc.save({ useObjectStreams: true }),
        `${base}-clean.pdf`,
        `${prefix}تنظّف الملف: بيانات وصفية وروابط وجافاسكربت ومرفقات انحذفت ✅`);
    }
    case "pdf:repair": {
      const out = await copyToNew(doc, doc.getPageIndices());
      return sendDoc(env, chatId, await out.save({ useObjectStreams: true }),
        `${base}-repaired.pdf`, `${prefix}أُعيد بناء الملف وإصلاح بنيته ✅`);
    }
    case "pdf:encrypt": {
      const ownerPassword = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
      await doc.encrypt({
        userPassword: job.params.password,
        ownerPassword,
      });
      return sendDoc(env, chatId, await doc.save(), `${base}-protected.pdf`,
        `${prefix}انحمى بكلمة سر (AES-256) 🔒 لا تنسى كلمة السر`);
    }
    case "pdf:decrypt": {
      const out = await copyToNew(doc, doc.getPageIndices());
      return sendDoc(env, chatId, await out.save(), `${base}-unlocked.pdf`,
        `${prefix}انفكّت الحماية 🔓`);
    }
    case "pdf:images": {
      const { images, unsupported } = extractEmbeddedImages(doc);
      if (!images.length) {
        throw new Error(unsupported
          ? `بيه ${unsupported} صورة بصيغ ما أقدر أستخرجها هنا (JPEG2000/CCITT)`
          : "ما لگيت صور مضمّنة بهذا الملف");
      }
      if (images.length > 6) {
        const files = {};
        images.forEach((image, i) => {
          files[`${base}-image${String(i + 1).padStart(2, "0")}.${image.ext}`] = image.bytes;
        });
        return sendDoc(env, chatId, zipSync(files, { level: 0 }),
          `${base}-images.zip`,
          `${prefix}استُخرجت ${images.length} صورة مضمّنة داخل ZIP ✅`);
      }
      for (let i = 0; i < images.length; i++) {
        await sendDoc(env, chatId, images[i].bytes,
          `${base}-image${i + 1}.${images[i].ext}`,
          `${prefix}صورة مضمّنة ${i + 1}/${images.length} (${images[i].width}×${images[i].height})`);
      }
      if (unsupported) {
        await sendText(env, chatId, `${prefix}ملاحظة: ${unsupported} صورة بصيغ غير مدعومة ما استُخرجت.`);
      }
      return;
    }
    default:
      throw new Error("عملية PDF غير معروفة");
  }
}

// Generic files: DOCX/PPTX/XLSX/TXT/CSV/MD/ZIP/SVG/HEIC/AVIF.
async function processFileItem(env, userId, job, item, bytes, base, prefix) {
  const sendDoc = (e2, c2, b2, f2, cap2) => sendDocumentBytes(e2, c2, b2, f2, cap2, userId);
  const chatId = job.chatId;
  const format = item.format || extOf(item.file_name);
  const op = job.action;
  if (op === "file:info") {
    let extra = "";
    try {
      if (["docx", "pptx", "xlsx", "zip"].includes(format)) {
        const { entries, images, paragraphs } = format === "zip"
          ? { entries: unzipSafe(bytes), images: [], paragraphs: [] }
          : officeExtract(bytes, format);
        extra = `\nالمحتويات: ${Object.keys(entries).length} عنصر` +
          (images.length ? ` • صور: ${images.length}` : "") +
          (paragraphs.length ? ` • فقرات/صفوف: ${paragraphs.length}` : "");
      }
    } catch { extra = "\nما قدرت أقرأ محتوياته الداخلية"; }
    await sendText(env, chatId,
      `${prefix}🗂 ${displayName(item)}\nالصيغة: ${(FORMAT_LABELS[format] || format || "؟").toUpperCase()}\nالحجم: ${fmtSize(bytes.length)}${extra}`);
    return;
  }
  if (op === "file:compress") {
    const zipped = zipSync(
      { [`${base}.${format || "bin"}`]: bytes }, { level: 9 });
    const smaller = zipped.length < bytes.length;
    return sendDoc(env, chatId, smaller ? zipped : bytes,
      smaller ? `${base}.zip` : `${base}.${format || "bin"}`,
      smaller
        ? `${prefix}انضغط: ${fmtSize(bytes.length)} ← ${fmtSize(zipped.length)} ✅`
        : `${prefix}الملف مضغوط أصلاً، ما صغّر أكثر (${fmtSize(bytes.length)})`);
  }
  if (["docx", "pptx", "xlsx"].includes(format)) {
    const { images, paragraphs } = officeExtract(bytes, format);
    if (op === "file:txt") {
      if (!paragraphs.length) throw new Error("ما لگيت نص قابل للاستخراج بهذا الملف");
      return sendDoc(env, chatId,
        textEncoder.encode(paragraphs.join("\n\n")), `${base}.txt`,
        `${prefix}انستخرج النص ✅`);
    }
    if (op === "file:images") {
      if (!images.length) throw new Error("ما بيه صور مضمّنة");
      if (images.length > 6) {
        const files = {};
        images.forEach((image, i) => {
          files[`${base}-image${String(i + 1).padStart(2, "0")}.${image.ext}`] = image.bytes;
        });
        return sendDoc(env, chatId, zipSync(files, { level: 0 }),
          `${base}-images.zip`, `${prefix}استُخرجت ${images.length} صورة ✅`);
      }
      for (let i = 0; i < images.length; i++) {
        await sendDoc(env, chatId, images[i].bytes,
          `${base}-image${i + 1}.${images[i].ext}`,
          `${prefix}صورة ${i + 1}/${images.length}`);
      }
      return;
    }
    if (op === "file:extract") {
      const { entries } = officeExtract(bytes, format);
      const files = {};
      for (const [name, data] of Object.entries(entries)) {
        if (!BLOCKED_EXTENSIONS.has(extOf(name))) files[name] = data;
      }
      return sendDoc(env, chatId, zipSync(files, { level: 6 }),
        `${base}-contents.zip`, `${prefix}محتويات الملف الداخلية (${Object.keys(files).length} عنصر) ✅`);
    }
    if (op === "file:pdf") {
      // Full-fidelity Office->PDF needs LibreOffice on the HF helper.
      try {
        const converted = await hfConvert(env, "office-to-pdf", bytes,
          item.file_name || `document.${format}`, {});
        return sendDoc(env, chatId, converted.bytes,
          converted.filename || `${base}.pdf`, `${prefix}تحوّل إلى PDF ✅`);
      } catch (e) {
        if (!String(e.message).includes("غير مفعّل")) throw e;
      }
      // Fallback: rebuild a PDF from extracted text (Latin) and images.
      const doc = await PDFDocument.create();
      let added = 0;
      for (const image of images) {
        if (!["png", "jpg"].includes(image.ext)) continue;
        const { embedded, width, height } = await embedImageForPdf(env, doc, image.bytes);
        const landscape = width > height;
        const pageW = landscape ? 841.89 : 595.28;
        const pageH = landscape ? 595.28 : 841.89;
        const scale = Math.min((pageW - 48) / width, (pageH - 48) / height);
        doc.addPage([pageW, pageH]).drawImage(embedded, {
          x: (pageW - width * scale) / 2, y: (pageH - height * scale) / 2,
          width: width * scale, height: height * scale,
        });
        added++;
      }
      const latinText = paragraphs.join("\n").replace(/[^\x00-\x7F]/g, "").trim();
      if (!added && !latinText) {
        throw new Error("تحويل Office إلى PDF بجودة كاملة يحتاج خدمة Hugging Face غير المفعّلة بعد، وما لگيت صوراً أو نصاً إنجليزياً لبناء PDF بديل");
      }
      if (latinText) {
        const textDoc = await PDFDocument.load(await textToPdf(latinText));
        const copied = await doc.copyPages(textDoc, textDoc.getPageIndices());
        for (const page of copied) doc.addPage(page);
      }
      return sendDoc(env, chatId, await doc.save(), `${base}.pdf`,
        `${prefix}بُني PDF من صور ونص الملف (تحويل تقريبي؛ الكامل يحتاج خدمة Hugging Face) ✅`);
    }
  }
  if (format === "zip") {
    const entries = unzipSafe(bytes);
    const names = Object.keys(entries);
    if (!names.length) throw new Error("الأرشيف فارغ أو محمي");
    if (op === "file:txt") {
      return sendDoc(env, chatId,
        textEncoder.encode(names.map((name) => `${name} (${fmtSize(entries[name].length)})`).join("\n")),
        `${base}-list.txt`, `${prefix}قائمة محتويات الأرشيف (${names.length} عنصر) ✅`);
    }
    if (op === "file:images" || op === "file:pdf") {
      const imageNames = names.filter((name) =>
        IMAGE_FORMATS.includes(extOf(name)) && magicFormat(entries[name]));
      if (!imageNames.length) throw new Error("ما بيه صور مدعومة داخل الأرشيف");
      if (op === "file:images") {
        const files = {};
        imageNames.slice(0, 50).forEach((name, i) => {
          files[`${String(i + 1).padStart(2, "0")}-${sanitizeName(name.split("/").pop(), "image")}`] = entries[name];
        });
        return sendDoc(env, chatId, zipSync(files, { level: 0 }),
          `${base}-images.zip`, `${prefix}استُخرجت ${Object.keys(files).length} صورة ✅`);
      }
      const doc = await PDFDocument.create();
      for (const name of imageNames.slice(0, 50)) {
        const { embedded, width, height } = await embedImageForPdf(env, doc, entries[name]);
        doc.addPage([width, height]).drawImage(embedded, { x: 0, y: 0, width, height });
      }
      return sendDoc(env, chatId, await doc.save(), `${base}.pdf`,
        `${prefix}اندمجت ${Math.min(imageNames.length, 50)} صورة من الأرشيف في PDF ✅`);
    }
    if (op === "file:extract") {
      const safe = names.filter((name) => !BLOCKED_EXTENSIONS.has(extOf(name)));
      if (safe.length > 10) {
        const files = {};
        for (const name of safe) files[name] = entries[name];
        return sendDoc(env, chatId, zipSync(files, { level: 6 }),
          `${base}-extracted.zip`,
          `${prefix}فُك الأرشيف وأُعيد تجميعه بأمان (${safe.length} ملف) ✅`);
      }
      for (let i = 0; i < safe.length; i++) {
        await sendDoc(env, chatId, entries[safe[i]],
          sanitizeName(safe[i].split("/").pop(), `file-${i + 1}`),
          `${prefix}ملف ${i + 1}/${safe.length}: ${safe[i]}`);
      }
      return;
    }
  }
  if (["txt", "md", "csv"].includes(format)) {
    const text = new TextDecoder().decode(bytes);
    if (op === "file:txt") {
      return sendDoc(env, chatId, bytes, `${base}.txt`,
        `${prefix}هذا ملف نصي أصلاً ✅`);
    }
    if (op === "file:docx") {
      const paragraphs = text.split(/\r?\n/);
      return sendDoc(env, chatId,
        buildDocx({ paragraphs, title: job.outputName || "" }), `${base}.docx`,
        `${prefix}تحوّل إلى وورد DOCX ✅`);
    }
    if (op === "file:pdf") {
      const pdf = await textToPdf(text);
      return sendDoc(env, chatId, pdf, `${base}.pdf`,
        `${prefix}تحوّل إلى PDF ✅`);
    }
  }
  if (["svg", "heic", "avif"].includes(format) && op === "file:pdf") {
    const converted = await hfConvert(env, "image-convert", bytes,
      item.file_name || `image.${format}`, { target: "png" });
    const doc = await PDFDocument.create();
    const { embedded, width, height } = await embedImageForPdf(env, doc, converted.bytes);
    doc.addPage([width, height]).drawImage(embedded, { x: 0, y: 0, width, height });
    return sendDoc(env, chatId, await doc.save(), `${base}.pdf`,
      `${prefix}تحوّل إلى PDF ✅`);
  }
  throw new Error("هذه العملية غير متاحة لهذه الصيغة هنا");
}

async function processCombined(env, userId, job) {
  const sendDoc = (e2, c2, b2, f2, cap2) => sendDocumentBytes(e2, c2, b2, f2, cap2, userId);
  const chatId = job.chatId;
  const items = job.items;
  const combinedBase = job.outputName ? sanitizeName(job.outputName, "file") : null;

  if (job.action === "file:mergeparts") {
    const partNo = (item) => {
      const m = String(item.file_name || "").match(/\.part(\d{3})$/i);
      return m ? Number(m[1]) : 999;
    };
    const ordered = [...items].sort((a, b) => partNo(a) - partNo(b));
    if (ordered.length < 2) {
      await sendText(env, chatId, "الدمج يحتاج جزأين على الأقل. أرسل بقية الأجزاء (.part001، .part002…) وبعدين اضغط «دمج الملفات بملف واحد».");
      return;
    }
    const allBytes = await downloadAll(env, ordered, userId);
    const merged = new Uint8Array(allBytes.reduce((n, b) => n + b.length, 0));
    let offset = 0;
    for (const b of allBytes) { merged.set(b, offset); offset += b.length; }
    const originalName = String(ordered[0].file_name || "merged.bin")
      .replace(/\.part\d{3}$/i, "") || "merged.bin";
    return sendDoc(env, chatId, merged, originalName,
      `اندمجت ${ordered.length} أجزاء بملف واحد ✅ (${fmtSize(merged.length)})`);
  }

  if (job.action === "img:pdf_all" || job.action === "img:pdf_a4" ||
      job.action.startsWith("img:pdf_page:")) {
    const paper = job.action === "img:pdf_a4" ? "a4"
      : job.action.startsWith("img:pdf_page:") ? job.action.split(":")[2] : null;
    const allBytes = await downloadAll(env, items, userId);
    const doc = await PDFDocument.create();
    for (let i = 0; i < items.length; i++) {
      let bytes = allBytes[i];
      if (["avif", "heic", "svg"].includes(items[i].format) && !magicFormat(bytes)) {
        bytes = (await hfConvert(env, "image-convert", bytes,
          items[i].file_name || "image", { target: "png" })).bytes;
      }
      const { embedded, width, height } = await embedImageForPdf(env, doc, bytes);
      if (paper) {
        const [paperW, paperH] = PAPER_SIZES[paper] || PAPER_SIZES.a4;
        const landscape = width > height;
        const pageW = landscape ? Math.max(paperW, paperH) : Math.min(paperW, paperH);
        const pageH = landscape ? Math.min(paperW, paperH) : Math.max(paperW, paperH);
        const margin = 24;
        const scale = Math.min((pageW - margin * 2) / width, (pageH - margin * 2) / height);
        doc.addPage([pageW, pageH]).drawImage(embedded, {
          x: (pageW - width * scale) / 2,
          y: (pageH - height * scale) / 2,
          width: width * scale,
          height: height * scale,
        });
      } else {
        doc.addPage([width, height]).drawImage(embedded, {
          x: 0, y: 0, width, height,
        });
      }
    }
    if (combinedBase) doc.setTitle(combinedBase);
    await sendDoc(env, chatId, await doc.save(),
      `${combinedBase || "images"}.pdf`,
      `اندمجت ${items.length} صورة في PDF واحد، صفحة لكل صورة وبالترتيب نفسه ✅`);
    return;
  }

  if (job.action === "img:pptx" || job.action === "img:docx") {
    const allBytes = await downloadAll(env, items, userId);
    const images = [];
    for (let i = 0; i < items.length; i++) {
      let bytes = allBytes[i];
      if (["avif", "heic", "svg"].includes(items[i].format) && !magicFormat(bytes)) {
        bytes = (await hfConvert(env, "image-convert", bytes,
          items[i].file_name || "image", { target: "png" })).bytes;
      }
      const format = magicFormat(bytes);
      if (format === "png" || format === "jpg") {
        const dims = imageDims(bytes);
        images.push({ bytes, ext: format, width: dims.width, height: dims.height });
      } else {
        const img = await decodeImageAsync(env, bytes);
        images.push({
          bytes: encodePng(img), ext: "png", width: img.width, height: img.height,
        });
      }
    }
    if (job.action === "img:pptx") {
      await sendDoc(env, chatId,
        buildPptx(images, combinedBase || "PDFify"),
        `${combinedBase || "images"}.pptx`,
        `صارت ${items.length} شريحة بوربوينت، صورة بكل شريحة وبالترتيب نفسه ✅`);
    } else {
      await sendDoc(env, chatId,
        buildDocx({ images, title: combinedBase || "" }),
        `${combinedBase || "images"}.docx`,
        `اندمجت ${items.length} صورة في ملف وورد DOCX وبالترتيب نفسه ✅`);
    }
    return;
  }

  if (job.action === "img:zip") {
    if (items.length > 10) throw new Error("ZIP حدّه 10 صور بالمرة. قسّمها أو اختر تحويل صيغة عادي");
    const allBytes = await downloadAll(env, items, userId);
    const files = {};
    for (let i = 0; i < items.length; i++) {
      const format = magicFormat(allBytes[i]) || items[i].format || "jpg";
      files[`${String(i + 1).padStart(2, "0")}-${baseName(items[i], i)}.${format}`] = allBytes[i];
    }
    await sendDoc(env, chatId, zipSync(files, { level: 0 }),
      `${combinedBase || "images"}.zip`,
      `${items.length} صورة داخل ZIP، مرقّمة بالترتيب ✅`);
    return;
  }

  if (job.action === "pdf:merge") {
    const allBytes = await downloadAll(env, items, userId);
    const out = await PDFDocument.create();
    let totalPages = 0;
    for (const bytes of allBytes) {
      const doc = await loadPdf(bytes);
      totalPages += doc.getPageCount();
      if (totalPages > 1000) throw new Error("مجموع الصفحات أكبر من 1000 صفحة");
      const copied = await out.copyPages(doc, doc.getPageIndices());
      for (const page of copied) out.addPage(page);
    }
    if (combinedBase) out.setTitle(combinedBase);
    await sendDoc(env, chatId, await out.save(),
      `${combinedBase || "merged"}.pdf`,
      `اندمجت ${items.length} ملفات بالترتيب، المجموع ${out.getPageCount()} صفحة ✅`);
    return;
  }

  throw new Error("عملية مجمّعة غير معروفة");
}

// ------------------------------------------------------------ Update flow

const BOT_COMMANDS = [
  { command: "start", description: "بدء واستخدام البوت" },
  { command: "help", description: "شرح كل الخدمات" },
  { command: "url", description: "استيراد ملف كبير من رابط (لحد 60MB)" },
  { command: "queue", description: "الملفات المنتظرة بالترتيب" },
  { command: "name", description: "تسمية الملف الناتج" },
  { command: "logo", description: "تعيين شعار العلامة المائية" },
  { command: "undo", description: "حذف آخر ملف أرسلته" },
  { command: "clear", description: "مسح القائمة" },
  { command: "cancel", description: "إلغاء العملية الحالية" },
  { command: "formats", description: "الصيغ المدعومة" },
  { command: "report", description: "إرسال شكوى أو بلاغ عن خطأ" },
  { command: "source", description: "الكود المفتوح المصدر" },
  { command: "forgetme", description: "حذف كل بياناتي عند البوت" },
];

async function setupBotCommands(env, chatId) {
  await tgCall(env, "setMyCommands", { commands: BOT_COMMANDS });
  if (chatId) {
    await tgCall(env, "setChatMenuButton", {
      chat_id: chatId,
      menu_button: { type: "commands" },
    });
  }
}

function opacityKeyboard() {
  return {
    inline_keyboard: [
      [10, 25, 50].map((v) => ({ text: `شفافية ${v}%`, callback_data: `wmop:${v}` })),
      [75, 90].map((v) => ({ text: `شفافية ${v}%`, callback_data: `wmop:${v}` })),
      [{ text: "إلغاء", callback_data: "sys:cancel" }],
    ],
  };
}

async function askOpacity(env, chatId, userId, pending) {
  await storeCall(env, userId, "setAwaiting", {
    awaiting: { type: "opacityChoice", chatId, ...pending },
  });
  await tgCall(env, "sendMessage", {
    chat_id: chatId,
    text: "🎚 اختر درجة شفافية العلامة المائية:\n(10% خفيفة جداً، 50% متوسطة، 90% واضحة بقوة)",
    reply_markup: opacityKeyboard(),
  });
}

const CALLBACK_PATTERN = /^(merge:[0-9a-f]{12}|menu:(image|pdf|file):(main|docs|formats|edit|compress|watermark|opacity|pages|pagesize|advanced)|sys:(source|sourcedl|name|setlogo|cancel|clear:(image|pdf|file)|opacity:(10|25|50|75|90))|wmop:(10|25|50|75|90)|img:(pdf_all|pdf_a4|pdf_page:(a3|a4|a5|letter|legal)|pdf_each|pptx|docx|zip|gray|scan|half|width|sticker|rot|flip|square|cropwhite|info|logo|wmtext|png|jpg|pdf|compress(:(high|balanced|strong))?|fmt:(jpg|png|webp|gif|bmp|tiff|ico|ppm|avif))|pdf:(merge|split|splitzip|extract|delete|reverse|first|rot90|rot180|rot|numbers|nup2|nup4|headerfooter|watermark|logowm|a4|crop|rename|nolinks|sanitize|repair|encrypt|decrypt|images|info|toimages|ocr|compress(:(high|balanced|strong))?)|file:(info|pdf|txt|images|extract|compress|docx|mergeparts))$/;

async function handleCallback(env, cq, origin) {
  const chatId = cq.message && cq.message.chat && cq.message.chat.id;
  const chatType = cq.message && cq.message.chat && cq.message.chat.type;
  const userId = cq.from && cq.from.id;
  const data = String(cq.data || "");
  await tgCall(env, "answerCallbackQuery", { callback_query_id: cq.id });
  if (!chatId || !userId) return;
  if (chatType !== "private") return;
  if (!CALLBACK_PATTERN.test(data)) return;

  if (data.startsWith("menu:")) {
    const [, kind, view] = data.split(":");
    await showMenu(env, chatId, userId, kind, view);
    return;
  }
  if (data.startsWith("merge:")) {
    await handleMergeParts(env, chatId, userId, data.slice("merge:".length));
    return;
  }
  if (data === "sys:source") {
    await handleSource(env, chatId, userId);
    return;
  }
  if (data === "sys:sourcedl") {
    await handleSourceDownload(env, chatId, userId);
    return;
  }
  if (data === "sys:cancel") {
    await storeCall(env, userId, "takeAwaiting");
    await sendText(env, chatId, "انلغت العملية.");
    return;
  }
  if (data.startsWith("sys:clear:")) {
    const kind = data.split(":")[2];
    await storeCall(env, userId, "clear", { kind });
    await sendText(env, chatId, "انمسحت القائمة 🗑 أرسل ملفات جديدة متى ما تريد.");
    return;
  }
  if (data.startsWith("sys:opacity:")) {
    const value = Number(data.split(":")[2]) / 100;
    await storeCall(env, userId, "setOpacity", { opacity: value });
    await sendText(env, chatId, `صارت شفافية العلامة المائية الافتراضية ${Math.round(value * 100)}% ✅`);
    return;
  }
  if (data === "sys:name") {
    await storeCall(env, userId, "setAwaiting", {
      awaiting: { type: "outputName", chatId },
    });
    await sendText(env, chatId,
      "✏️ أرسل اسم الملف الناتج (بدون الامتداد، مثال: تقريري أو عرض المشروع).\nينطبق على العملية الجاية، وإذا عدة ملفات تنرقّم: الاسم-01، الاسم-02…\nللإلغاء /cancel");
    return;
  }
  if (data === "sys:setlogo") {
    await storeCall(env, userId, "setAwaiting", {
      awaiting: { type: "logo", chatId },
    });
    await sendText(env, chatId, "أرسل صورة الشعار الآن (يفضّل PNG بخلفية شفافة). للإلغاء /cancel");
    return;
  }
  if (data.startsWith("wmop:")) {
    const opacity = Number(data.split(":")[1]) / 100;
    const { awaiting } = await storeCall(env, userId, "takeAwaiting");
    if (!awaiting || awaiting.type !== "opacityChoice") {
      await sendText(env, chatId, "انتهت هذه الخطوة. اختر العلامة المائية من القائمة مرة ثانية.");
      return;
    }
    await storeCall(env, userId, "setOpacity", { opacity });
    await startJob(env, {
      chatId, userId, kind: awaiting.kind, action: awaiting.action,
      params: { ...(awaiting.params || {}), opacity }, origin,
    });
    return;
  }

  const kind = data.startsWith("img:") ? "image" : data.startsWith("pdf:") ? "pdf" : "file";
  // v1 callback compatibility.
  const action = data === "img:pdf" ? "img:pdf_all" : data === "pdf:rot" ? "pdf:rot90" : data;

  if (action === "img:logo" || action === "pdf:logowm") {
    const { logo } = await storeCall(env, userId, "getLogo");
    if (!logo) {
      await storeCall(env, userId, "setAwaiting", { awaiting: { type: "logo", chatId } });
      await sendText(env, chatId, "أولاً عيّن شعارك: أرسل صورة الشعار الآن (يفضّل PNG بخلفية شفافة)، وبعدين اختر العلامة المائية مرة ثانية.");
      return;
    }
    await askOpacity(env, chatId, userId, { kind, action, params: {} });
    return;
  }

  const prompt = PROMPT_ACTIONS[action];
  if (prompt) {
    const { items } = await storeCall(env, userId, "get", { kind: prompt.kind });
    if (!items.length) {
      await sendText(env, chatId, "القائمة فارغة. أرسل ملفاً أولاً.");
      return;
    }
    await storeCall(env, userId, "setAwaiting", {
      awaiting: { type: "prompt", action, kind: prompt.kind, chatId },
    });
    await sendText(env, chatId, prompt.prompt);
    return;
  }
  await startJob(env, { chatId, userId, kind, action, origin });
}

async function handlePromptAnswer(env, message, text, awaiting, origin) {
  const chatId = message.chat.id;
  const userId = message.from.id;
  if (awaiting.chatId && awaiting.chatId !== chatId) return false;

  if (awaiting.type === "outputName") {
    const name = sanitizeName(text, "");
    if (!name) {
      await sendText(env, chatId, "هذا الاسم غير صالح. جرّب اسماً ثانياً أو /cancel");
      await storeCall(env, userId, "setAwaiting", { awaiting });
      return true;
    }
    await storeCall(env, userId, "setOutputName", { name });
    await sendText(env, chatId, `صار اسم الملف الناتج «${name}» ✅ اختر العملية من القائمة.`);
    const snapshot = await storeCall(env, userId, "snapshot");
    const kind = snapshot.images.length ? "image" : snapshot.pdfs.length ? "pdf" : "file";
    if (snapshot.images.length || snapshot.pdfs.length || snapshot.files.length) {
      await showMenu(env, chatId, userId, kind);
    }
    return true;
  }

  if (awaiting.type === "report") {
    const check = await storeCall(env, userId, "reportCheck", { consume: true });
    if (!check.allowed) {
      await sendText(env, chatId,
        `استلمت بلاغك السابق، وتكدر ترسل بلاغاً جديداً بعد ${check.waitMinutes} دقيقة (حد بلاغ واحد كل ربع ساعة حتى لا يصير إغراق).`);
      return true;
    }
    await saveReport(env, message, text.slice(0, 2000));
    await sendText(env, chatId,
      "وصل بلاغك ✅ راح يشوفه Muse ويفحص الخطأ ويصلّحه. شكراً لتنبيهك.");
    return true;
  }

  if (awaiting.type !== "prompt") return false;
  const { action, kind } = awaiting;
  const params = {};
  if (action === "img:width") {
    const width = parseInt(text, 10);
    if (!width || width < 16 || width > 8000) {
      await sendText(env, chatId, "أرسل رقماً بين 16 و8000.");
      await storeCall(env, userId, "setAwaiting", { awaiting });
      return true;
    }
    params.width = width;
  } else if (action === "pdf:extract" || action === "pdf:delete") {
    params.range = text.slice(0, 200);
  } else if (action === "pdf:watermark" || action === "img:wmtext") {
    const watermarkText = text.trim().slice(0, 60);
    if (!watermarkText) {
      await sendText(env, chatId, "أرسل نص العلامة المائية.");
      await storeCall(env, userId, "setAwaiting", { awaiting });
      return true;
    }
    await askOpacity(env, chatId, userId, {
      kind, action, params: { text: watermarkText },
    });
    return true;
  } else if (action === "pdf:headerfooter") {
    const [header, footer] = text.split("|").map((part) => (part || "").trim().slice(0, 120));
    params.header = header || "";
    params.footer = footer || "";
    if (!params.header && !params.footer) {
      await sendText(env, chatId, "أرسل بصيغة: الترويسة | التذييل");
      await storeCall(env, userId, "setAwaiting", { awaiting });
      return true;
    }
  } else if (action === "pdf:rename") {
    const [name, title, author] = text.split("|").map((part) => (part || "").trim());
    params.name = sanitizeName(name, "document");
    params.title = (title || "").slice(0, 200);
    params.author = (author || "").slice(0, 200);
  } else if (action === "pdf:encrypt" || action === "pdf:decrypt") {
    if (!text || text.length > 128) {
      await sendText(env, chatId, "كلمة السر لازم تكون بين 1 و128 حرفاً.");
      await storeCall(env, userId, "setAwaiting", { awaiting });
      return true;
    }
    params.password = text;
    // Best effort: bots usually cannot delete user messages in private
    // chats, so the prompt already warned the user.
    await tgCall(env, "deleteMessage", { chat_id: chatId, message_id: message.message_id });
  }
  await startJob(env, { chatId, userId, kind, action, params, origin });
  return true;
}

async function saveReport(env, message, text) {
  const report = {
    id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}`,
    user_id: message.from.id,
    username: message.from.username || null,
    first_name: message.from.first_name || null,
    chat_id: message.chat.id,
    text,
    date: new Date().toISOString(),
    status: "new",
  };
  const raw = await env.QUEUE.get("reports:list");
  const reports = raw ? JSON.parse(raw) : [];
  reports.push(report);
  await env.QUEUE.put("reports:list", JSON.stringify(reports.slice(-100)));
  // Notify the bot owner in Telegram too (unless the owner reported).
  const ownerId = await env.QUEUE.get("config:owner_id");
  if (ownerId && Number(ownerId) !== message.from.id) {
    await sendText(env, Number(ownerId),
      `📩 بلاغ جديد عن بوت PDFify من ${report.username ? `@${report.username}` : report.first_name || report.user_id}:\n\n${text.slice(0, 1000)}`);
  }
  return report;
}

async function handleUpdate(env, update, origin) {
  if (update.callback_query) {
    const userId = update.callback_query.from && update.callback_query.from.id;
    if (userId && update.update_id) {
      const check = await storeCall(env, userId, "checkUpdate", { updateId: update.update_id });
      if (check.duplicate) return;
    }
    await handleCallback(env, update.callback_query, origin);
    return;
  }
  const message = update.message;
  if (!message || !message.chat || !message.from) return;
  const chatId = message.chat.id;
  const userId = message.from.id;

  // Private chats only: queues and outputs must never leak into groups,
  // and the bot must not spam group conversations.
  if (message.chat.type !== "private") {
    const text = (message.text || "").trim();
    if (/^\/(start|help)(@\w+)?$/.test(text)) {
      await sendText(env, chatId, "أشتغل بالمحادثة الخاصة حتى تبقى ملفاتك خاصة بيك. راسلني خاصاً 🤖");
    }
    return;
  }

  if (update.update_id) {
    const check = await storeCall(env, userId, "checkUpdate", { updateId: update.update_id });
    if (check.duplicate) return;
  }

  const attachment = attachmentOf(message);
  const text = (message.text || "").trim();

  if (attachment) {
    const { awaiting } = await storeCall(env, userId, "peekAwaiting");
    if (awaiting && awaiting.type === "logo" && isImage(attachment)) {
      await storeCall(env, userId, "takeAwaiting");
      await storeCall(env, userId, "setLogo", {
        logo: { file_id: attachment.file_id, file_name: attachment.file_name || null },
      });
      await sendText(env, chatId, "انحفظ شعارك ✅ هسّه اختر «علامة مائية» من قائمة أي صورة أو PDF.");
      const snapshot = await storeCall(env, userId, "snapshot");
      if (snapshot.images.length) await showMenu(env, chatId, userId, "image");
      else if (snapshot.pdfs.length) await showMenu(env, chatId, userId, "pdf");
      return;
    }
    if (attachment.file_size && attachment.file_size > MAX_FILE_BYTES) {
      await sendText(env, chatId,
        `هذا الملف ${fmtSize(attachment.file_size)}، وحد تلجرام للبوتات 20MB للملف الواحد.`);
      return;
    }
    if (attachment.is_animated) {
      await sendText(env, chatId, "الملصقات المتحركة والفيديو غير مدعومة بعد. أرسل صورة ثابتة أو ملفاً.");
      return;
    }
    const format = detectFormat(attachment);
    const kind = isPdf(attachment) ? "pdf" : isImage(attachment) ? "image" : isFile(attachment) ? "file" : null;
    if (!kind) {
      await sendText(env, chatId,
        "هذه الصيغة غير مدعومة بعد. المدعوم: صور JPG/PNG/WEBP/GIF/BMP/TIFF/ICO/PPM، وملفات PDF/PPTX/DOCX/XLSX/TXT/CSV/ZIP.\nاكتب /formats للتفاصيل.");
      return;
    }
    const item = {
      message_id: message.message_id,
      date: message.date || Math.floor(Date.now() / 1000),
      file_id: attachment.file_id,
      file_name: attachment.file_name || null,
      file_size: attachment.file_size || null,
      mime_type: attachment.mime_type || null,
      format: kind === "pdf" ? "pdf" : (/\.part\d{3}$/i.test(attachment.file_name || "") ? "part" : format),
    };
    const result = await storeCall(env, userId, "add", { kind, item });
    if (!result.added && result.full) {
      await sendText(env, chatId,
        `القائمة امتلأت (${result.limit} كحد أقصى). اختر عملية من القائمة أو /clear للبدء من جديد.`);
      await showMenu(env, chatId, userId, kind);
      return;
    }
    if (!result.added && result.tooBig) {
      await sendText(env, chatId, "مجموع حجم القائمة وصل حد 120MB. عالج الموجود أولاً أو /clear.");
      return;
    }
    await scheduleMenu(env, chatId, userId, kind, result.count, Boolean(message.media_group_id));
    return;
  }

  if (!text) return;
  const [commandRaw, ...rest] = text.split(/\s+/);
  const command = commandRaw.toLowerCase().replace(/@\w+$/, "");
  const argument = rest.join(" ").trim();

  // Muse bridge stays paused by owner decision. Reports are the one
  // channel that reaches Muse, via /report.
  if (command === "/muse" || command === "/muse_pair") {
    await sendText(env, chatId, "ربط Muse موقوف حالياً بطلب صاحب البوت. البوت شغال لخدمات الصور وPDF والملفات. وإذا عندك مشكلة بالبوت اكتب /report.");
    return;
  }

  if (command === "/cancel") {
    const { awaiting } = await storeCall(env, userId, "takeAwaiting");
    const aborted = await storeCall(env, userId, "jobAbort");
    await sendText(env, chatId,
      awaiting || aborted.had ? "انلغت العملية الحالية." : "ما في عملية جارية للإلغاء.");
    return;
  }

  const { awaiting } = await storeCall(env, userId, "peekAwaiting");
  if (awaiting && !text.startsWith("/")) {
    const taken = await storeCall(env, userId, "takeAwaiting");
    if (taken.awaiting && await handlePromptAnswer(env, message, text, taken.awaiting, origin)) {
      return;
    }
  }

  if (command === "/url" || command === "/link") {
    if (!argument) {
      await sendText(env, chatId,
        `🔗 أرسل رابطاً مباشراً لملف PDF أو صورة أو مستند، وأنا أنزّله وأجهّز لك نفس القوائم.\n` +
        `مثال: /url https://example.com/file.pdf\n` +
        `الحد الأقصى ${fmtSize(MAX_URL_BYTES)}، وروابط Google Drive العامة مدعومة.`);
      return;
    }
    await handleUrlImport(env, message, argument.split(/\s+/)[0]);
    return;
  }

  switch (command) {
    case "/start":
      await setupBotCommands(env, chatId);
      await sendText(env, chatId, HELP, null, {
        inline_keyboard: [[{ text: "📦 الكود المصدري", callback_data: "sys:source" }]],
      });
      return;
    case "/help":
      await sendText(env, chatId, HELP, null, {
        inline_keyboard: [[{ text: "📦 الكود المصدري", callback_data: "sys:source" }]],
      });
      return;
    case "/formats":
      await sendText(env, chatId,
        "الصيغ المدعومة:\n" +
        "📷 صور (تحويل بينها): JPG، PNG، WEBP، GIF، BMP، TIFF، ICO، PPM — وأيضاً AVIF وHEIC وSVG عبر خدمة ثقيلة عند تفعيلها.\n" +
        "📄 مستندات تنشأ من الصور: PDF، بوربوينت PPTX، وورد DOCX، ZIP.\n" +
        "🗂 ملفات تُعالج: PDF، PPTX، DOCX، XLSX، TXT، CSV، MD، ZIP.\n" +
        "البوت يتعرف على صيغة ملفك تلقائياً وما يعرضها ضمن خيارات التحويل حتى لا يصير التباس.");
      return;
    case "/source":
      await handleSource(env, chatId, userId);
      return;
    case "/queue":
    case "/list": {
      const snapshot = await storeCall(env, userId, "snapshot");
      const sections = [];
      const render = (label, items) => items.length
        ? `${label} (${items.length}):\n${items.map((item, i) => `${i + 1}. ${displayName(item)}`).join("\n")}` : null;
      for (const section of [
        render("الصور", snapshot.images),
        render("ملفات PDF", snapshot.pdfs),
        render("الملفات", snapshot.files),
      ]) if (section) sections.push(section);
      if (!sections.length) {
        await sendText(env, chatId, "القائمة فارغة. أرسل صورة أو ملفاً حتى نبدأ.");
        return;
      }
      await sendText(env, chatId, sections.join("\n\n"));
      if (snapshot.images.length) await showMenu(env, chatId, userId, "image");
      if (snapshot.pdfs.length) await showMenu(env, chatId, userId, "pdf");
      if (snapshot.files.length) await showMenu(env, chatId, userId, "file");
      return;
    }
    case "/undo": {
      const result = await storeCall(env, userId, "undo");
      await sendText(env, chatId, result.removed
        ? `انحذف آخر ملف (${displayName(result.removed)}). بقى: ${result.images} صورة، ${result.pdfs} PDF، ${result.files} ملف.`
        : "القائمة فارغة أصلاً.");
      return;
    }
    case "/clear":
      await storeCall(env, userId, "clear", {});
      await sendText(env, chatId, "انمسحت كل القوائم 🗑");
      return;
    case "/done": {
      const snapshot = await storeCall(env, userId, "snapshot");
      if (snapshot.pdfs.length >= 2) {
        await startJob(env, { chatId, userId, kind: "pdf", action: "pdf:merge", origin });
      } else if (snapshot.images.length) {
        await showMenu(env, chatId, userId, "image");
      } else {
        await sendText(env, chatId, "القائمة فارغة. أرسل ملفات أولاً.");
      }
      return;
    }
    case "/name": {
      if (argument) {
        const name = sanitizeName(argument, "");
        if (!name) { await sendText(env, chatId, "هذا الاسم غير صالح."); return; }
        await storeCall(env, userId, "setOutputName", { name });
        await sendText(env, chatId, `صار اسم الملف الناتج «${name}» ✅`);
        return;
      }
      await storeCall(env, userId, "setAwaiting", { awaiting: { type: "outputName", chatId } });
      await sendText(env, chatId, "✏️ أرسل اسم الملف الناتج (بدون الامتداد). للإلغاء /cancel");
      return;
    }
    case "/logo":
      await storeCall(env, userId, "setAwaiting", { awaiting: { type: "logo", chatId } });
      await sendText(env, chatId, "أرسل صورة الشعار الآن (يفضّل PNG بخلفية شفافة). للإلغاء /cancel");
      return;
    case "/dellogo":
      await storeCall(env, userId, "clearLogo");
      await sendText(env, chatId, "انحذف الشعار المحفوظ.");
      return;
    case "/report": {
      const check = await storeCall(env, userId, "reportCheck", {});
      if (!check.allowed) {
        await sendText(env, chatId,
          `تكدر ترسل بلاغاً جديداً بعد ${check.waitMinutes} دقيقة (حد بلاغ واحد كل ربع ساعة).`);
        return;
      }
      if (argument) {
        const consumed = await storeCall(env, userId, "reportCheck", { consume: true });
        if (!consumed.allowed) {
          await sendText(env, chatId, `تكدر ترسل بلاغاً جديداً بعد ${consumed.waitMinutes} دقيقة.`);
          return;
        }
        await saveReport(env, message, argument.slice(0, 2000));
        await sendText(env, chatId, "وصل بلاغك ✅ راح يشوفه Muse ويفحص الخطأ ويصلّحه. شكراً لتنبيهك.");
        return;
      }
      await storeCall(env, userId, "setAwaiting", { awaiting: { type: "report", chatId } });
      await sendText(env, chatId,
        "📩 اشرح المشكلة أو الخطأ اللي واجهته بالبوت (شنو أرسلت وشنو صار)، ورسالتك توصل Muse مباشرة حتى يفحصها ويصلّحها.\nللإلغاء /cancel");
      return;
    }
    case "/forgetme":
      await storeCall(env, userId, "reset");
      await sendText(env, chatId, "انحذفت كل بياناتك عند البوت: القوائم والشعار والإعدادات 🗑");
      return;
    case "/pdftext": {
      if (!argument) {
        await sendText(env, chatId, "استخدم: /pdftext وبعدها النص (إنجليزي وأرقام حالياً)");
        return;
      }
      try {
        const pdf = await textToPdf(argument.slice(0, 5000));
        await sendDocumentBytes(env, chatId, pdf, "text.pdf", "صار النص PDF ✅");
      } catch (e) {
        await sendText(env, chatId, `⚠️ ${safeErrorText(e)}`);
      }
      return;
    }
    default: {
      const importUrl = extractImportUrl(text);
      if (importUrl) {
        await handleUrlImport(env, message, importUrl);
        return;
      }
      await sendText(env, chatId,
        "أرسل صورة أو ملف PDF أو مستنداً أو رابطاً مباشراً لملف، واختر من الأزرار، أو اكتب /help لشرح الخدمات.\nوإذا واجهت خطأ بالبوت اكتب /report.");
    }
  }
}

// --------------------------------------------------------- Muse bridge API
// Paused by owner request; endpoints stay for health/webhook management.

async function loadQueue(env) {
  const raw = await env.QUEUE.get("queue:requests");
  return raw ? JSON.parse(raw) : [];
}

async function saveQueue(env, queue) {
  const cutoff = Date.now() / 1000 - 24 * 3600;
  const kept = queue.filter((r) => r.status === "pending" || r.date > cutoff).slice(-100);
  await env.QUEUE.put("queue:requests", JSON.stringify(kept));
}

async function listRequests(env, status) {
  const records = (await loadQueue(env)).filter((r) => !status || r.status === status);
  records.sort((a, b) => a.date - b.date || a.update_id - b.update_id);
  return records;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/telegram/webhook" && request.method === "POST") {
      if (!safeEqual(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", env.WEBHOOK_SECRET || "")) {
        return json({ ok: false, error: "bad secret" }, 401);
      }
      const update = await request.json().catch(() => null);
      if (update) ctx.waitUntil(handleUpdate(env, update, url.origin));
      return json({ ok: true });
    }

    if (path === "/internal/step" && request.method === "POST") {
      if (!safeEqual(request.headers.get("X-Internal-Key") || "", internalKey(env))) {
        return json({ ok: false, error: "bad secret" }, 401);
      }
      const body = await request.json().catch(() => ({}));
      if (body.userId && body.jobId) {
        ctx.waitUntil(processStep(env, body.userId, body.jobId, body.secret || null));
      }
      return json({ ok: true });
    }

    if (!path.startsWith("/muse/")) return json({ ok: false, error: "not found" }, 404);
    if (path === "/muse/ping") {
      // Cached in-isolate so public ping spam cannot drain KV reads.
      const now = Date.now();
      if (!globalThis.__pdfifyPingCache || now - globalThis.__pdfifyPingCache.at > 5000) {
        const pending = await listRequests(env, "pending");
        const reportsRaw = await env.QUEUE.get("reports:list");
        const reports = reportsRaw ? JSON.parse(reportsRaw) : [];
        globalThis.__pdfifyPingCache = {
          at: now, pending: pending.length,
          reports: reports.filter((r) => r.status === "new").length,
        };
      }
      const { pending, reports } = globalThis.__pdfifyPingCache;
      return json({ ok: true, pending, reports });
    }
    if (!bridgeAuthorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);

    if (path === "/muse/health") {
      const pending = await listRequests(env, "pending");
      const me = await tgCall(env, "getMe", {});
      return json({
        ok: true,
        bot: me.ok ? { id: me.result.id, username: me.result.username, name: me.result.first_name } : null,
        bot_ok: Boolean(me.ok),
        pending: pending.length,
        paired: Boolean(await env.QUEUE.get("config:owner_id")),
        muse_link: "paused",
        version: BOT_VERSION,
        reports_pending: (JSON.parse((await env.QUEUE.get("reports:list")) || "[]"))
          .filter((r) => r.status === "new").length,
        hf_helper: Boolean(env.HF_SPACE_URL && env.HF_SHARED_SECRET),
        batch_queue: env.BATCH ? "durable-object" : "kv-fallback",
        tools: [
          "ordered-batch-queue", "image-convert", "images-to-one-pdf", "image-scan-clean",
          "image-compress", "image-sticker", "image-logo-watermark", "zip",
          "pdf-merge", "pdf-split", "pdf-extract-pages", "pdf-delete-pages",
          "pdf-reverse", "pdf-rotate", "pdf-page-numbers", "pdf-watermark",
          "pdf-compress-light", "pdf-a4", "pdf-crop", "pdf-rename-metadata",
          "pdf-encrypt-aes256", "pdf-decrypt", "pdf-extract-images", "text-to-pdf",
          "image-formats-jpg-png-webp-gif-bmp-tiff-ico-ppm", "images-to-pptx",
          "images-to-docx", "smart-compress", "watermark-opacity", "output-naming",
          "office-extract", "zip-extract", "pdf-nup", "pdf-sanitize",
          "report-command", "menu-commands", "url-import-60mb", "url-import-fast-cache-parallel", "auto-compress-50mb", "split-merge-back", "source-link-and-zip",
        ],
      });
    }

    if (path === "/muse/setup-commands" && request.method === "POST") {
      await setupBotCommands(env, null);
      return json({ ok: true, commands: BOT_COMMANDS.map((c) => c.command) });
    }

    if (path === "/muse/reports") {
      const reports = JSON.parse((await env.QUEUE.get("reports:list")) || "[]");
      const status = url.searchParams.get("status");
      return json({
        ok: true,
        reports: status ? reports.filter((r) => r.status === status) : reports,
      });
    }

    if (path === "/muse/reports/ack" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const reports = JSON.parse((await env.QUEUE.get("reports:list")) || "[]");
      let done = 0;
      for (const report of reports) {
        if ((body.ids || []).includes(report.id) && report.status === "new") {
          report.status = body.status === "fixed" ? "fixed" : "seen";
          done++;
        }
      }
      if (done) await env.QUEUE.put("reports:list", JSON.stringify(reports));
      return json({ ok: true, done });
    }

    if (path === "/muse/setup-webhook" && request.method === "POST") {
      await setupBotCommands(env, null);
      const result = await tgCall(env, "setWebhook", {
        url: `${url.origin}/telegram/webhook`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "edited_message", "callback_query"],
        drop_pending_updates: false,
      });
      return json(result, result.ok ? 200 : 502);
    }

    if (path === "/muse/webhook-info") {
      const result = await tgCall(env, "getWebhookInfo", {});
      return json(result, result.ok ? 200 : 502);
    }

    if (path === "/muse/delete-webhook" && request.method === "POST") {
      const result = await tgCall(env, "deleteWebhook", { drop_pending_updates: false });
      return json(result, result.ok ? 200 : 502);
    }

    if (path === "/muse/inbox") {
      return json({ ok: true, requests: await listRequests(env, "pending") });
    }

    if (path === "/muse/ack" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const queue = await loadQueue(env);
      let done = 0;
      for (const record of queue) {
        if ((body.ids || []).includes(record.id) && record.status === "pending") {
          record.status = "done";
          done++;
        }
      }
      if (done) await saveQueue(env, queue);
      return json({ ok: true, done });
    }

    if (path === "/muse/reply" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (!body.chat_id || !body.text) return json({ ok: false, error: "chat_id and text required" }, 400);
      // "owner" resolves to the paired owner's private chat without
      // exposing their id to the caller.
      const chatId = body.chat_id === "owner"
        ? Number(await env.QUEUE.get("config:owner_id"))
        : body.chat_id;
      if (!chatId) return json({ ok: false, error: "owner not paired" }, 409);
      const result = await sendText(env, chatId, body.text, body.reply_to_message_id);
      return json(result, result.ok ? 200 : 502);
    }

    if (path === "/muse/send-file" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (!body.chat_id || !body.file_url) return json({ ok: false, error: "chat_id and file_url required" }, 400);
      const chatId = body.chat_id === "owner"
        ? Number(await env.QUEUE.get("config:owner_id"))
        : body.chat_id;
      if (!chatId) return json({ ok: false, error: "owner not paired" }, 409);
      const methods = { photo: ["sendPhoto", "photo"], video: ["sendVideo", "video"], audio: ["sendAudio", "audio"], document: ["sendDocument", "document"] };
      const [method, field] = methods[body.type] || methods.document;
      let fileUrl;
      try { fileUrl = new URL(body.file_url); } catch {
        return json({ ok: false, error: "bad file_url" }, 400);
      }
      const host = fileUrl.hostname.toLowerCase();
      const privateHost = host === "localhost" || host.endsWith(".local") ||
        /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":") ||
        host === "metadata.google.internal";
      if (fileUrl.protocol !== "https:" || privateHost) {
        return json({ ok: false, error: "file_url must be a public https URL" }, 400);
      }
      const fileRes = await fetch(fileUrl, { redirect: "manual" });
      if (!fileRes.ok) return json({ ok: false, error: `file download ${fileRes.status}` }, 502);
      const declared = Number(fileRes.headers.get("Content-Length") || 0);
      if (declared > 49 * 1024 * 1024) return json({ ok: false, error: "file too large" }, 413);
      const fileBytes = new Uint8Array(await fileRes.arrayBuffer());
      if (fileBytes.length > 49 * 1024 * 1024) return json({ ok: false, error: "file too large" }, 413);
      const blob = new Blob([fileBytes]);
      const form = new FormData();
      form.append("chat_id", String(chatId));
      if (body.caption) form.append("caption", String(body.caption).slice(0, 1024));
      form.append(field, blob, body.file_name || "file");
      const res = await fetch(`${TG}/bot${env.BOT_TOKEN}/${method}`, { method: "POST", body: form });
      const result = await res.json();
      return json(result, result.ok ? 200 : 502);
    }

    if (path.startsWith("/muse/file/")) {
      const fileId = decodeURIComponent(path.slice("/muse/file/".length));
      if (!/^[A-Za-z0-9_-]{10,200}$/.test(fileId)) {
        return json({ ok: false, error: "bad file id" }, 400);
      }
      const info = await tgCall(env, "getFile", { file_id: fileId });
      if (!info.ok) return json(info, 502);
      const fileRes = await fetch(`${TG}/file/bot${env.BOT_TOKEN}/${info.result.file_path}`);
      return new Response(fileRes.body, {
        status: fileRes.status,
        headers: { "Content-Type": fileRes.headers.get("Content-Type") || "application/octet-stream" },
      });
    }

    return json({ ok: false, error: "not found" }, 404);
  },
};

export { compressToFit, splitToFit };
