# pi-lite

`pi-lite` is a slimmed-down, zero-telemetry, portable Node.js build of `pi` coding agent tailored for restricted corporate environments:

- Runs as a self-contained Node.js bundle (`node cli.js`, no untrusted `.exe`, no `npm install` on target machine).
- Zero telemetry and zero implicit phone-home to `pi.dev` or Radius.
- Only contacts whitelisted domains: GitHub / GitHub Copilot, `models.dev`, and your Cloudflare AI Gateway (plus any user-configured MCP servers or extensions).
- Manual `fd` and `rg` configuration (no automatic GitHub Releases binary downloads).
- Retains full core tools, extensibility (local TS/JS extensions, skills, prompt templates, themes, `models.json`), `codemode`, `tool-search`, `mcp`, `export-html`, image reading (`photon-node` WASM), and extension package management (`pi install`/`remove`/`list`/`update`).

## What Was Removed

- **Workspace packages & apps**: `apps/*` (`p2`, `p2-mac`, `p3`), `packages/telemetry`, `packages/chord`, `packages/durable`, `packages/env`, `packages/evals`.
- **Telemetry & phone-home**:
  - `@earendil-works/pi-telemetry` and all in-process telemetry spans/metrics.
  - Startup version check (`https://pi.dev/api/latest-version`).
  - Remote `pi.dev` model catalog (`https://pi.dev/api/models/providers/...`).
  - Bug report upload to Radius (`bug-report-upload.ts`) and Radius MCP (`radius-mcp.ts`).
  - Session sharing to `pi.dev` (`/share`, `https://pi.dev/session/`).
  - Self-update (`pi update` self-updater, `https://pi.dev/api/installer/releases`, `windows-self-update.ts`).
  - `https://pi.dev/oauth` client metadata documents in MCP OAuth (uses standard loopback + DCR / static OAuth config / bearer auth).
- **Built-in providers**: Removed all providers except `github-copilot` and `openrouter`, along with OpenRouter OAuth (`openrouter.ai/auth`) and unused SDKs (`@aws-sdk/*`, `@google/genai`).
- **Built-in extensions**: Removed `llama.cpp` (and HuggingFace model download logic).
- **Binary auto-downloads**: Removed automatic `fd` and `rg` download/extraction from GitHub Releases.

## Providers & Configuration

### 1. GitHub Copilot (`github-copilot`)

- Supports OAuth Device Flow (`github.com` and GitHub Enterprise custom domains) and `COPILOT_GITHUB_TOKEN`.
- **Live model updates**:
  1. Fetches updated model metadata from `https://models.dev/experimental/v2.0/api.json` (cached in `ModelsStore`, 4h TTL, manual refresh via `pi update models`, static fallback when offline).
  2. Queries `GET {copilotBaseUrl}/models` on login/refresh and dynamically synthesizes any account-enabled model not yet listed in `models.dev` or the static catalog.

### 2. OpenRouter via Cloudflare AI Gateway (`openrouter`)

You can configure OpenRouter interactively via `/login` (or `pi auth login openrouter`), which prompts for:
1. OpenRouter API key (leave blank for Cloudflare BYOK)
2. Cloudflare account ID (`CLOUDFLARE_ACCOUNT_ID`)
3. Cloudflare AI Gateway ID (`CLOUDFLARE_GATEWAY_ID`)
4. Cloudflare AI Gateway token (optional, `CLOUDFLARE_AIG_TOKEN`)

Or configure via environment variables (trailing `/v1` is normalized automatically):

```bash
# Option A: Cloudflare account + gateway IDs (builds https://gateway.ai.cloudflare.com/v1/<ACCOUNT_ID>/<GATEWAY_ID>/openrouter)
export CLOUDFLARE_ACCOUNT_ID="<ACCOUNT_ID>"
export CLOUDFLARE_GATEWAY_ID="<GATEWAY_ID>"

# Option B: explicit base URL override (either with or without trailing /v1 works)
export OPENROUTER_BASE_URL="https://gateway.ai.cloudflare.com/v1/<ACCOUNT_ID>/<GATEWAY_ID>/openrouter"
```

Authentication supports all three Cloudflare AI Gateway modes:

- **Unauthenticated gateway**: set `OPENROUTER_API_KEY`.
- **Authenticated gateway**: set both `OPENROUTER_API_KEY` and `CLOUDFLARE_AIG_TOKEN` (`cf-aig-authorization: Bearer ...`).
- **Cloudflare BYOK** (OpenRouter key stored in Cloudflare): set `CLOUDFLARE_AIG_TOKEN` only.

Protocol routing from a single configured URL:
- `anthropic/*` models (`anthropic-messages`) use `{gatewayRoot}` (Anthropic SDK requests `{gatewayRoot}/v1/messages`).
- All other models (`openai-completions`, `openrouter-images`, `typesafe-system-one`) use `{gatewayRoot}/v1` (OpenAI SDK requests `{gatewayRoot}/v1/chat/completions`).
- **Live model updates**: fetches `{gatewayRoot}/v1/models` (and optional `{gatewayRoot}/v1/models/user` key filter) through your Cloudflare AI Gateway, cached in `ModelsStore` with static fallback.

Overrides and custom models remain supported in `~/.pi/agent/models.json`.

## Manual `fd` and `rg` Configuration

`pi-lite` never downloads `fd` or `rg`. Resolution order:

1. Environment variables: `PI_FD_PATH`, `PI_RG_PATH`
2. `~/.pi/agent/settings.json`:
   ```json
   {
     "tools": {
       "fdPath": "C:\\tools\\fd.exe",
       "rgPath": "C:\\tools\\rg.exe"
     }
   }
   ```
3. `~/.pi/agent/bin/fd(.exe)` and `~/.pi/agent/bin/rg(.exe)`
4. System `PATH` (`fd`/`fdfind`, `rg`)

If missing, `pi-lite` warns/errors with instructions to configure the path manually.

## Bundled Extension Packages

The portable bundle ships these packages in `bundled-packages/`, so they load without `pi install` and without npm access on the target machine:

- `pi-open-tui`
- `pi-subagents`
- `@juicesharp/rpiv-ask-user-question`
- `@juicesharp/rpiv-todo`
- `pi-context-view` (`/context`: what fills the context window)
- `pi-btw` (`/btw`: side conversation that does not interrupt the main run)

Versions are pinned in `scripts/portable-packages/package.json` and its `package-lock.json`. To change a version or add a package, edit that file, run `npm install --package-lock-only --ignore-scripts --legacy-peer-deps` in `scripts/portable-packages/`, and rebuild.

Bundled packages behave like user packages and show up in `pi list` under "Bundled packages". A `packages` entry for the same package in `settings.json` replaces the implicit one:

- Disable resources with `pi config`, or by hand: `{ "source": "npm:pi-subagents", "extensions": [], "skills": [], "prompts": [] }`.
- `pi install npm:<name>` installs your own copy into `~/.pi/agent/npm/`, which then wins over the bundled copy. `pi remove` returns to the bundled copy.

Bundled packages without a settings entry are never updated or checked against the npm registry.

Extensions that start pi out of process (pi-subagents' background children and workflows) import pi's SDK by package name. The portable bundle therefore also ships `dist/sdk/` and package entries for `@earendil-works/pi-coding-agent`, `pi-ai`, `pi-agent-core`, `pi-tui` and `typebox` in `node_modules/`, built from the same sources as the CLI.

## Building & Running the Portable Bundle

Build on a machine with Node >= 22.19:

```bash
npm run build
npm run build:portable
```

This creates a self-contained directory at `dist/pi-lite/` containing:
- Bundled ESM CLI (`cli.js`, `cli-runtime.js`, lazy chunks, workers)
- `pi.cmd` Windows wrapper script
- pi SDK packages for out-of-process extensions (`dist/sdk/`, `node_modules/@earendil-works/*`, `node_modules/typebox`)
- Bundled extension packages (`bundled-packages/`, installed with `npm ci --ignore-scripts`; this build step needs npm registry access)
- Minimal runtime assets (`jiti`, `@silvia-odwyer/photon-node` WASM, `quickjs-wasi` WASM, `pi-tui` prebuilt `.node` addons, themes, `export-html` assets)

Copy `dist/pi-lite/` to the target Windows machine and run:

```powershell
node path\to\pi-lite\cli.js
# or
path\to\pi-lite\pi.cmd
```

To rebuild model data behind a corporate proxy where `openrouter.ai` is blocked, set `OPENROUTER_BASE_URL` (plus optional `OPENROUTER_API_KEY` / `CLOUDFLARE_AIG_TOKEN`) before running `npm run generate:models`.
