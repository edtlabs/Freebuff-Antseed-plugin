# Freebuff-Antseed-plugin

Packages a Freebuff Desktop setup that adds **all free Antseed models as BYOK
connections** — currently 12 free text models plus 2 top image models
(`nano-banana-pro`, `seedream-v5-pro`, shown with an "(image)" suffix and
always pinned at the **bottom** of the model picker) — so you can switch
between them right in Freebuff's model picker.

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

- Fetches `/v1/models` from the proxy and keeps every model whose peer
  pricing is free:
  - default mode: at least one peer charges $0/Mtok in **and** out
  - `--strict`: **every** peer must charge $0
- Text models are added sorted, named `Antseed · <model>`.
- The top image models (`TOP_IMAGE_MODELS` in `sync.js`) are added named
  `Antseed · <model> (image)` and **appended last** in `connections.json`,
  which pins them at the bottom of the picker (picker order = array order).
- Connections whose model is no longer free are removed (including their
  stored secret).
- **Non-Antseed connections are never touched.** Anything not pointing at
  `127.0.0.1:8377` is left as-is.
- Secrets: stored under service `com.freebuff.byok.v1` in Windows Credential
  Manager via `Bun.secrets`; the proxy ignores the API key, so the seed
  secret is cloned from an existing Antseed connection (fallback
  `sk-freebuff-local`).

## Flags

```
--strict              require ALL peer offers to be $0 (default: any peer free)
--dry-run             show what would change without writing anything
--base-url <url>      override the proxy base URL (default http://127.0.0.1:8377/v1)
```

## Changing the image picks

Edit `TOP_IMAGE_MODELS` near the top of `sync.js` and re-run the sync. Only
models that are actually free at the proxy get added, and they always end up
at the bottom of the picker list.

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
