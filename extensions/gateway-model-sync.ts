// @ts-nocheck
// gateway-model-sync — keep Pi's providers in sync with your own OpenAI-compatible
// gateways (llama-swap, GoModel, LiteLLM, OpenRouter-compatible proxies, ...).
//
// Reads ~/.pi/agent/models.json and, for every provider that declares
// baseUrl + apiKey, fetches GET {baseUrl}/models at startup and re-registers
// the provider with the gateway's LIVE model list. Models you add to the
// gateway show up in Pi without editing any file.
//
// - The factory is async and Pi awaits it (loader: `await factory(api)`), so
//   the list is registered before the session / --list-models starts.
// - If a gateway is unreachable (3 s timeout) the static models.json list is
//   kept as a fallback. A provider is never left without models.
// - Debug: PI_GW_SYNC_DEBUG=1 writes a log to /tmp/pi-gw-sync.log
//
// Two Pi pitfalls this extension handles on purpose (see README):
//   1. Models registered via pi.registerProvider() go through
//      extensionModelFromDefinition, which does NOT default `cost` (unlike the
//      models.json path). A model without `cost` crashes Pi with
//      "Cannot read properties of undefined (reading 'tiers')" in
//      calculateCost() after every response. So `cost` is ALWAYS set here
//      (zeros when the gateway publishes no pricing).
//   2. Pi only offers thinking levels ("efforts") when `model.reasoning` is
//      truthy (getSupportedThinkingLevels() returns ["off"] otherwise). Most
//      self-hosted gateways do not publish reasoning capability, so reasoning
//      support is curated locally: per-id OVERRIDES below or a
//      `"reasoning": true` flag in models.json (preserved across syncs).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const AGENT_DIR =
  process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const MODELS_JSON = path.join(AGENT_DIR, "models.json");
const DEBUG = !!process.env.PI_GW_SYNC_DEBUG;
const LOG_FILE = "/tmp/pi-gw-sync.log";
const FETCH_TIMEOUT_MS = 3000;

// Fallbacks for gateways that publish no context metadata (e.g. llama-swap
// mirrors llama.cpp's /v1/models, which only carries id/status). Make sure
// the declared contextWindow covers Pi's system prompt (~13K) + safety
// margin (~4K) + response.
const DEFAULTS = { contextWindow: 131072, maxTokens: 8192 };

// Per-model curated exceptions, keyed by model id.
// - contextWindow / maxTokens: force values the gateway does not publish.
// - reasoning: true declares the model supports reasoning_effort levels even
//   though the gateway does not advertise it in /v1/models.
// - thinkingLevelMap: map Pi levels to provider-specific values; use null to
//   hide a level. xhigh/max are only offered when present in the map.
// Example:
//   const OVERRIDES = {
//     "myorg/my-thinking-model": { reasoning: true },
//     "myorg/slow-model": { contextWindow: 262144, thinkingLevelMap: { off: "none", low: "low", medium: "medium", high: "high" } },
//   };
const OVERRIDES: Record<string, { contextWindow?: number; maxTokens?: number; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> }> = {};

function log(msg: string) {
  if (!DEBUG) return;
  try {
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

async function fetchModels(baseUrl: string, apiKey: string): Promise<any[]> {
  const url = baseUrl.replace(/\/+$/, "") + "/models";
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body: any = await res.json();
  return Array.isArray(body?.data) ? body.data : [];
}

function detectReasoning(entry: any): boolean {
  const caps = (entry.metadata && entry.metadata.capabilities) || {};
  return (
    caps.reasoning === true ||
    (Array.isArray(entry.supported_parameters) &&
      entry.supported_parameters.includes("reasoning"))
  );
}

// Label shown by clients that render `model.name` (T3 Code's model picker, for
// instance). Gateways that publish a pretty `display_name` hide the upstream:
// "vendor-a/foo" and "vendor-b/foo-1017" both render as "Foo" under the same
// provider, which is indistinguishable in a flat list. Appending the entry's
// `owned_by` keeps the pretty name and restores the distinction. Without a
// pretty name the raw id is kept, since it already carries the upstream.
function displayName(entry: any, md: any): string {
  const pretty = md.display_name || entry.display_name;
  if (!pretty) return entry.id;
  return entry.owned_by ? `${pretty} · ${entry.owned_by}` : pretty;
}

function mapModel(entry: any, old?: any) {
  const md = entry.metadata || {};
  const caps = md.capabilities || {};
  const ov = OVERRIDES[entry.id] || {};
  const model: any = {
    id: entry.id,
    name: displayName(entry, md),
    contextWindow: md.context_window ?? entry.context_length ?? ov.contextWindow ?? DEFAULTS.contextWindow,
    maxTokens: ov.maxTokens ?? DEFAULTS.maxTokens,
    input: caps.vision ? ["text", "image"] : ["text"],
  };
  // reasoning: gateway-declared capability first, then local curation
  // (OVERRIDES or the curated models.json entry). Without model.reasoning,
  // Pi only offers thinking "off".
  if (detectReasoning(entry) || ov.reasoning === true || old?.reasoning === true) {
    model.reasoning = true;
  }
  const tlm = ov.thinkingLevelMap ?? old?.thinkingLevelMap;
  if (tlm) model.thinkingLevelMap = tlm;
  // cost is ALWAYS defined: Pi reads model.cost.tiers unguarded in
  // calculateCost(), and an extension-registered model without cost crashes
  // with "Cannot read properties of undefined (reading 'tiers')".
  // No pricing published => treat as free.
  const p = md.pricing;
  model.cost = {
    input: p?.input_per_mtok ?? 0,
    output: p?.output_per_mtok ?? 0,
    cacheRead: p?.cached_input_per_mtok ?? 0,
    cacheWrite: 0,
  };
  return model;
}

// Self-healing of the static file: when a gateway responds, converge
// models.json with the live list. Curated per-id fields already in the file
// (contextWindow/maxTokens/cost/reasoning/thinkingLevelMap) are preserved for
// models that still exist, and models whose backend prefix is absent from the
// live list are kept (a backend being down must not wipe its fallback
// entries). Atomic write (tmp + rename). Returns true if it rewrote the file.
function syncToFile(cfg: any, providerName: string, live: any[]) {
  const prov = cfg.providers?.[providerName];
  if (!prov || !Array.isArray(prov.models)) return false;
  const prev: any[] = prov.models;
  const prevById = new Map(prev.map((m: any) => [m.id, m]));
  const livePrefixes = new Set(live.map((e: any) => String(e.id).split("/")[0]));
  const next = live.map((entry: any) => {
    const old = prevById.get(entry.id);
    const md = entry.metadata || {};
    const ov = OVERRIDES[entry.id] || {};
    const p = md.pricing;
    const out: any = {
      id: entry.id,
      contextWindow:
        md.context_window ?? entry.context_length ?? old?.contextWindow ?? ov.contextWindow ?? DEFAULTS.contextWindow,
      maxTokens: (old ? old["maxTokens"] : undefined) ?? ov.maxTokens ?? DEFAULTS.maxTokens,
      cost: old?.cost ?? {
        input: p?.input_per_mtok ?? 0,
        output: p?.output_per_mtok ?? 0,
        cacheRead: p?.cached_input_per_mtok ?? 0,
        cacheWrite: 0,
      },
    };
    // preserve reasoning/thinkingLevelMap curation across syncs
    if (detectReasoning(entry) || ov.reasoning === true || old?.reasoning === true) out.reasoning = true;
    const tlm = ov.thinkingLevelMap ?? old?.thinkingLevelMap;
    if (tlm) out.thinkingLevelMap = tlm;
    return out;
  });
  // keep static models whose backend prefix is not represented in the live list
  for (const m of prev) {
    if (!live.some((e: any) => e.id === m.id) && !livePrefixes.has(String(m.id).split("/")[0])) {
      next.push(m);
    }
  }
  if (JSON.stringify(next) === JSON.stringify(prev)) return false;
  prov.models = next;
  const tmp = `${MODELS_JSON}.tmp.${process.pid}.${providerName}`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
  fs.renameSync(tmp, MODELS_JSON);
  return true;
}

export default async function (pi: any) {
  let cfg: any;
  try {
    cfg = JSON.parse(fs.readFileSync(MODELS_JSON, "utf8"));
  } catch (e: any) {
    log(`models.json unreadable: ${e.message}`);
    return;
  }
  const providers: [string, any][] = Object.entries(cfg.providers || {});
  await Promise.all(
    providers.map(async ([name, p]: [string, any]) => {
      if (!p?.baseUrl || !p?.apiKey) return;
      try {
        const models = await fetchModels(p.baseUrl, p.apiKey);
        if (!models.length) {
          log(`${name}: 0 models from gateway, keeping static list`);
          return;
        }
        const prevById = new Map(
          (Array.isArray(p.models) ? p.models : []).map((m: any) => [m.id, m]),
        );
        const conf = {
          name: p.name || name,
          baseUrl: p.baseUrl,
          api: p.api || "openai-completions",
          models: models.map((entry: any) => mapModel(entry, prevById.get(entry.id))),
        };
        conf["apiKey"] = p.apiKey;
        pi.registerProvider(name, conf);
        try {
          if (syncToFile(cfg, name, models)) log(`${name}: models.json auto-curated (${models.length} live models)`);
        } catch (e2: any) {
          log(`${name}: failed to auto-curate models.json: ${e2.message}`);
        }
        log(`${name}: ${models.length} models synced`);
      } catch (e: any) {
        log(`${name}: gateway unavailable (${e.message}), using static list`);
      }
    }),
  );
}
