# dsh-effort-auto

Fills **reasoning-effort levels** for third-party `llm-pi-ai` provider models in
DeepSeek Harness. After the plugin reconciles, the shipped model menu shows its
**Reasoning effort** row for those models — the same row DeepSeek's own models
already have — and requests carry the selected level.

The plugin does not add a page or a button. It writes `reasoningEfforts` into the
existing `llm-pi-ai` provider configuration through the settings service, which
is the field the adapter and the model menu already read.

## Install

From GitHub:

```powershell
npx --yes -p @deepseek-ai/dsh dsh plugin --profile web add github:hezex/dsh-effort-auto
```

Use your profile name instead of `web` when it differs. A local checkout installs
through **Plugins → Add plugin** with the package directory.

## How levels are chosen

For every hand-declared model in `llm-pi-ai.providers.*.models`:

1. **Manual file (authoritative).** A model named explicitly in
   `~/.dsh/effort-levels.json` takes exactly those levels, even when it already
   has `reasoningEfforts` from an earlier run. An explicit
   `reasoningEfforts: false` in the provider configuration still wins.
2. **Adapter metadata.** For a model with no levels and no field, the closest
   sibling on the same provider shares its levels. Siblings are matched by the
   model-id family (`claude-fable-5-1` → `claude-fable-5-2`,
   `gpt-6-astra` → `gpt-6.2-astra`). On Anthropic-messages routes the plugin also
   copies `compat.forceAdaptiveThinking: true` when the sibling advertises
   `xhigh`/`max`.
3. **Model-family defaults.** When no sibling exists: Claude →
   low/medium/high; GPT-6 → low/medium/high/xhigh/max; GPT-5 and o-series →
   minimal/low/medium/high; Gemini → minimal/low/medium/high; DeepSeek →
   low/high/max.
4. **`"*"` fallback.** A provider-level `"*"` entry in the manual file fills
   models that still have no levels; unlike an explicit model entry, it does not
   overwrite an existing declaration.

Models that already advertise levels and are not named in the file are left
untouched. If nothing can be inferred, the model keeps no reasoning row until
the manual file names it.

## Configuration

The plugin row is inserted by its bundle patch. Every option is optional:

```yaml
- id: effort-auto
  name: dsh-effort-auto
  config:
    autoDetect: true       # sibling-model levels
    inferFamilies: true    # family defaults
    autoCompat: true       # adaptive-thinking compat for Claude siblings
    write: true            # false = record the plan in the status file only
    levelsFile: 'C:\Users\you\.dsh\effort-levels.json'
    statusFile: 'C:\Users\you\.dsh\effort-levels-status.json'
```

The default `levelsFile` is `<DSH home>/effort-levels.json` and the default
`statusFile` is `<DSH home>/effort-levels-status.json`. Edit the row in the
profile's `cordis.patch.yml` to change them. To override just one option while
keeping the bundle defaults, add a matching row to the profile patch:

```yaml
- id: effort-auto
  config:
    write: false
```

Filled levels take effect in the running app without a restart.

## Manual levels file

JSON, keyed by provider and model id. A level declaration is either an array of
level ids, or an object mapping each level to the wire value sent to the API:

```json
{
  "anthropic": {
    "claude-fable-5-2": ["low", "medium", "high", "max"],
    "some-haiku": { "levels": { "low": "low", "high": "high" } }
  },
  "my-gateway": {
    "gpt-5.6-terra": {
      "levels": { "low": "low", "medium": "medium", "high": "high" },
      "compat": { "forceAdaptiveThinking": true }
    },
    "*": ["low", "medium", "high"]
  }
}
```

- Accepted level ids: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.
- `off` must map to `null`; every other level must map to a non-empty string.
- `"*"` sets the fallback declaration for every model of that provider.
- `"compat"` is written as the model's `compat` object. Set `"compat": false` to
  stop the plugin from adding adaptive compatibility for that model.
- A file wrapped as `{ "providers": { ... } }` is accepted too.
- The plugin re-reads the file when it changes; no restart is needed.
- A model named explicitly in the file is authoritative: its levels are
  applied even when the model already has `reasoningEfforts` from an earlier
  run (an explicit `reasoningEfforts: false` in the provider configuration
  still wins). The `"*"` fallback only fills models that have no levels yet.
- If the file exists but cannot be read or parsed, the plugin writes nothing
  and records the error in the status file. Fixing the file allows the next
  run to proceed; it does not silently fall back to inference.

For adaptive-thinking Claude models the plugin offers `low`, `medium`, `high`,
`xhigh`, and `max`; `Off` and `Minimal` are omitted because the endpoint
expresses those by omitting the effort field or rejecting the value.

Levels are written to `llm-pi-ai.providers.<provider>.models[].reasoningEfforts`
in the profile configuration. The shipped **Settings → Models** page shows the
same field afterwards, so later edits belong there.

## Verify and troubleshoot

- Open the model menu (or **/model**). A filled model shows **Reasoning effort**
  with its levels; pick one and send a request.
- Read `<DSH home>/effort-levels-status.json` for the last run: `applied`
  (written models and their source in that run), `lastApplied` (the most recent
  successful batch, kept across runs), `advertised` (levels the adapter now
  returns), and `errors`.
- If a provider rejects a level with HTTP 400, remove that level in
  **Settings → Models** or correct the manual file. The plugin only declares
  what the menu may offer; the provider decides whether it accepts the value.
- To undo one model, clear its reasoning levels in **Settings → Models**. To
  stop the plugin from filling models again, set `write: false` (the row still
  loads but writes nothing).

## Limitations

- Only `llm-pi-ai` routes with a hand-declared `models` list are filled. Routes
  that serve the whole installed pi-ai catalog already get their levels from
  pi-ai.
- Automatic siblings are matched within the same provider; a provider serving
  one single unknown model relies on the family defaults or the manual file.
- The plugin cannot discover levels from a provider's `/models` endpoint —
  no supported listing reports them.
- On Anthropic-messages routes, a Claude sibling that advertises
  `xhigh`/`max` also contributes `compat.forceAdaptiveThinking: true`. Set
  `autoCompat: false` in the plugin row when your gateway rejects adaptive
  thinking; a manual entry may instead set `"compat": false` for one model.
  Inferred levels are a best-effort claim: a gateway that rejects a level
  answers with HTTP 400, and the level belongs in Settings → Models or the
  manual file.
