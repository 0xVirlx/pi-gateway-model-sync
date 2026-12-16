# pi-gateway-model-sync

A [Pi](https://pi.dev) coding-agent extension that keeps your custom providers
in sync with self-hosted OpenAI-compatible gateways (llama-swap, GoModel,
LiteLLM, any `/v1/models`-publishing proxy). Add a model to your gateway and it
shows up in Pi on the next launch — no file editing, no restart dance.

It also fixes two real Pi pitfalls that bite everyone running custom gateway
models (details below):

1. **The `cost` crash** — custom models registered from an extension without a
   `cost` block crash Pi with
   `Cannot read properties of undefined (reading 'tiers')` after every response.
2. **Missing thinking levels ("efforts")** — Pi only offers thinking levels
   when a model declares `reasoning: true`, and most self-hosted gateways
   never publish that capability, so every model looks like it can't think.

## How it works

At startup the extension reads `~/.pi/agent/models.json` and, for every
provider that declares `baseUrl` + `apiKey`:

1. Fetches `GET {baseUrl}/models` (3 s timeout).
2. Re-registers the provider in Pi with the gateway's **live** model list,
   mapping whatever metadata the gateway publishes:
   - `metadata.context_window` / `context_length` → `contextWindow`
   - `metadata.capabilities.vision` → `input: ["text", "image"]`
   - `metadata.pricing.input_per_mtok` / `output_per_mtok` /
     `cached_input_per_mtok` → `cost` (GoModel-style pricing; anything else
     defaults to free)
   - `metadata.capabilities.reasoning` or `supported_parameters` containing
     `"reasoning"` → `reasoning: true`
   - `metadata.display_name` → `name` (the label clients show). When the gateway
     also publishes `owned_by` it is appended (`DeepSeek V4.1-Flash · goat`),
     because pretty display names collapse different upstreams into one entry in
     a flat picker.
3. **Auto-cures `models.json`**: converges the static list with the live one
   (atomic write), preserving your curated per-model fields
   (`contextWindow`, `maxTokens`, `cost`, `reasoning`, `thinkingLevelMap`).
   Models whose backend prefix is missing from the live list (backend down) are
   kept, so a dead backend never wipes your fallback.
4. If a gateway is unreachable, the static `models.json` list is used as-is.
   A provider is never left without models.

## Install

```bash
mkdir -p ~/.pi/agent/extensions
cp extensions/gateway-model-sync.ts ~/.pi/agent/extensions/
```

That's it. Pi loads every `.ts`/`.js` file in `~/.pi/agent/extensions/`
automatically. Requires Pi with async extension factories (tested on Pi 1.8.0).

## Configure

Define your gateways in `~/.pi/agent/models.json` (see
[`examples/models.json`](examples/models.json)):

```json
{
  "providers": {
    "local-llm": {
      "name": "local-llm",
      "baseUrl": "https://llm.example.net/v1",
      "api": "openai-completions",
      "apiKey": "YOUR_GATEWAY_KEY",
      "models": []
    }
  }
}
```

`models: []` is fine — the live gateway list fills it in and the extension
writes it back so the fallback survives gateway outages.

### Curating per-model fields

Some gateways (e.g. llama-swap mirroring llama.cpp) publish almost no
metadata. Two curation points, in priority order:

**1. `OVERRIDES` in the extension file** (per model id):

```ts
const OVERRIDES = {
  "myorg/my-thinking-model": { reasoning: true },
  "myorg/big-context-model": { contextWindow: 262144 },
  "myorg/quirky-model": {
    thinkingLevelMap: { off: "none", low: "low", medium: "medium", high: "high", xhigh: null },
  },
};
```

**2. Curated fields directly in `models.json`** — `reasoning`,
`thinkingLevelMap`, `contextWindow`, `maxTokens`, `cost` are preserved across
auto-syncs:

```json
{ "id": "myorg/my-thinking-model", "contextWindow": 262144, "maxTokens": 8192,
  "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
  "reasoning": true }
```

How to check whether a model actually supports effort levels: send a chat
completion with `"reasoning_effort": "high"` and look for
`message.reasoning_content` in the response (and for `"none"`, that it's gone).

## Verify

```bash
PI_GW_SYNC_DEBUG=1 pi --list-models
cat /tmp/pi-gw-sync.log
```

`--list-models` shows a `thinking` column — `yes` means effort levels are
available for that model (`pi --model provider/id:high -p "..."`).

## The two pitfalls, in detail

### 1. `Cannot read properties of undefined (reading 'tiers')`

Models registered via `pi.registerProvider()` go through
`extensionModelFromDefinition`, which — unlike the `models.json` loader —
does **not** default `cost`. Pi's `calculateCost()` reads `model.cost.tiers`
unguarded after every response, so any extension-registered model without a
`cost` block crashes the agent. This extension always sets `cost` (zeros when
the gateway publishes no pricing).

### 2. No thinking levels ("efforts") on gateway models

`getSupportedThinkingLevels()` returns `["off"]` unless `model.reasoning` is
truthy (`xhigh`/`max` additionally need a `thinkingLevelMap` entry). Most
self-hosted gateways don't advertise reasoning in `/v1/models`, so Pi can't
discover it. Fix: declare it — `reasoning: true` via `OVERRIDES` or in
`models.json` (both survive syncs), or make your gateway publish
`capabilities.reasoning` / `supported_parameters: ["reasoning", ...]` and the
extension picks it up automatically.

## Requirements

- Pi (tested on 1.8.0) with extensions enabled
- Node with `fetch` + `AbortSignal.timeout` (Node 17.3+/18+)
- A gateway exposing an OpenAI-style `GET /v1/models`

## License

MIT
