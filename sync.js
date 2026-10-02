// Antseed -> Freebuff BYOK connection sync.
//
// Keeps ~/.config/freebuff/byok/connections.json in sync with the set of
// FREE text models offered by the local Antseed proxy (127.0.0.1:8377).
//
// A model counts as free when every peer offer charges $0/Mtok in and out
// (strict mode) or at least one peer does (default).
//
// Text models come first (sorted); the top free IMAGE models are appended
// LAST so they always sit at the bottom of Freebuff's model picker (picker
// order = array order in connections.json). Their display names carry an
// " (image)" suffix.
//
// Run with the Bun bundled inside Freebuff Desktop (needs Bun.secrets for
// Windows Credential Manager):
//
//   & "$env:LOCALAPPDATA\Programs\@codebufffreebuff-desktop\resources\bun\bun.exe" `
//     Antseed_byok\sync.js [--strict] [--dry-run] [--base-url http://127.0.0.1:8377/v1]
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
const strictMode = argv.includes("--strict");
const dryRun = argv.includes("--dry-run");
const baseUrlIdx = argv.indexOf("--base-url");
const BASE_URL =
  baseUrlIdx > -1 ? argv[baseUrlIdx + 1] : "http://127.0.0.1:8377/v1";

const FALLBACK_SECRET = "sk-freebuff-local";
const CONTEXT_WINDOW = 65536;
const MAX_OUTPUT_TOKENS = 8192;

// Top image-generation models to add as connections, pinned to the bottom
// of the picker. Only models that are actually free at the proxy get added;
// edit this list to change the picks.
const TOP_IMAGE_MODELS = ["nano-banana-pro", "seedream-v5-pro"];

const log = (...a) => console.log(...a);

function nowIso() {
  return new Date().toISOString(); // ends with Z — required by the zod schema
}

async function fetchFreeModels(type) {
  const res = await fetch(`${BASE_URL}/models`);
  if (!res.ok) throw new Error(`models endpoint ${res.status}`);
  const data = await res.json();
  const out = [];
  for (const m of data.data ?? []) {
    if (m.type !== type) continue;
    const peers = m.peers ?? [];
    if (peers.length === 0) continue;
    const prices = peers.map((p) => [
      p.inputUsdPerMillion ?? -1,
      p.outputUsdPerMillion ?? -1,
    ]);
    const free = strictMode
      ? prices.every(([i, o]) => i === 0 && o === 0)
      : prices.some(([i, o]) => i === 0 && o === 0);
    if (free) out.push(m.id);
  }
  return out.sort();
}

function displayName(model, isImage = false) {
  return `Antseed · ${model}${isImage ? " (image)" : ""}`;
}

function looksAntseed(conn) {
  return (
    conn.provider === "openai-compatible" &&
    typeof conn.baseUrl === "string" &&
    conn.baseUrl.startsWith("http://127.0.0.1:8377")
  );
}

async function main() {
  const freeText = await fetchFreeModels("text");
  const freeImages = await fetchFreeModels("image");
  log(`free text models at proxy: ${freeText.length}`);
  for (const m of freeText) log(`  - ${m}`);
  const pinnedImages = TOP_IMAGE_MODELS.filter((m) => freeImages.includes(m));
  for (const m of pinnedImages) log(`  - ${m} (image, pinned bottom)`);
  // Ordered model list: text first (sorted), image picks appended last.
  const freeModels = [...freeText, ...pinnedImages];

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
    const isImage = freeImages.includes(model);
    const id = randomUUID();
    const credentialRef = `connection:${id}:1`;
    const conn = {
      id,
      revision: 1,
      name: displayName(model, isImage),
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

  // Remove Antseed connections whose model is no longer free/offered.
  const freeSet = new Set(freeModels);
  const kept = [];
  for (const c of seedConns) {
    if (looksAntseed(c) && !freeSet.has(c.model)) {
      if (!dryRun) {
        try {
          await Bun.secrets.delete({ service: SERVICE, name: c.credentialRef });
        } catch {}
      }
      log(`- removed ${c.name} (no longer free)`);
      removed++;
      continue;
    }
    kept.push(c);
  }

  // Keep image connections pinned at the bottom regardless of history.
  const imageSet = new Set(freeImages);
  const keptText = kept.filter((c) => !imageSet.has(c.model));
  const keptImage = kept.filter((c) => imageSet.has(c.model));
  const finalList = [...others, ...keptText, ...keptImage];
  log(
    `summary: created=${created} removed=${removed} total=${finalList.length}`,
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
