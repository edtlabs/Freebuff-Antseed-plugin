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
const trialsIdx = argv.indexOf("--trials");
const TRIALS = trialsIdx > -1 ? Number(argv[trialsIdx + 1]) || 2 : 2;
const baseUrlIdx = argv.indexOf("--base-url");
const BASE_URL =
  baseUrlIdx > -1 ? argv[baseUrlIdx + 1] : "http://127.0.0.1:8377/v1";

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
  const out = [];
  for (const m of data.data ?? []) {
    if (m.type !== "text") continue;
    const peers = m.peers ?? [];
    if (peers.length === 0) continue;
    const advertisesFree = peers.some(
      (p) => (p.inputUsdPerMillion ?? -1) === 0 && (p.outputUsdPerMillion ?? -1) === 0,
    );
    if (advertisesFree) out.push(m.id);
  }
  return out.sort();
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
    if (i < TRIALS - 1) await new Promise((r) => setTimeout(r, 300));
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
  const candidates = await fetchCandidates();
  log(`candidate text models advertising a free peer: ${candidates.length}`);
  log(`probing each ${TRIALS}x (a model must be free on EVERY trial)\n`);

  const freeModels = [];
  for (const model of candidates) {
    const { verdict, minCost } = await probeModel(model);
    const detail =
      verdict === "billed" ? `billed $${minCost.toFixed(9)}/call` : verdict;
    log(`  ${verdict === "free" ? "FREE  " : "drop  "} ${model}  (${detail})`);
    if (verdict === "free") freeModels.push(model);
  }

  if (freeModels.length === 0) {
    log("\nWARNING: no model probed as free. Leaving connections untouched.");
    return;
  }
  log(`\ntruly free models: ${freeModels.length}`);
  for (const m of freeModels) log(`  - ${m}`);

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

  for (const model of freeModels) {
    if (existingByModel.has(model)) continue;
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
      createdAt: now,
      updatedAt: now,
    };
    seedConns.push(conn);
    if (!dryRun) {
      await Bun.secrets.set(SERVICE, credentialRef, seedSecret);
    }
    log(`+ created ${conn.name}`);
    created++;
  }

  // Remove Antseed connections the proxy does not actually serve for free.
  const freeSet = new Set(freeModels);
  const kept = [];
  for (const c of seedConns) {
    if (!freeSet.has(c.model)) {
      if (!dryRun) {
        try {
          await Bun.secrets.delete({ service: SERVICE, name: c.credentialRef });
        } catch {}
      }
      log(`- removed ${c.name} (not actually free)`);
      removed++;
      continue;
    }
    kept.push(c);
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
