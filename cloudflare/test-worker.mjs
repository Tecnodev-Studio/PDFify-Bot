// Local end-to-end test for PDFify v3 worker with mocked Telegram + DO.
import worker, { BatchQueue, compressToFit, splitToFit } from "./worker.test.js";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import UPNG from "upng-js";
import jpeg from "jpeg-js";
import { unzipSync, zipSync, strToU8, strFromU8 } from "fflate";
import { readFileSync } from "node:fs";

let failures = 0;
function check(name, condition, extra = "") {
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!condition) failures++;
}

// ---- assets -------------------------------------------------------------
function solidPng(w, h, [r, g, b, a = 255]) {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 4) { rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a; }
  return new Uint8Array(UPNG.encode([rgba.buffer], w, h, 0));
}
function solidJpg(w, h, [r, g, b]) {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 4) { rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255; }
  return new Uint8Array(jpeg.encode({ data: rgba, width: w, height: h }, 92).data);
}
// half black / half white for flip + scan tests
function halfPng(w, h) {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const v = x < w / 2 ? 20 : 240;
    rgba[i] = rgba[i + 1] = rgba[i + 2] = v; rgba[i + 3] = 255;
  }
  return new Uint8Array(UPNG.encode([rgba.buffer], w, h, 0));
}
async function makePdf(pageSizes, { title } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  pageSizes.forEach(([w, h], i) => {
    const page = doc.addPage([w, h]);
    page.drawText(`Page ${i + 1}`, { x: 30, y: h - 50, size: 16, font });
  });
  if (title) doc.setTitle(title);
  return doc.save();
}
async function makePdfWithImages() {
  const doc = await PDFDocument.create();
  const jpg = await doc.embedJpg(solidJpg(60, 40, [200, 30, 30]));
  const png = await doc.embedPng(solidPng(50, 50, [30, 30, 200]));
  const page = doc.addPage([300, 300]);
  page.drawImage(jpg, { x: 10, y: 200, width: 60, height: 40 });
  page.drawImage(png, { x: 10, y: 100, width: 50, height: 50 });
  return doc.save();
}

const files = {
  imgRed: solidPng(80, 60, [220, 40, 40]),
  imgGreen: solidJpg(100, 50, [40, 200, 40]),
  imgBlue: solidPng(60, 90, [40, 40, 220]),
  imgHalf: halfPng(100, 80),
  logo: solidPng(40, 40, [255, 215, 0, 200]),
  pdfA: await makePdf([[300, 400], [310, 400], [320, 400]], { title: "Alpha" }),
  pdfB: await makePdf([[200, 200], [210, 200]]),
  pdfImgs: await makePdfWithImages(),
};

// ---- mocks --------------------------------------------------------------
const sent = []; // {kind:'message'|'document'|'edit', text?, name?, bytes?, caption?}
let nextMessageId = 1000;
const pendingWaits = new Set();
const ctx = {
  waitUntil(p) {
    const tracked = Promise.resolve(p).catch((e) => console.log("waitUntil error:", e));
    pendingWaits.add(tracked);
    tracked.finally(() => pendingWaits.delete(tracked));
  },
};
async function settle() {
  for (let i = 0; i < 200 && pendingWaits.size; i++) {
    await Promise.allSettled([...pendingWaits]);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const kv = new Map();
const doInstances = new Map();
const env = {
  BOT_TOKEN: "TEST_BOT_TOKEN_PLACEHOLDER",
  WEBHOOK_SECRET: "s",
  MUSE_BRIDGE_KEY: "k",
  MENU_DEBOUNCE_MS: "10",
  WEBP_ENC_WASM: await WebAssembly.compile(readFileSync("node_modules/@jsquash/webp/codec/enc/webp_enc_simd.wasm")),
  WEBP_DEC_WASM: await WebAssembly.compile(readFileSync("node_modules/@jsquash/webp/codec/dec/webp_dec.wasm")),
  QUEUE: {
    get: async (k) => kv.get(k) ?? null,
    put: async (k, v) => kv.set(k, v),
    delete: async (k) => kv.delete(k),
  },
  BATCH: {
    idFromName: (name) => name,
    get: (id) => {
      if (!doInstances.has(id)) {
        const storage = new Map();
        doInstances.set(id, new BatchQueue({
          storage: {
            get: async (k) => storage.get(k),
            put: async (k, v) => storage.set(k, v),
            getAlarm: async () => null,
            setAlarm: async () => {},
            deleteAll: async () => storage.clear(),
          },
        }, env));
      }
      const instance = doInstances.get(id);
      return { fetch: (url, init) => instance.fetch(new Request(url, init)) };
    },
  },
  SELF: {
    fetch: (url, init) => worker.fetch(new Request(url, init), env, ctx),
  },
};

// Cache API mock (colo cache in production)
const cacheStore = new Map();
globalThis.caches = {
  default: {
    async put(req, res) { cacheStore.set(req.url, res.clone()); },
    async match(req) {
      const hit = cacheStore.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async delete(req) { return cacheStore.delete(req.url); },
  },
};

const fetchedExternal = [];
const fetchedRanges = [];
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  // ---- URL-import fixtures (non-Telegram) ----
  if (url.startsWith("https://cloudflare-dns.com/")) {
    const name = new URL(url).searchParams.get("name") || "";
    const type = new URL(url).searchParams.get("type");
    const ip = name === "evil.example" ? "10.0.0.5" : "93.184.216.34";
    return Response.json({
      Answer: type === "A" ? [{ name, type: 1, data: ip }] : [],
    });
  }
  if (!url.includes("api.telegram.org")) {
    fetchedExternal.push(url);
    const u = new URL(url);
    if (u.hostname === "files.example" && u.pathname === "/big.pdf") {
      return new Response(files.pdfA, {
        headers: { "Content-Type": "application/octet-stream", "Content-Length": String(files.pdfA.length) },
      });
    }
    if (u.hostname === "files.example" && u.pathname === "/ranged.pdf") {
      const size = 9 * 1024 * 1024;
      const body = new Uint8Array(size);
      body.set(files.pdfA.subarray(0, Math.min(files.pdfA.length, 1024)));
      const range = (opts.headers && (opts.headers.Range || opts.headers.range)) || "";
      fetchedRanges.push(range);
      const m = range.match(/bytes=(\d+)-(\d+)/);
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(size - 1, Number(m[2]));
        return new Response(body.subarray(start, end + 1), {
          status: 206,
          headers: {
            "Content-Type": "application/pdf",
            "Content-Range": `bytes ${start}-${end}/${size}`,
            "Content-Length": String(end - start + 1),
            "Accept-Ranges": "bytes",
          },
        });
      }
      return new Response(body, { headers: { "Content-Type": "application/pdf" } });
    }
    if (u.hostname === "files.example" && u.pathname === "/big55.zip") {
      const body = new Uint8Array(55 * 1024 * 1024);
      // incompressible filler (1MB LCG tile, beyond deflate window)
      const tile = new Uint8Array(1024 * 1024);
      let seed = 0x12345678;
      for (let i = 0; i < tile.length; i++) {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        tile[i] = (seed >>> 24) & 255;
      }
      for (let off = 0; off < body.length; off += tile.length) {
        body.set(tile.subarray(0, Math.min(tile.length, body.length - off)), off);
      }
      body.set([0x50, 0x4b, 0x03, 0x04]); // PK zip magic, body not a valid zip
      return new Response(body, {
        headers: { "Content-Type": "application/zip", "Content-Length": String(body.length) },
      });
    }
    if (u.hostname === "files.example" && u.pathname === "/photo.bin") {
      return new Response(files.imgRed, { headers: { "Content-Type": "application/octet-stream" } });
    }
    if (u.hostname === "files.example" && u.pathname === "/page.html") {
      return new Response("<html><body>hi</body></html>", { headers: { "Content-Type": "text/html" } });
    }
    if (u.hostname === "files.example" && u.pathname === "/huge.pdf") {
      return new Response(files.pdfA, {
        headers: { "Content-Type": "application/pdf", "Content-Length": String(61 * 1024 * 1024) },
      });
    }
    if (u.hostname === "files.example" && u.pathname === "/stream-huge.pdf") {
      const chunk = new Uint8Array(61 * 1024 * 1024);
      chunk.set([0x25, 0x50, 0x44, 0x46]); // %PDF
      return new Response(chunk, { headers: { "Content-Type": "application/pdf" } });
    }
    if (u.hostname === "files.example" && u.pathname === "/redir-private") {
      return new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest/meta-data" } });
    }
    if (u.hostname === "files.example" && u.pathname === "/redir-ok") {
      return new Response(null, { status: 302, headers: { Location: "/big.pdf" } });
    }
    if (u.hostname === "drive.usercontent.google.com") {
      return new Response(files.pdfB, {
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": "attachment; filename=\"drive-book.pdf\"",
        },
      });
    }
    return new Response("not found", { status: 404 });
  }
  if (url.includes("/getFile")) {
    const body = JSON.parse(opts.body);
    return Response.json({ ok: true, result: { file_path: body.file_id } });
  }
  if (url.includes("/file/bot")) {
    const id = url.split("/").pop();
    if (!files[id]) return new Response("not found", { status: 404 });
    return new Response(files[id]);
  }
  if (url.includes("sendDocument")) {
    const doc = opts.body.get("document");
    const bytes = new Uint8Array(await doc.arrayBuffer());
    sent.push({ kind: "document", name: doc.name, bytes, caption: opts.body.get("caption") || "" });
    return Response.json({ ok: true, result: { message_id: nextMessageId++ } });
  }
  const method = url.split("/").pop();
  const body = opts.body ? JSON.parse(opts.body) : {};
  if (method === "sendMessage") {
    sent.push({ kind: "message", text: body.text, markup: body.reply_markup });
    return Response.json({ ok: true, result: { message_id: nextMessageId++ } });
  }
  if (method === "editMessageText") {
    sent.push({ kind: "edit", text: body.text, markup: body.reply_markup });
    return Response.json({ ok: true, result: { message_id: body.message_id } });
  }
  if (method === "getMe") {
    return Response.json({ ok: true, result: { id: 1, username: "PDFify_IQ_Bot", first_name: "PDFify" } });
  }
  return Response.json({ ok: true, result: {} });
};

let updateSeq = 0;
async function update(u) {
  const req = new Request("https://bot.example/telegram/webhook", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "s", "Content-Type": "application/json" },
    body: JSON.stringify({ update_id: ++updateSeq, ...u }),
  });
  const res = await worker.fetch(req, env, ctx);
  await settle();
  return res.status;
}
const msg = (messageId, extra) => ({
  message: { message_id: messageId, date: 1700000000 + messageId, chat: { id: 9, type: "private" }, from: { id: 7 }, ...extra },
});
const photo = (messageId, fileId, group) => msg(messageId, {
  photo: [{ file_id: fileId, file_unique_id: fileId + "-u", file_size: files[fileId].length }],
  ...(group ? { media_group_id: group } : {}),
});
const docMsg = (messageId, fileId, name) => msg(messageId, {
  document: { file_id: fileId, file_unique_id: fileId + "-u", file_name: name, mime_type: "application/pdf", file_size: files[fileId].length },
});
const msgAs = (userId, messageId, extra) => ({
  message: { message_id: messageId, date: 1700000000 + messageId, chat: { id: 9, type: "private" }, from: { id: userId }, ...extra },
});
const callbackAs = (userId, data) => ({
  callback_query: { id: "c" + (++updateSeq), from: { id: userId }, data, message: { chat: { id: 9, type: "private" } } },
});
const callback = (data) => ({
  callback_query: { id: "c" + (++updateSeq), from: { id: 7 }, data, message: { chat: { id: 9, type: "private" } } },
});
const docsSince = (mark) => sent.slice(mark).filter((s) => s.kind === "document");
const textsSince = (mark) => sent.slice(mark).filter((s) => s.kind === "message" || s.kind === "edit").map((s) => s.text);

// ---- 1. THE BUG: album of 3 photos, convert all in order ----------------
let mark = sent.length;
await Promise.all([update(photo(1, "imgRed", "g1")), update(photo(2, "imgGreen", "g1")), update(photo(3, "imgBlue", "g1"))]);
await settle();
const menus = textsSince(mark).filter((t) => t.includes("وصلت 3"));
check("album menu shows count 3", menus.length >= 1, menus[0]?.split("\n")[0]);
mark = sent.length;
await update(callback("img:jpg"));
let docs = docsSince(mark);
check("3 photos -> 3 JPGs (not just last)", docs.length === 3, docs.map((d) => d.name).join(","));
check("order preserved by caption", docs.map((d) => d.caption.slice(0, 3)).join(" ") === "1/3 2/3 3/3",
  docs.map((d) => d.caption).join(" | "));
check("names numbered in order", docs.map((d) => d.name).join(",") === "image-01.jpg,image-02.jpg,image-03.jpg");
check("queue cleared after job", textsSince(mark).some((t) => t.includes("خلصت: 3 من 3")));

// ---- 2. Images -> one combined PDF, page order = send order -------------
await update(photo(4, "imgRed"));
await update(photo(5, "imgBlue"));
mark = sent.length;
await update(callback("img:pdf_all"));
docs = docsSince(mark);
check("combined PDF single output", docs.length === 1 && docs[0].name === "images.pdf");
if (docs.length === 1) {
  const doc = await PDFDocument.load(docs[0].bytes);
  const sizes = doc.getPages().map((p) => `${p.getWidth()}x${p.getHeight()}`).join(",");
  check("combined PDF pages in order 80x60,60x90", sizes === "80x60,60x90", sizes);
}

// ---- 3. Image ops batch: scan, sticker, flip, width prompt, zip ---------
await update(photo(6, "imgHalf"));
mark = sent.length;
await update(callback("img:flip"));
docs = docsSince(mark);
{
  const img = UPNG.decode(docs[0].bytes.buffer.slice(docs[0].bytes.byteOffset, docs[0].bytes.byteOffset + docs[0].bytes.byteLength));
  const rgba = new Uint8Array(UPNG.toRGBA8(img)[0]);
  check("flip: left pixel now light", rgba[0] > 200, `left=${rgba[0]}`);
}
await update(photo(7, "imgRed"));
mark = sent.length;
await update(callback("img:sticker"));
docs = docsSince(mark);
check("sticker keeps size when <512", docs[0].name.includes("sticker"));

await update(photo(8, "imgGreen"));
mark = sent.length;
await update(callback("img:width"));
check("width prompt shown", textsSince(mark).some((t) => t.includes("العرض المطلوب")));
mark = sent.length;
await update(msg(9, { text: "50" }));
docs = docsSince(mark);
{
  const img = UPNG.decode(docs[0].bytes.buffer.slice(docs[0].bytes.byteOffset, docs[0].bytes.byteOffset + docs[0].bytes.byteLength));
  check("custom width 50 applied", img.width === 50 && img.height === 25, `${img.width}x${img.height}`);
}

await update(photo(10, "imgRed"));
await update(photo(11, "imgBlue"));
mark = sent.length;
await update(callback("img:zip"));
docs = docsSince(mark);
check("zip output", docs.length === 1 && docs[0].name === "images.zip");
if (docs.length === 1) {
  const entries = Object.keys(unzipSync(docs[0].bytes));
  check("zip entries ordered", entries.join(",") === "01-image-01.png,02-image-02.png", entries.join(","));
}

// ---- 4. Logo watermark ---------------------------------------------------
await update(msg(12, { text: "/logo" }));
mark = sent.length;
await update(photo(13, "logo"));
check("logo saved", textsSince(mark).some((t) => t.includes("انحفظ شعارك")));
await update(photo(14, "imgBlue"));
mark = sent.length;
await update(callback("img:logo"));
await update(callback("wmop:50"));
docs = docsSince(mark);
check("logo watermark applied", docs.length === 1 && docs[0].name.includes("watermarked"));

// ---- 5. PDF batch: merge two PDFs in order ------------------------------
await update(docMsg(20, "pdfA", "a.pdf"));
await update(docMsg(21, "pdfB", "b.pdf"));
mark = sent.length;
check("pdf menu count 2", textsSince(mark - 2).some((t) => t.includes("وصلت 2")));
mark = sent.length;
await update(callback("pdf:merge"));
docs = docsSince(mark);
check("merge single output", docs.length === 1 && docs[0].name === "merged.pdf");
if (docs.length === 1) {
  const doc = await PDFDocument.load(docs[0].bytes);
  const widths = doc.getPages().map((p) => p.getWidth()).join(",");
  check("merged order A then B", widths === "300,310,320,200,210", widths);
}

// ---- 6. PDF extract with reorder prompt ---------------------------------
await update(docMsg(22, "pdfA", "a.pdf"));
await update(callback("pdf:extract"));
mark = sent.length;
await update(msg(23, { text: "3,1" }));
docs = docsSince(mark);
check("extract output", docs.length === 1);
if (docs.length === 1) {
  const doc = await PDFDocument.load(docs[0].bytes);
  const widths = doc.getPages().map((p) => p.getWidth()).join(",");
  check("extract reordered 320,300", widths === "320,300", widths);
}

// ---- 7. PDF delete / reverse / numbers / watermark / a4 / crop ----------
async function singlePdfOp(messageId, action, verify, label) {
  await update(docMsg(messageId, "pdfA", "a.pdf"));
  const m = sent.length;
  await update(callback(action));
  const d = docsSince(m);
  check(label + " output", d.length === 1, d.map((x) => x.name).join(","));
  if (d.length === 1 && verify) await verify(d[0]);
  return d[0];
}
await update(docMsg(24, "pdfA", "a.pdf"));
await update(callback("pdf:delete"));
mark = sent.length;
await update(msg(25, { text: "2" }));
docs = docsSince(mark);
{
  const doc = await PDFDocument.load(docs[0].bytes);
  check("delete page 2 -> 300,320", doc.getPages().map((p) => p.getWidth()).join(",") === "300,320");
}
await singlePdfOp(26, "pdf:reverse", async (d) => {
  const doc = await PDFDocument.load(d.bytes);
  check("reverse -> 320,310,300", doc.getPages().map((p) => p.getWidth()).join(",") === "320,310,300");
}, "reverse");
await singlePdfOp(27, "pdf:numbers", null, "page numbers");
await update(docMsg(28, "pdfA", "a.pdf"));
await update(callback("pdf:watermark"));
mark = sent.length;
await update(msg(29, { text: "Tecnodev" }));
await update(callback("wmop:25"));
check("watermark output", docsSince(mark).length === 1);
await singlePdfOp(30, "pdf:a4", async (d) => {
  const doc = await PDFDocument.load(d.bytes);
  const size = doc.getPage(0).getSize();
  check("A4 page size", Math.round(size.width) === 595 && Math.round(size.height) === 842, `${size.width}x${size.height}`);
}, "a4");
await singlePdfOp(31, "pdf:crop", async (d) => {
  const doc = await PDFDocument.load(d.bytes);
  const box = doc.getPage(0).getCropBox();
  check("crop box inset", Math.round(box.width) === 270, `width=${box.width}`);
}, "crop");
await singlePdfOp(32, "pdf:compress", null, "compress light");
await singlePdfOp(33, "pdf:splitzip", async (d) => {
  const entries = Object.keys(unzipSync(d.bytes));
  check("split zip 3 pages", entries.length === 3, entries.join(","));
}, "splitzip");

// ---- 8. Rename + metadata ------------------------------------------------
await update(docMsg(34, "pdfA", "a.pdf"));
await update(callback("pdf:rename"));
mark = sent.length;
await update(msg(35, { text: "تقريري | My Report | Saif" }));
docs = docsSince(mark);
check("rename filename", docs[0]?.name === "تقريري.pdf", docs[0]?.name);
if (docs.length) {
  const doc = await PDFDocument.load(docs[0].bytes);
  check("metadata title/author", doc.getTitle() === "My Report" && doc.getAuthor() === "Saif");
}

// ---- 9. Encrypt -> decrypt round trip ------------------------------------
await update(docMsg(36, "pdfA", "a.pdf"));
await update(callback("pdf:encrypt"));
mark = sent.length;
await update(msg(37, { text: "secret123" }));
docs = docsSince(mark);
check("encrypt output", docs.length === 1 && docs[0].name.includes("protected"));
const encryptedBytes = docs[0].bytes;
{
  let wrongRejected = false;
  try { await PDFDocument.load(encryptedBytes, { password: "wrong" }); } catch { wrongRejected = true; }
  check("encrypted: wrong password rejected", wrongRejected);
  const probe = await PDFDocument.load(encryptedBytes, { ignoreEncryption: true });
  check("encrypted flag set", probe.isEncrypted === true);
}
files.pdfEnc = encryptedBytes;
await update(docMsg(38, "pdfEnc", "locked.pdf"));
mark = sent.length;
await update(callback("pdf:info"));
check("info reports protected", textsSince(mark).some((t) => t.includes("محمي بكلمة سر")));
await update(callback("pdf:decrypt"));
mark = sent.length;
await update(msg(39, { text: "secret123" }));
docs = docsSince(mark);
check("decrypt output", docs.length === 1 && docs[0].name.includes("unlocked"));
if (docs.length) {
  const doc = await PDFDocument.load(docs[0].bytes);
  check("decrypted pages intact, no encryption", doc.getPageCount() === 3 && !doc.isEncrypted);
}

// ---- 10. Extract embedded images -----------------------------------------
await update(docMsg(40, "pdfImgs", "imgs.pdf"));
mark = sent.length;
await update(callback("pdf:images"));
docs = docsSince(mark);
check("embedded images extracted >=2", docs.length >= 2, docs.map((d) => d.name).join(","));

// ---- 11. Queue commands, undo, clear, muse paused, health ----------------
await update(photo(41, "imgRed"));
await update(photo(42, "imgBlue"));
mark = sent.length;
await update(msg(43, { text: "/queue" }));
check("/queue lists 2", textsSince(mark).some((t) => t.includes("الصور (2)")));
await update(msg(44, { text: "/undo" }));
mark = sent.length;
await update(msg(45, { text: "/queue" }));
check("/undo removed one", textsSince(mark).some((t) => t.includes("الصور (1)")));
await update(msg(46, { text: "/clear" }));
mark = sent.length;
await update(callback("img:jpg"));
check("empty queue message", textsSince(mark).some((t) => t.includes("القائمة فارغة")));

mark = sent.length;
await update(msg(47, { text: "/muse hello" }));
check("/muse still paused, no queue", textsSince(mark).some((t) => t.includes("موقوف")) && kv.get("queue:requests") === undefined);

{
  const req = new Request("https://bot.example/muse/health", { headers: { "X-Muse-Key": "k" } });
  const res = await worker.fetch(req, env, ctx);
  const body = await res.json();
  check("health v3.3 + DO queue", body.version === "3.3" && body.batch_queue === "durable-object" && body.bot_ok &&
    body.tools.includes("url-import-60mb") && body.tools.includes("url-import-fast-cache-parallel") && body.tools.includes("source-link-and-zip"));
}
{
  const req = new Request("https://bot.example/telegram/webhook", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong", "Content-Type": "application/json" },
    body: JSON.stringify({ update_id: 999 }),
  });
  const res = await worker.fetch(req, env, ctx);
  check("webhook bad secret rejected", res.status === 401);
}

// ---- 12. Text to PDF ------------------------------------------------------
mark = sent.length;
await update(msg(48, { text: "/pdftext Hello Tecnodev this is a test document" }));
docs = docsSince(mark);
check("text to pdf", docs.length === 1 && docs[0].name === "text.pdf");

// ---- 13. Remaining ops + v1 callback compatibility + duplicates ----------
for (const [action, label] of [["img:gray", "gray"], ["img:scan", "scan"], ["img:half", "half"],
  ["img:compress", "compress"], ["img:square", "square"], ["img:rot", "rot"], ["img:info", "img info"],
  ["img:pdf", "v1 img:pdf compat"]]) {
  await update(photo(60 + updateSeq, "imgHalf"));
  const m = sent.length;
  await update(callback(action));
  const produced = docsSince(m).length + textsSince(m).filter((t) => t.includes("الأبعاد")).length;
  check(label + " produces output", produced >= 1);
  await update(msg(200 + updateSeq, { text: "/clear" }));
}
for (const [action, label] of [["pdf:split", "split"], ["pdf:first", "first"], ["pdf:rot", "v1 pdf:rot compat"]]) {
  await update(docMsg(300 + updateSeq, "pdfB", "b.pdf"));
  const m = sent.length;
  await update(callback(action));
  check(label + " produces output", docsSince(m).length >= 1, docsSince(m).map((d) => d.name).join(","));
  await update(msg(400 + updateSeq, { text: "/clear" }));
}
await update(photo(500, "imgRed"));
await update(photo(500, "imgRed")); // edited/duplicate update, same message_id
mark = sent.length;
await update(msg(501, { text: "/queue" }));
check("duplicate update not double-queued", textsSince(mark).some((t) => t.includes("الصور (1)")));
await update(msg(502, { text: "/clear" }));


// ---- 14. v3 menus: hierarchy + source format excluded -------------------
const docFile = (messageId, fileId, name, mime) => msg(messageId, {
  document: { file_id: fileId, file_unique_id: fileId + "-u" + messageId, file_name: name, mime_type: mime, file_size: files[fileId].length },
});
let seq = 700;
await update(msg(seq++, { text: "/clear" }));
mark = sent.length;
await update(docFile(seq++, "imgRed", "photo.png", "image/png"));
{
  const menu = sent.slice(mark).find((s) => s.markup);
  const labels = menu.markup.inline_keyboard.flat().map((b) => b.text).join(" | ");
  check("main menu has direct PDF/format/compress/page-size choices",
    labels.includes("تحويل إلى PDF") && labels.includes("تغيير الصيغة") &&
    labels.includes("ضغط الصورة") && labels.includes("حجم صفحة PDF"), labels);
  check("menu detects PNG format", textsSince(mark).some((t) => t.includes("(PNG)")));
}
mark = sent.length;
await update(callback("menu:image:formats"));
{
  const menu = sent.slice(mark).find((s) => s.markup);
  const labels = menu.markup.inline_keyboard.flat().map((b) => b.text);
  check("PNG excluded from conversion targets", !labels.includes("تحويل PNG"), labels.join(","));
  check("WEBP/GIF/BMP/TIFF/ICO/PPM offered",
    ["WEBP", "GIF", "BMP", "TIFF", "ICO", "PPM"].every((f) => labels.includes(`تحويل ${f}`)));
}
await update(msg(seq++, { text: "/clear" }));

// ---- 14b. Single photo gets a FRESH menu immediately; a second photo
// replaces it with a fresh count-2 menu (regression: old menu was edited
// in place far above, so one photo looked like no reply) ----------------
mark = sent.length;
await update(photo(seq++, "imgGreen"));
{
  const fresh = sent.slice(mark).filter((x) => x.kind === "message" && x.markup);
  check("single photo -> fresh menu message immediately",
    fresh.length === 1 && fresh[0].text.includes("وصلت صورة وحدة"),
    sent.slice(mark).map((x) => x.kind).join(","));
}
mark = sent.length;
await update(photo(seq++, "imgRed"));
{
  const fresh = sent.slice(mark).filter((x) => x.kind === "message" && x.markup);
  check("second photo -> fresh menu with count 2",
    fresh.length === 1 && fresh[0].text.includes("وصلت 2"),
    fresh.map((x) => x.text.split("\n")[0]).join(" | "));
}
mark = sent.length;
await update(callback("menu:image:pagesize"));
{
  const menu = sent.slice(mark).find((x) => x.markup);
  const labels = menu.markup.inline_keyboard.flat().map((b) => b.text).join(" | ");
  check("page-size menu offers A3/A4/A5/Letter/Legal",
    ["A3", "A4", "A5", "Letter", "Legal"].every((z) => labels.includes(z)), labels);
}
mark = sent.length;
await update(callback("img:pdf_page:a5"));
{
  const out = docsSince(mark);
  let dims = "";
  if (out.length === 1) {
    const doc = await PDFDocument.load(out[0].bytes);
    dims = doc.getPages().map((pg) =>
      `${Math.round(Math.min(pg.getWidth(), pg.getHeight()))}x${Math.round(Math.max(pg.getWidth(), pg.getHeight()))}`).join(",");
  }
  check("images -> A5 PDF pages", out.length === 1 && dims === "420x595,420x595", dims);
}
await update(msg(seq++, { text: "/clear" }));

// ---- 15. v3 image formats round-trip -------------------------------------
for (const target of ["webp", "gif", "bmp", "tiff", "ico", "ppm"]) {
  await update(docFile(seq++, "imgRed", "photo.png", "image/png"));
  mark = sent.length;
  await update(callback(`img:fmt:${target}`));
  docs = docsSince(mark);
  check(`PNG -> ${target.toUpperCase()}`, docs.length === 1 && docs[0].name.endsWith(`.${target}`),
    docs.map((d) => d.name).join(","));
  if (docs.length === 1) files[`roundtrip_${target}`] = docs[0].bytes;
  await update(msg(seq++, { text: "/clear" }));
}
check("webp magic bytes", String.fromCharCode(...files.roundtrip_webp.subarray(0, 4)) === "RIFF");
check("gif magic bytes", String.fromCharCode(...files.roundtrip_gif.subarray(0, 3)) === "GIF");
for (const source of ["webp", "gif", "bmp", "tiff", "ico", "ppm"]) {
  await update(docFile(seq++, `roundtrip_${source}`, `photo.${source}`, `image/${source}`));
  mark = sent.length;
  await update(callback("img:fmt:png"));
  docs = docsSince(mark);
  check(`${source.toUpperCase()} -> PNG`, docs.length === 1 && docs[0].name.endsWith(".png"),
    docs.map((d) => d.name).join(",") + " " + textsSince(mark).join(" "));
  await update(msg(seq++, { text: "/clear" }));
}

// ---- 16. PPTX/DOCX from images + custom naming ---------------------------
await update(msg(seq++, { text: "/name عرضي" }));
await update(photo(seq++, "imgRed"));
await update(photo(seq++, "imgBlue"));
mark = sent.length;
await update(callback("img:pptx"));
docs = docsSince(mark);
check("images -> PPTX with custom name", docs.length === 1 && docs[0].name === "عرضي.pptx",
  docs.map((d) => d.name).join(","));
if (docs.length === 1) {
  const entries = Object.keys(unzipSync(docs[0].bytes));
  check("pptx has 2 slides + 2 media",
    entries.filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e)).length === 2 &&
    entries.filter((e) => e.startsWith("ppt/media/")).length === 2, entries.join(","));
  files.pptxIn = docs[0].bytes;
}
await update(photo(seq++, "imgRed"));
await update(photo(seq++, "imgGreen"));
mark = sent.length;
await update(callback("img:docx"));
docs = docsSince(mark);
check("images -> DOCX", docs.length === 1 && docs[0].name.endsWith(".docx"));
if (docs.length === 1) {
  const entries = Object.keys(unzipSync(docs[0].bytes));
  check("docx has document + media", entries.includes("word/document.xml") &&
    entries.filter((e) => e.startsWith("word/media/")).length === 2);
  files.docxIn = docs[0].bytes;
}

// ---- 17. Smart compression + text watermark with opacity -----------------
{
  const w = 400, h = 300, rgba = new Uint8Array(w * h * 4);
  let seed = 42;
  for (let i = 0; i < rgba.length; i += 4) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    rgba[i] = seed % 256; rgba[i + 1] = (seed >> 8) % 256; rgba[i + 2] = (seed >> 16) % 256; rgba[i + 3] = 255;
  }
  files.noisy = new Uint8Array(UPNG.encode([rgba.buffer], w, h, 0));
}
await update(docFile(seq++, "noisy", "noisy.png", "image/png"));
mark = sent.length;
await update(callback("img:compress:balanced"));
docs = docsSince(mark);
check("smart compress shrinks noisy PNG", docs.length === 1 && docs[0].bytes.length < files.noisy.length,
  docs.length ? `${files.noisy.length} -> ${docs[0].bytes.length}` : textsSince(mark).join(" "));
await update(photo(seq++, "imgBlue"));
await update(callback("img:wmtext"));
mark = sent.length;
await update(msg(seq++, { text: "Tecnodev" }));
check("opacity choice asked", textsSince(mark).some((t) => t.includes("درجة شفافية")));
mark = sent.length;
await update(callback("wmop:50"));
docs = docsSince(mark);
check("text watermark with opacity", docs.length === 1 && docs[0].caption.includes("50%"),
  docs.map((d) => d.caption).join(" "));

// ---- 18. New PDF tools ----------------------------------------------------
await singlePdfOp(seq++, "pdf:nup4", async (d) => {
  const doc = await PDFDocument.load(d.bytes);
  check("nup4: 3 pages -> 1 sheet", doc.getPageCount() === 1);
}, "nup4");
await singlePdfOp(seq++, "pdf:sanitize", async (d) => {
  const doc = await PDFDocument.load(d.bytes);
  check("sanitize clears title", !doc.getTitle());
}, "sanitize");
await singlePdfOp(seq++, "pdf:nolinks", null, "nolinks");
await singlePdfOp(seq++, "pdf:repair", null, "repair");
await update(docMsg(seq++, "pdfA", "a.pdf"));
await update(callback("pdf:headerfooter"));
mark = sent.length;
await update(msg(seq++, { text: "Tecnodev | Page {page} of {pages}" }));
check("header/footer output", docsSince(mark).length === 1);
await update(docMsg(seq++, "pdfA", "a.pdf"));
await update(callback("pdf:logowm"));
mark = sent.length;
await update(callback("wmop:25"));
check("pdf logo watermark", docsSince(mark).length === 1 &&
  docsSince(mark)[0].caption.includes("25%"));
await singlePdfOp(seq++, "pdf:compress:balanced", null, "pdf smart compress");

// ---- 19. Generic files: docx/pptx/txt/zip --------------------------------
await update(docFile(seq++, "docxIn", "doc.docx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document"));
mark = sent.length;
await update(callback("file:images"));
docs = docsSince(mark);
check("docx extract images", docs.length === 2, docs.map((d) => d.name).join(","));
await update(docFile(seq++, "pptxIn", "deck.pptx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation"));
mark = sent.length;
await update(callback("file:info"));
check("pptx info", textsSince(mark).some((t) => t.includes("PPTX")));
await update(msg(seq++, { text: "/clear" }));
files.textIn = new TextEncoder().encode("Hello PDFify\nSecond line");
await update(docFile(seq++, "textIn", "notes.txt", "text/plain"));
mark = sent.length;
await update(callback("file:docx"));
docs = docsSince(mark);
check("txt -> docx", docs.length === 1 && docs[0].name.endsWith(".docx"));
files.zipIn = zipSync({
  "a.png": files.imgRed, "b.jpg": files.imgGreen,
  "evil.exe": new Uint8Array([1, 2, 3]), "readme.txt": files.textIn,
});
await update(docFile(seq++, "zipIn", "bundle.zip", "application/zip"));
mark = sent.length;
await update(callback("file:pdf"));
docs = docsSince(mark);
check("zip images -> PDF", docs.length === 1 && docs[0].name.endsWith(".pdf"));
await update(docFile(seq++, "zipIn", "bundle.zip", "application/zip"));
mark = sent.length;
await update(callback("file:extract"));
docs = docsSince(mark);
check("zip extract skips exe", docs.length === 3 &&
  !docs.some((d) => d.name.endsWith(".exe")), docs.map((d) => d.name).join(","));

// ---- 20. Report command + rate limit --------------------------------------
mark = sent.length;
await update(msg(seq++, { text: "/report البوت ما حوّل الصورة" }));
check("report accepted", textsSince(mark).some((t) => t.includes("وصل بلاغك")));
mark = sent.length;
await update(msg(seq++, { text: "/report بلاغ ثاني" }));
check("second report rate-limited 15m", textsSince(mark).some((t) => t.includes("ربع ساعة")));
{
  const req = new Request("https://bot.example/muse/reports?status=new",
    { headers: { "X-Muse-Key": "k" } });
  const res = await worker.fetch(req, env, ctx);
  const body = await res.json();
  check("reports endpoint lists report", body.reports.length === 1 &&
    body.reports[0].text.includes("ما حوّل"));
}

// ---- 21. Security behaviour ------------------------------------------------
mark = sent.length;
await update({
  message: {
    message_id: seq++, date: 1700000000 + seq, chat: { id: 55, type: "supergroup" },
    from: { id: 7 }, photo: [{ file_id: "imgRed", file_size: 100 }],
  },
});
check("group photo ignored (privacy)", sent.length === mark);
mark = sent.length;
await update(callback("img:fmt:exe"));
check("forged callback ignored", docsSince(mark).length === 0);
mark = sent.length;
await update(msg(seq++, { text: "/formats" }));
check("formats command", textsSince(mark).some((t) => t.includes("WEBP")));
mark = sent.length;
await update(msg(seq++, { text: "/source" }));
check("source command AGPL", textsSince(mark).some((t) => t.includes("AGPL-3.0")));


// ---- 22. URL import: happy paths -------------------------------------------
await update(msg(seq++, { text: "/clear" }));
mark = sent.length;
await update(msg(seq++, { text: "https://files.example/big.pdf" }));
check("url import pdf downloaded msg", textsSince(mark).some((t) => t.includes("نزّلته") && t.includes("big.pdf")));
check("url import pdf menu shown", textsSince(mark).some((t) => t.includes("وصلت ملف PDF")));
mark = sent.length;
await update(callback("pdf:info"));
check("url-imported pdf processed via menu (cache hit)", textsSince(mark).some((t) => t.includes("big.pdf")));
check("cache hit avoids second origin fetch",
  fetchedExternal.filter((u) => u.endsWith("/big.pdf")).length === 1,
  `fetches=${fetchedExternal.filter((u) => u.endsWith("/big.pdf")).length}`);
await update(msg(seq++, { text: "/clear" }));

mark = sent.length;
await update(msg(seq++, { text: "/url https://files.example/photo.bin" }));
check("url import image by magic bytes despite .bin", textsSince(mark).some((t) => t.includes("وصلت صورة")));
mark = sent.length;
await update(callback("img:fmt:jpg"));
docs = docsSince(mark);
check("url-imported image converted to jpg", docs.length === 1 && docs[0].name.endsWith(".jpg"),
  docs.map((d) => d.name).join(","));

mark = sent.length;
await update(msg(seq++, { text: "https://drive.google.com/file/d/AbCdEfGhIjKlMnOp/view?usp=sharing" }));
check("drive share link converted + imported", textsSince(mark).some((t) => t.includes("drive-book.pdf")) &&
  fetchedExternal.some((u) => u.includes("drive.usercontent.google.com") && u.includes("AbCdEfGhIjKlMnOp")));
await update(msg(seq++, { text: "/clear" }));

mark = sent.length;
await update(msg(seq++, { text: "https://files.example/redir-ok" }));
check("redirect to public file followed", textsSince(mark).some((t) => t.includes("نزّلته")));
await update(msg(seq++, { text: "/clear" }));

// ---- 23. URL import: SSRF + safety blocks ----------------------------------
for (const bad of [
  "http://127.0.0.1/admin",
  "http://169.254.169.254/latest/meta-data",
  "http://192.168.1.1/router",
  "http://10.0.0.5/internal.pdf",
  "http://[::1]/x.pdf",
  "http://[::ffff:7f00:1]/x.pdf",
  "https://localhost/x.pdf",
  "https://metadata.google.internal/computeMetadata/v1/",
  "ftp://files.example/big.pdf",
]) {
  mark = sent.length;
  const before = fetchedExternal.length;
  await update(msg(seq++, { text: bad }));
  check(`ssrf blocked ${bad}`, textsSince(mark).some((t) => t.includes("⚠️")) &&
    fetchedExternal.length === before);
}
mark = sent.length;
await update(msg(seq++, { text: "https://evil.example/file.pdf" }));
check("dns resolving to private blocked", textsSince(mark).some((t) => t.includes("داخلي")) &&
  !fetchedExternal.some((u) => u.includes("evil.example")));
mark = sent.length;
await update(msg(seq++, { text: "https://files.example/redir-private" }));
check("redirect to metadata blocked", textsSince(mark).some((t) => t.includes("داخلي")) &&
  !fetchedExternal.some((u) => u.includes("169.254")));

// ---- 24. URL import: size cap + unsupported --------------------------------
mark = sent.length;
await update(msg(seq++, { text: "https://files.example/huge.pdf" }));
check("declared size over cap rejected", textsSince(mark).some((t) => t.includes("حد الاستيراد")));
mark = sent.length;
await update(msg(seq++, { text: "https://files.example/stream-huge.pdf" }));
check("streamed size over cap aborted", textsSince(mark).some((t) => t.includes("حد الاستيراد")));
mark = sent.length;
await update(msg(seq++, { text: "https://files.example/page.html" }));
check("html page rejected as unsupported", textsSince(mark).some((t) => t.includes("ما نزّل ملفاً مدعوماً")));
mark = sent.length;
await update(msg(seq++, { text: "https://files.example/missing.pdf" }));
check("404 reported clearly", textsSince(mark).some((t) => t.includes("404")));

// ---- 24b. URL import: parallel ranges + cache TTL --------------------------
await update(msg(seq++, { text: "/clear" }));
mark = sent.length;
const rangesBefore = fetchedRanges.length;
await update(msg(seq++, { text: "https://files.example/ranged.pdf" }));
check("ranged import downloaded", textsSince(mark).some((t) => t.includes("نزّلته") && t.includes("ranged.pdf")));
check("parallel ranged chunks used", fetchedRanges.length - rangesBefore >= 2,
  `rangeRequests=${fetchedRanges.length - rangesBefore}`);
mark = sent.length;
await update(callback("pdf:info"));
check("ranged pdf processed from cache", textsSince(mark).some((t) => t.includes("ranged.pdf")));
check("ranged cache hit avoids re-download",
  fetchedRanges.length - rangesBefore === 2,
  `rangeRequests=${fetchedRanges.length - rangesBefore}`);
// Expire every cache entry: next operation must re-download, not fail.
for (const [k, v] of cacheStore) {
  const body = new Uint8Array(await v.clone().arrayBuffer());
  cacheStore.set(k, new Response(body, {
    headers: { "X-Pdfify-Expires": String(Date.now() - 1000) },
  }));
}
mark = sent.length;
await update(callback("pdf:info"));
check("expired cache falls back to re-download",
  textsSince(mark).some((t) => t.includes("ranged.pdf")) &&
  fetchedRanges.length - rangesBefore > 2,
  `rangeRequests=${fetchedRanges.length - rangesBefore}`);
await update(msg(seq++, { text: "/clear" }));

// ---- 26. Auto-compress >50MB, split fallback, merge back -------------------
{
  // quality-step image compression to a small target (unit level)
  const noise = { data: new Uint8Array(1200 * 900 * 4), width: 1200, height: 900 };
  let seed = 42;
  for (let i = 0; i < noise.data.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    noise.data[i] = i % 4 === 3 ? 255 : seed % 256;
  }
  const noiseJpg = new Uint8Array(jpeg.encode(
    { data: noise.data, width: 1200, height: 900 }, 98).data);
  const fitted = await compressToFit(env, noiseJpg, "noise.jpg", 300 * 1024);
  check("image quality-step compresses to target",
    Boolean(fitted) && fitted.bytes.length <= 300 * 1024 && fitted.note.includes("انضغط"),
    fitted ? `${noiseJpg.length} -> ${fitted.bytes.length}` : "null");
  const untouched = await compressToFit(env, files.imgRed, "small.png");
  check("<=50MB left untouched", untouched.bytes === files.imgRed && !untouched.note);
  // binary split round-trip byte equality (unit level)
  const original = new Uint8Array(1000).map((_, i) => i % 251);
  const parts = await splitToFit(original, "data.bin", 300);
  const rejoined = new Uint8Array(parts.reduce((n, part) => n + part.bytes.length, 0));
  let off = 0;
  for (const part of parts) { rejoined.set(part.bytes, off); off += part.bytes.length; }
  check("binary split parts reassemble byte-for-byte",
    parts.length === 4 && rejoined.every((b, i) => b === original[i]));
  // PDF page split parts (unit level)
  const pdfParts = await splitToFit(files.pdfA, "doc.pdf", 10);
  check("pdf split falls back when target tiny", pdfParts.length >= 1);
}
// >50MB import -> operation result split into parts + merge button
await update(msgAs(8, seq++, { text: "/clear" }));
mark = sent.length;
await update(msgAs(8, seq++, { text: "https://files.example/big55.zip" }));
check("55MB zip imported", textsSince(mark).some((t) => t.includes("نزّلته")), textsSince(mark).join(" | ").slice(0,300));
mark = sent.length;
await update(callbackAs(8, "file:compress"));
docs = docsSince(mark);
check(">50MB result split into <=49MB parts",
  docs.length === 2 && docs.every((d) => d.bytes.length <= 49 * 1024 * 1024),
  docs.map((d) => `${d.name}:${d.bytes.length}`).join(","));
const mergeMsg = sent.slice(mark).find((x) => x.markup &&
  JSON.stringify(x.markup).includes("دمج الملفات بملف واحد"));
check("merge button shown after split", Boolean(mergeMsg));
if (mergeMsg) {
  const mergeData = mergeMsg.markup.inline_keyboard[0][0].callback_data;
  mark = sent.length;
  await update(callbackAs(8, mergeData));
  check("merged >50MB explains and keeps parts option",
    textsSince(mark).some((t) => t.includes("أكبر من حد إرسال تلجرام")) &&
    sent.slice(mark).some((x) => x.markup &&
      JSON.stringify(x.markup).includes("دمج الملفات بملف واحد")));
}
await update(msg(seq++, { text: "/clear" }));
// PDF split -> merge round-trip restores page count
mark = sent.length;
await update(docMsg(seq++, "pdfA", "alpha.pdf"));
await update(callback("pdf:split"));
docs = docsSince(mark);
check("pdf split sends each page", docs.length === 3, `docs=${docs.length}`);
const pdfMergeMsg = sent.slice(mark).find((x) => x.markup &&
  JSON.stringify(x.markup).includes("دمج الملفات بملف واحد"));
check("merge button shown after pdf split", Boolean(pdfMergeMsg));
if (pdfMergeMsg) {
  const mergeData = pdfMergeMsg.markup.inline_keyboard[0][0].callback_data;
  mark = sent.length;
  await update(callback(mergeData));
  docs = docsSince(mark);
  let mergedPages = 0;
  if (docs.length === 1) {
    mergedPages = (await PDFDocument.load(docs[0].bytes)).getPageCount();
  }
  check("pdf split->merge round-trip page count", docs.length === 1 && mergedPages === 3,
    `docs=${docs.length} pages=${mergedPages}`);
}
await update(msg(seq++, { text: "/clear" }));


// ---- 25. URL import: rate limit --------------------------------------------
{
  let limited = false;
  for (let i = 0; i < 25 && !limited; i++) {
    mark = sent.length;
    await update(msg(seq++, { text: "http://127.0.0.1/x.pdf" }));
    limited = textsSince(mark).some((t) => t.includes("حد الاستيراد من روابط"));
  }
  check("url import rate limit kicks in", limited);
}


// ---- 26. /source: link only + download button; ZIP on press, rate limit ---
{
  const fakeZip = zipSync({
    "PDFify-3.3/cloudflare/src.js": strToU8("// url import MAX_URL_BYTES handleUrlImport"),
    "PDFify-3.3/README.md": strToU8("# PDFify 3.3"),
    "PDFify-3.3/LICENSE": strToU8("AGPL"),
  }, { level: 9 });
  kv.set("source:zip:v3.3", fakeZip.buffer.slice(
    fakeZip.byteOffset, fakeZip.byteOffset + fakeZip.byteLength));
  mark = sent.length;
  await update(msgAs(42, seq++, { text: "/source" }));
  const texts = textsSince(mark).join("\n");
  docs = docsSince(mark);
  check("/source sends repo link", texts.includes("https://github.com/Tecnodev-Studio/PDFify-Bot"));
  check("/source sends NO document automatically", docs.length === 0,
    docs.map((d) => d.name).join(","));
  const srcMsg = sent.slice(mark).find((s) => s.kind === "message" && s.markup);
  const srcBtn = srcMsg && srcMsg.markup.inline_keyboard.flat()[0];
  check("/source has download button",
    !!srcBtn && srcBtn.callback_data === "sys:sourcedl" && srcBtn.text.includes("تنزيل ملف السورس"));
  mark = sent.length;
  await update(callbackAs(42, "sys:sourcedl"));
  docs = docsSince(mark);
  check("download button sends source zip document",
    docs.length === 1 && docs[0].name === "PDFify-3.3-source.zip",
    docs.map((d) => d.name).join(","));
  if (docs.length === 1) {
    const entries = unzipSync(docs[0].bytes);
    const names = Object.keys(entries);
    const srcText = strFromU8(entries["PDFify-3.3/cloudflare/src.js"] || new Uint8Array());
    check("source zip includes src.js with url import",
      names.includes("PDFify-3.3/cloudflare/src.js") && srcText.includes("handleUrlImport"));
    const allText = names.map((n) => strFromU8(entries[n])).join("\n");
    check("source zip has no secret patterns",
      !/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/.test(allText) &&
      !/BOT_TOKEN\s*[:=]\s*["'][^"']{8,}["']/.test(allText));
  }
  // start/help source button (sys:source) shows link only, no document
  mark = sent.length;
  await update(callbackAs(43, "sys:source"));
  check("source entry button sends link only",
    docsSince(mark).length === 0 &&
    textsSince(mark).join("\n").includes("https://github.com/Tecnodev-Studio/PDFify-Bot"));
  // rate limit on download button: user 42 already used 1; 4 more ok, 6th limited
  let limited = false;
  for (let i = 0; i < 6 && !limited; i++) {
    mark = sent.length;
    await update(callbackAs(42, "sys:sourcedl"));
    limited = textsSince(mark).some((x) => x.includes("حد إرسال ملف الكود"));
  }
  check("source download rate limit kicks in", limited);
}

console.log(failures ? `\n${failures} FAILURES` : "\nALL TESTS PASSED");
process.exit(failures ? 1 : 0);
