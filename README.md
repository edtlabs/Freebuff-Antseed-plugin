# Freebuff-Antseed-plugin

Packages a Freebuff Desktop setup that adds the **genuinely free Antseed
models as BYOK connections**, so you can switch between them right in
Freebuff's model picker.

## Free is decided by probing, not by the price list

The peer pricing in `/v1/models` is wrong in **both** directions, so this
plugin ignores it and sends a real probe request to every candidate instead.
The only trustworthy signal is `usage.estimated_cost` on an actual
completion.

Measured against a live proxy (3 trials each):

| Model | `/v1/models` says | Actually costs |
|-------|-------------------|----------------|
| `gemma-4-e4b` | all peers $0 | **billed** ~$0.0000020/call |
| `llama-3.1-8b` | all peers $0 | **billed** ~$0.0000003/call |
| `mistral-nemo` | all peers $0 | **billed** ~$0.0000002/call |
| `qwen3-235b-instruct` | all peers $0 | **billed** ~$0.0000020/call |
| `glm-4.7-flash` | partially free | free, but the peer is hard rate-limited (429) |
| `mimo-v2.6-flash` | partially free | free, but always 429 |
| `glm-5.3-flash` | partially free | **billed** ~$0.0000023/call |
| `deepseek-v4-flash` | partially free | **billed** ~$0.0000007/call |
| `gpt-oss-120b` | partially free | **billed** ~$0.0000034/call |
| `glm-4.5-flash` | all peers $0 | **free** (stable) |
| `nemotron-120b-free` | all peers $0 | **free** (stable) |
| `nemotron-3-ultra-free` | all peers $0 | **free** (stable) |

A model is kept only if it returns **HTTP 200 with zero cost on every
trial**. Anything billed, rate-limited, or erroring is dropped along with
its stored secret.

**Image-generation models are never added** — the Antseed proxy cannot serve
them through Freebuff's BYOK chat-completions path (HTTP 502).

## Images cannot work through BYOK — at all

Every one of the proxy's 42 image models declares `supported_protocols:
["openai-images"]`. **None** of them declare `openai-chat-completions`, which
is the only protocol Freebuff's BYOK layer speaks. Adding one therefore always
produces HTTP 502, regardless of price or availability.

The sync only ever adds an image model if it declares chat-completions
support, so this is future-proof: if the proxy ever ships a chat-capable image
model, it will appear on its own with no code change. Until then the image
half of the lineup is always empty.

## Lineup policy

The picker is shaped to a target of **2 text + 2 image**. When the requested
images are not available, the shortfall is added back to text, so you get a
full set either way:

| Situation | Result |
|-----------|--------|
| 2+ chat-capable image models | 2 text + 2 image = **4** |
| 0 chat-capable image models | 3 text = **3** |

Only the top-N slots get probed, so the sync stays cheap. The ranking is the
curated `PREFERRED_TEXT` list at the top of `sync.js` — the proxy exposes no
quality signal (`capability_coverage` is all zeros), so edit that list to
change which models you prefer. Text models are listed first and images last,
which is the order they appear in the picker.

## Peer routing is not deterministic

The proxy shifts a request between peers, so a model with one free peer can
be **billed on one call and free on the next**. `deepseek-v4-flash` was
billed on four separate runs and free on a fifth. `glm-4.7-flash` is free
when its peer has quota and 429s or times out when it does not.

That makes "probe once and trust it" unreliable, so this plugin ships with a
pinned allowlist of the three models that measured free on **every**
observation:

```powershell
--only "glm-4.5-flash,nemotron-120b-free,nemotron-3-ultra-free"
```

Models outside the allowlist are dropped even if they probe free, which keeps
the picker stable instead of flip-flopping. Drop `--only` if you want the
full measured set, but expect paid models to slip in as routing shifts.

## Probing costs you quota

The free peers are hard rate-limited — a handful of requests per minute. A
burst of probes will start returning 429 and can knock a working model over
for a minute or two. So by default the sync **trusts models that are already
connected** and only probes new candidates. Pass `--verify` to re-check
everything, but expect a cooldown afterwards.

Install this on any other Freebuff Desktop.

## What's in here

| File | Purpose |
|------|---------|
| `sync.js` | Syncs `~/.config/freebuff/byok/connections.json` with the free models offered by the local Antseed proxy |
| `check_model.py` | Measures what a model actually costs, so you can verify the app's "free" label |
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

- Fetches `/v1/models` and takes the text models that advertise at least one
  $0 peer — a cheap pre-filter only, not the final decision.
- **Trusts already-connected models and does not re-probe them** (they were
  verified when added). Only new candidates are probed, which protects the
  free peers' rate limit.
- Sends a real `max_tokens: 8` completion to each new candidate, `--trials`
  times (default 2), spaced 2.5s apart, and reads `usage.estimated_cost`.
- Keeps a model only if **every** trial is HTTP 200 **and** cost is 0.
- With `--only a,b,c`, the final set is pinned to that allowlist; anything
  else is removed even if it probes free.
- Models are added sorted, named `Antseed · <model>`.
- Only `type: "text"` models are synced — image models are skipped.
- Connections the proxy does not actually serve for free are removed,
  including their stored secret, so upgrading is self-cleaning.
- If **no** model probes as free, the script refuses to touch
  `connections.json` rather than emptying your picker.
- **Non-Antseed connections are never touched.** Anything not pointing at
  `127.0.0.1:8377` is left as-is.
- Secrets: stored under service `com.freebuff.byok.v1` in Windows Credential
  Manager via `Bun.secrets`; the proxy ignores the API key, so the seed
  secret is cloned from an existing Antseed connection (fallback
  `sk-freebuff-local`).

## Flags

```
--top-text <n>        text models to show; image shortfall is added back (default 2)
--top-image <n>       image models to show (default 2)
--dry-run             show what would change without writing anything
--trials <n>          probes per model; must be free on ALL of them (default 2)
--verify              re-probe already-connected models too (spends quota)
--only <a,b,c>        pin the picker to an explicit allowlist, ignoring the policy
--base-url <url>      override the proxy base URL (default http://127.0.0.1:8377/v1)
```

There is no `--strict` flag: measured-actually-free is the only mode.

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
- **HTTP 429 on a model** — its free peer is exhausted. These recover on
  their own after roughly a minute; probing is what usually triggers it, so
  avoid `--verify` in a loop.
- **A model vanished from the picker** — it stopped probing as free. Run with
  `--dry-run --trials 5` to see the measured verdict for every candidate.
- **HTTP 502 on a model** — an image-generation model. None of them support
  chat completions, so this is expected; the sync never adds them.
- **A model I expected is missing** — it is not free. Run
  `python check_model.py <model>` to see its measured cost.
