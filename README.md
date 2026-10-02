# Freebuff-Antseed-plugin

Packages a Freebuff Desktop setup that adds the **100% free Antseed models as
BYOK connections** — currently 7 strictly-free text models (GLM 4.5 Flash,
Qwen3 235B Instruct, Mistral Nemo, Llama 3.1 8B, Nemotron 120B, Nemotron 3
Ultra, Gemma 4 E4B) — so you can switch between them right in Freebuff's model
picker.

**Strictly free means every peer offer charges $0/Mtok in and out.** Models
where only *some* peers are free (e.g. `mimo-v2.6-flash`) are deliberately
excluded: Freebuff can be routed to a paid or throttled peer, which surfaces as
HTTP 429 rate-limit errors. Image-generation models are excluded too — the
Antseed proxy cannot serve them through Freebuff's BYOK chat-completions path
(HTTP 502).

Install this on any other Freebuff Desktop.

## What's in here

| File | Purpose |
|------|---------|
| `sync.js` | Syncs `~/.config/freebuff/byok/connections.json` with the free models offered by the local Antseed proxy |
| `install.ps1` | One-shot installer: copies `sync.js`, runs the first sync, prints a summary |
| `README.md` | This file |

## Prerequisites

1. **Freebuff Desktop** installed (the bundled Bun runtime is used to run the
   sync script — it provides `Bun.secrets` for Windows Credential Manager).
2. **Antseed proxy** running locally at `http://127.0.0.1:8377/v1`
   (OpenAI-compatible). Check with:

   ```powershell
   curl http://127.0.0.1:8377/v1/models
   ```

## Install (on any Freebuff desktop)

```powershell
cd Freebuff-Antseed-plugin
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Or run the sync manually:

```powershell
& "$env:LOCALAPPDATA\Programs\@codebufffreebuff-desktop\resources\bun\bun.exe" `
  .\sync.js
```

Then **reopen the model picker** in Freebuff — no restart needed. All
connections appear under **"Your providers"**.

## How the sync works

- Fetches `/v1/models` from the proxy and keeps only **strictly free** text
  models: **every** peer offer must charge $0/Mtok in **and** out.
- Models are added sorted, named `Antseed · <model>`.
- Only `type: "text"` models are synced — image models are skipped.
- Connections whose model is not strictly free are removed, including their
  stored secret. This also prunes any previously-added partial-free or
  `(image)` connections, so upgrading is self-cleaning.
- **Non-Antseed connections are never touched.** Anything not pointing at
  `127.0.0.1:8377` is left as-is.
- Secrets: stored under service `com.freebuff.byok.v1` in Windows Credential
  Manager via `Bun.secrets`; the proxy ignores the API key, so the seed
  secret is cloned from an existing Antseed connection (fallback
  `sk-freebuff-local`).

## Flags

```
--dry-run             show what would change without writing anything
--base-url <url>      override the proxy base URL (default http://127.0.0.1:8377/v1)
```

There is no longer a `--strict` flag: strict 100%-free is the only mode.

## Files touched

- `C:\Users\<you>\.config\freebuff\byok\connections.json` — connection list
  (rewritten atomically via temp file + rename)
- Windows Credential Manager (service `com.freebuff.byok.v1`) — one secret
  per connection

## Troubleshooting

- **Connections don't show up** — make sure the Antseed proxy is running and
  that you're inside a `codebuff` harness session; the "Your providers"
  group only renders there. Check
  `%APPDATA%\Freebuff\logs\orchestrator-stderr.log` for BYOK errors.
- **Silent 500 on save** — timestamps must end with `Z`; the sync script
  handles this, but don't hand-edit `connections.json` without it.
- **HTTP 429 on a model** — that model wasn't strictly free. Re-run the sync;
  it prunes anything not strictly free.
- **HTTP 502 on a model** — usually a non-chat model (image generation)
  routed through BYOK chat completions. The sync no longer adds those.
