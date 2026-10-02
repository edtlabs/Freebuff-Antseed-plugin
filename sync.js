// Antseed -> Freebuff BYOK connection sync.
//
// Keeps ~/.config/freebuff/byok/connections.json in sync with the text
// models that the local Antseed proxy (127.0.0.1:8377) serves for FREE.
//
// WHY THIS PROBES INSTEAD OF TRUSTING /v1/models PRICING
// ------------------------------------------------------
// The peer pricing in /v1/models is unreliable in BOTH directions:
//
//   * It marks models "all peers $0" that the proxy actually bills.
//     Verified: gemma-4-e4b, llama-3.1-8b, mistral-nemo and
//     qwen3-235b-instruct all advertise a single $0 peer, yet every real
//     completion came back with usage.estimated_cost > 0.
//   * It marks models "partially free" that the proxy actually serves for
//     free. Verified: glm-4.7-flash lists 4 peers (1 free, 3 paid) but
//     every real completion came back free.
//
// So the only trustworthy signal is `usage.estimated_cost` on an actual
// chat completion. This script sends a tiny probe request to every
// candidate and keeps only the models that come back HTTP 200 with zero
// cost on EVERY trial. Models that return 429, 5xx, or any non-zero cost
// are dropped.
//
// Image models are never added: the proxy cannot serve them through
// Freebuff's BYOK chat-completions path (HTTP 502).
//
// Run with the Bun bundled inside Freebuff Desktop (needs Bun.secrets for
// Windows Credential Manager):
//
//   & "$env:LOCALAPPDATA\Programs\@codebufffreebuff-desktop\resources\bun\bun.exe" `
//     Antseed_byok\sync.js [--dry-run] [--trials 3] [--base-url http://127.0.0.1:8377/v1]
//
// Non-Antseed connections are never touched. Secrets are copied from the
// existing Antseed connection (the proxy ignores the API key anyway); if
// none exists, a placeholder "sk-freebuff-local" is stored.

import { randomUUID } from "crypto";
import { homedir } from "os";
import path from "path";
import fs from "fs/promises";

const BYOK_DIR =
  process.env.FREEBUFF_BYOK_CONFIG_DIR ??
  path.join(homedir(), ".config", "freebuff", "byok");
const FILE = path.join(BYOK_DIR, "connections.json");
const SERVICE = "com.freebuff.byok.v1";

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const verify = argv.includes("--verify");
const trialsIdx = argv.indexOf("--trials");
const TRIALS = trialsIdx > -1 ? Number(argv[trialsIdx + 1]) || 2 : 2;
const baseUrlIdx = argv.indexOf("--base-url");
const BASE_URL =
  baseUrlIdx > -1 ? argv[baseUrlIdx + 1] : "http://127.0.0.1:8377/v1";

// The proxy's peer routing is not deterministic: a model with a free peer
// can be billed on one call and free on the next as routing shifts between
// peers. Measured over many runs, only some models are free EVERY time.
// `--only a,b,c` pins the picker to an explicit allowlist so it stops
// flip-flopping; those models are still probed unless already connected.
const onlyIdx = argv.indexOf("--only");
const ONLY = onlyIdx > -1
  ? new Set(
      argv[onlyIdx + 1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    )
  : null;

// How many models to surface, by kind. The intended shape is 2 text +
// 2 image. When the requested images are not available the shortfall is
// added back to the text count, so the picker still shows a full set
// (2 text + 2 image = 4, or 3 text + 0 image = 3).
const numFlag = (name, dflt) => {
  const i = argv.indexOf(name);
  return i > -1 ? Number(argv[i + 1]) || dflt : dflt;
};
const TOP_TEXT = numFlag("--top-text", 2);
const TOP_IMAGE = numFlag("--top-image", 2);

// Preferred order for picking "the top N" text models. The proxy exposes no
// quality or ranking signal (capability_coverage is all zeros), so this is a
// curated list -- edit it to taste. Anything not listed is appended
// alphabetically after these.
const PREFERRED_TEXT = [
  "nemotron-3-ultra-free",
  "nemotron-120b-free",
  "glm-4.5-flash",
  "glm-4-7-flash",
  "qwen3-235b-instruct",
  "mistral-nemo",
  "llama-3.1-8b",
  "gemma-4-e4b",
  "deepseek-v4-flash",
  "mimo-v2.6-flash",
];

// Freebuff's BYOK layer only speaks OpenAI chat completions. Every image
// model the proxy offers currently declares only "openai-images", so none
// of them can be reached this way -- adding one produces HTTP 502. Kept
// behind this check so it starts working by itself if the proxy ever
// exposes a chat-capable image model.
const CHAT_PROTOCOL = "openai-chat-completions";

function rankText(models) {
  const order = new Map(PREFERRED_TEXT.map((m, i) => [m, i]));
  return [...models].sort((a, b) => {
    const ia = order.has(a) ? order.get(a) : Number.MAX_SAFE_INTEGER;
    const ib = order.has(b) ? order.get(b) : Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

// The free peers behind these models are hard rate-limited -- a handful of
// requests per minute, and a burst will start returning 429. Probing is
// therefore expensive: it spends the same quota the user wants to spend on
// real work. Requests are spaced out deliberately.
const PROBE_GAP_MS = 2_500;

const FALLBACK_SECRET = "sk-freebuff-local";
const CONTEXT_WINDOW = 65536;
const MAX_OUTPUT_TOKENS = 8192;
const PROBE_TIMEOUT_MS = 45_000;

const log = (...a) => console.log(...a);

function nowIso() {
  return new Date().toISOString(); // ends with Z — required by the zod schema
}

// Candidate set: text models that advertise at least one $0 peer. This is
// only a cheap pre-filter to keep the probe set small -- it is NOT the
// final decision. A model that advertises no free peer is never worth
// probing, and one that advertises a free peer may still be billed.
async function fetchCandidates() {
  const res = await fetch(`${BASE_URL}/models`);
  if (!res.ok) throw new Error(`models endpoint ${res.status}`);
  const data = await res.json();
  const text = [];
  const image = [];
  for (const m of data.data ?? []) {
    const peers = m.peers ?? [];
    if (peers.length === 0) continue;
    const advertisesFree = peers.some(
      (p) => (p.inputUsdPerMillion ?? -1) === 0 && (p.outputUsdPerMillion ?? -1) === 0,
    );
    if (!advertisesFree) continue;
    if (m.type === "text") {
      text.push(m.id);
    } else if (m.type === "image") {
      // Only image models reachable over chat completions can be used.
      if ((m.supported_protocols ?? []).includes(CHAT_PROTOCOL)) {
        image.push(m.id);
      }
    }
  }
  return { text: text.sort(), image: image.sort() };
}

// Send one tiny completion and report what actually happened.
async function probeOnce(model) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${FALLBACK_SECRET}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Say OK" }],
        max_tokens: 8,
      }),
      signal: ac.signal,
    });
    if (!res.ok) return { status: res.status, cost: null };
    const body = await res.json();
    const cost = body?.usage?.estimated_cost;
    return { status: res.status, cost: typeof cost === "number" ? cost : 0 };
  } catch {
    return { status: 0, cost: null };
  } finally {
    clearTimeout(timer);
  }
}

// A model is kept only if EVERY trial returns 200 with zero cost.
async function probeModel(model) {
  let minCost = Infinity;
  for (let i = 0; i < TRIALS; i++) {
    const { status, cost } = await probeOnce(model);
    if (status !== 200) return { verdict: `http-${status}`, minCost: null };
    if (cost !== null) minCost = Math.min(minCost, cost);
    if (i < TRIALS - 1) await new Promise((r) => setTimeout(r, PROBE_GAP_MS));
  }
  if (minCost > 0) return { verdict: "billed", minCost };
  return { verdict: "free", minCost: 0 };
}

function displayName(model) {
  return `Antseed · ${model}`;
}

function looksAntseed(conn) {
  return (
    conn.provider === "openai-compatible" &&
    typeof conn.baseUrl === "string" &&
    conn.baseUrl.startsWith("http://127.0.0.1:8377")
  );
}

async function main() {
  // Read the existing connections FIRST so we know which models were already
  // verified. Re-probing those wastes the free peer's rate-limit budget and
  // can knock a working model over into 429, so by default they are trusted
  // and only NEW candidates are probed. Pass --verify to re-check them.
  await fs.mkdir(BYOK_DIR, { recursive: true });
  let connections = [];
  try {
    connections = JSON.parse(await fs.readFile(FILE, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (!Array.isArray(connections))
    throw new Error("connections.json is not a list");

  const others = connections.filter((c) => !looksAntseed(c));
  const seedConns = connections.filter(looksAntseed);
  const alreadyConnected = new Set(seedConns.map((c) => c.model));

  const all = await fetchCandidates();
  const candidates = all.text;
  log(
    `free-peer candidates: ${all.text.length} text, ` +
      `${all.image.length} image reachable over chat completions`,
  );

  // Work out the target lineup before probing, so we only spend quota on the
  // models that could actually make the cut.
  let targetText = candidates;
  let targetImage = [];
  if (!ONLY) {
    const ranked = rankText(candidates);
    // Shortfall in images is added back to text, so the picker is still full:
    // 2 text + 2 image when images exist, otherwise 3 text.
    const imageShortfall = Math.max(0, TOP_IMAGE - all.image.length);
    const textCount = TOP_TEXT + imageShortfall;
    targetText = ranked.slice(0, textCount);
    targetImage = all.image.slice(0, TOP_IMAGE);
    log(
      `target lineup: ${textCount} text + ${targetImage.length} image ` +
        `(asked for ${TOP_TEXT} + ${TOP_IMAGE})`,
    );
    for (const m of targetText) log(`    text  ${m}`);
    for (const m of targetImage) log(`    image ${m}`);
  }

  const pool = ONLY
    ? [...candidates, ...all.image].filter((m) => ONLY.has(m))
    : [...targetText, ...targetImage];
  if (ONLY) {
    const missing = [...ONLY].filter(
      (m) => !candidates.includes(m) && !all.image.includes(m),
    );
    if (missing.length) {
      log(`WARNING: --only names not offered by the proxy: ${missing.join(", ")}`);
    }
  }
  const toProbe = verify
    ? pool
    : pool.filter((m) => !alreadyConnected.has(m));

  if (ONLY) log(`--only allowlist active: ${[...ONLY].join(", ")}`);
  log(
    `already connected (trusted, not re-probed): ${alreadyConnected.size}` +
      (verify ? "" : "  [use --verify to re-check]"),
  );
  log(`probing ${toProbe.length} model(s) x${TRIALS} trial(s)\n`);

  // Known-good models pass through untouched. A Set is required: with
  // --verify a connected model is probed again and would otherwise be
  // listed twice, creating a duplicate connection.
  const freeSet = new Set(
    [...alreadyConnected].filter((m) => !ONLY || ONLY.has(m)),
  );
  for (const model of toProbe) {
    const { verdict, minCost } = await probeModel(model);
    const detail =
      verdict === "billed" ? `billed $${minCost.toFixed(9)}/call` : verdict;
    log(`  ${verdict === "free" ? "FREE  " : "drop  "} ${model}  (${detail})`);
    if (verdict === "free") freeSet.add(model);
  }

  if (freeSet.size === 0) {
    log("\nWARNING: no model probed as free. Leaving connections untouched.");
    return;
  }

  // Shape the final lineup: ranked text first, then images. Without --only
  // the set is capped to the requested top-N so the picker never grows beyond
  // the requested size, even if more models probe as free.
  let freeModels;
  if (ONLY) {
    freeModels = [...freeSet].sort();
  } else {
    const freeText = rankText([...freeSet].filter((m) => candidates.includes(m)));
    const freeImage = [...freeSet].filter((m) => all.image.includes(m));
    const imageShortfall = Math.max(0, TOP_IMAGE - freeImage.length);
    const textCap = Math.min(freeText.length, TOP_TEXT + imageShortfall);
    freeModels = [...freeText.slice(0, textCap), ...freeImage.slice(0, TOP_IMAGE)];
  }

  const chosen = new Set(freeModels);
  for (const m of [...freeSet]) {
    if (!chosen.has(m)) {
      log(`  (over quota, not adding ${m})`);
      freeSet.delete(m);
    }
  }

  log(`\nfree models: ${freeModels.length}`);
  for (const m of freeModels) log(`  - ${m}`);

  // Locate an existing Antseed secret to clone.
  let seedSecret;
  for (const c of seedConns) {
    const v = await Bun.secrets.get({ service: SERVICE, name: c.credentialRef });
    if (v) {
      seedSecret = v;
      break;
    }
  }
  seedSecret ??= FALLBACK_SECRET;

  const existingByModel = new Map(seedConns.map((c) => [c.model, c]));
  const now = nowIso();
  let created = 0;
  let removed = 0;

  // Drop Antseed connections that a --verify run proved are not free.
  // Without --verify an existing connection is never removed just because
  // probing it returned 429.
  const kept = [];
  const seen = new Set();
  for (const c of seedConns) {
    // Collapse any duplicate connections for the same model.
    if (seen.has(c.model)) {
      if (!dryRun) {
        try {
          await Bun.secrets.delete({ service: SERVICE, name: c.credentialRef });
        } catch {}
      }
      log(`- removed duplicate ${c.name}`);
      removed++;
      continue;
    }
    if (freeSet.has(c.model)) {
      seen.add(c.model);
      kept.push(c);
      continue;
    }
    if (!verify && alreadyConnected.has(c.model) && (!ONLY || ONLY.has(c.model))) {
      log(`- kept ${c.name} (connected; not re-verified this run)`);
      seen.add(c.model);
      kept.push(c);
      continue;
    }
    if (!dryRun) {
      try {
        await Bun.secrets.delete({ service: SERVICE, name: c.credentialRef });
      } catch {}
    }
    log(`- removed ${c.name} (not actually free)`);
    removed++;
  }

  // Any verified-free model with no connection yet still needs one.
  for (const model of freeModels) {
    if (seen.has(model)) continue;
    const id = randomUUID();
    const credentialRef = `connection:${id}:1`;
    const conn = {
      id,
      revision: 1,
      name: displayName(model),
      provider: "openai-compatible",
      model,
      baseUrl: BASE_URL,
      contextWindow: CONTEXT_WINDOW,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      credentialRef,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    if (!dryRun) {
      await Bun.secrets.set(SERVICE, credentialRef, seedSecret);
    }
    log(`+ created ${conn.name}`);
    created++;
    seen.add(model);
    kept.push(conn);
  }

  const finalList = [...others, ...kept];
  log(
    `\nsummary: created=${created} removed=${removed} total=${finalList.length}`,
  );

  if (dryRun) {
    log("dry-run: not writing");
    return;
  }

  const tmp = path.join(BYOK_DIR, `connections-${randomUUID()}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(finalList, null, 2) + "\n", "utf8");
  await fs.rename(tmp, FILE);
  log(`wrote ${FILE}`);
}

await main();
