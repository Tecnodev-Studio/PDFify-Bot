# Deployment

## Cloudflare (main bot)

Prerequisites: a Telegram bot token from @BotFather and a Cloudflare
account with Workers + KV + Durable Objects (free plan is enough).

1. `cd cloudflare && npm install && npm run build`
2. Upload `worker.js` as a Worker with bindings:
   - `QUEUE` — KV namespace
   - `BATCH` — Durable Object namespace, class `BatchQueue`
     (SQLite-backed, migration `new_sqlite_classes: ["BatchQueue"]`)
   - `SELF` — service binding to the same Worker
   - `WEBP_ENC_WASM` / `WEBP_DEC_WASM` — WASM modules
     `node_modules/@jsquash/webp/codec/enc/webp_enc_simd.wasm` and
     `.../dec/webp_dec.wasm`
   `wrangler.toml` in this folder shows the shape for Wrangler users.
3. Set Worker secrets (dashboard or `wrangler secret put`):
   `BOT_TOKEN`, `WEBHOOK_SECRET`, `INTERNAL_SECRET`, `MUSE_BRIDGE_KEY`.
   Never commit these.
4. Register webhook + command menu:
   `POST /muse/setup-webhook` and `POST /muse/setup-commands`
   with header `X-Muse-Key: <MUSE_BRIDGE_KEY>`.
5. Verify `GET /muse/health` (same header) reports version 3.0.

## Hugging Face helper (optional, heavy jobs)

Note: creating a new Docker/Gradio CPU Space currently requires a
Hugging Face PRO subscription; free accounts may use an older Space or
ZeroGPU Gradio within its quotas. The bot works without the helper.

1. Create a Space from `huggingface/` (Gradio SDK, or Docker with the
   included `Dockerfile` on PRO).
2. Set the Space secret `PDFIFY_SHARED_SECRET` to a long random value.
3. On the Cloudflare Worker set secrets `HF_SPACE_URL`
   (e.g. `https://your-space.hf.space`) and `HF_SHARED_SECRET`
   (same value).
4. `GET /muse/health` should then report `"hf_helper": true`.

## Updating

Rebuild and re-upload the Worker preserving secrets
(`keep_bindings: ["secret_text"]` in the upload metadata) so the
Telegram webhook stays valid.
