import { Hono } from 'hono';
import type { Context } from 'hono';
import { db, schema as s } from '@morphic/db';
import { asc } from 'drizzle-orm';
import { readyModelIds } from '@morphic/shared/model-readiness';
import { normalizeModelId } from '@morphic/shared/models';
import { routablePools } from '../domain/router';

const quickstart = new Hono();

const CACHE_MS = 60_000;
const SAFE_HOST_RE = /^[a-zA-Z0-9.-]+(:[0-9]{1,5})?$/;
const SAFE_PROTO_RE = /^https?$/;
const OPENCODE_ENV = 'MORPHIC_API_KEY';
const KEY_PROMPT = 'Morphic API key (mp-...): ';
const OUTPUT_CAP = Number(process.env.HARD_RESERVE_CAP ?? 16384);

const POSIX_AUTH_COMMAND = [
  'sh',
  '-c',
  [
    `k="\${${OPENCODE_ENV}:-}"`,
    `if [ -z "$k" ] && (exec </dev/tty) 2>/dev/null; then`,
    `  printf '${KEY_PROMPT}' >&2`,
    `  IFS= read -r k </dev/tty`,
    `fi`,
    `case "$k" in`,
    `  *[![:space:]]*) printf '%s' "$k" ;;`,
    `  *) printf 'Set ${OPENCODE_ENV}=mp-... or run with an interactive terminal.\\n' >&2; exit 1 ;;`,
    `esac`,
  ].join('\n'),
];

const POWERSHELL_AUTH_COMMAND = [
  'powershell',
  '-NoProfile',
  '-Command',
  `$k = [Environment]::GetEnvironmentVariable('${OPENCODE_ENV}'); if (-not $k -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected) { $k = Read-Host '${KEY_PROMPT.replace(/:\s*$/, '')}' }; if ([string]::IsNullOrWhiteSpace($k)) { [Console]::Error.WriteLine('Set ${OPENCODE_ENV}=mp-... or run in an interactive terminal.'); exit 1 }; [Console]::Out.Write($k)`,
];

type OpencodeModel = {
  name: string;
  limit: { context: number; output: number };
  reasoning: boolean;
  tool_call: boolean;
  attachment: boolean;
};

let cached: { at: number; models: Array<{ id: string; name: string }> } | null = null;
let readyCache: { at: number; models: Record<string, OpencodeModel> } | null = null;

export function resetQuickstartCacheForTests(): void {
  cached = null;
  readyCache = null;
}

function pickDefaultModel(models: Array<{ id: string }>): string {
  return (
    models.find((m) => m.id.startsWith('deepseek-v4'))?.id ||
    models.find((m) => m.id.toLowerCase().includes('deepseek'))?.id ||
    models[0]?.id ||
    'deepseek-v4'
  );
}

function gatewayBase(c: { req: { url: string; header: (name: string) => string | undefined } }): string {
  const configured = process.env.NEXT_PUBLIC_GATEWAY_URL?.trim();
  if (configured) {
    return `${configured.replace(/\/+$/, '')}/v1`;
  }
  const url = new URL(c.req.url);
  const rawHost = c.req.header('host')?.trim() || url.host;
  const rawProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const proto =
    rawProto && SAFE_PROTO_RE.test(rawProto)
      ? rawProto
      : url.protocol === 'https:'
        ? 'https'
        : 'http';
  if (rawHost && SAFE_HOST_RE.test(rawHost)) {
    return `${proto}://${rawHost}/v1`;
  }
  return `${url.origin.replace(/\/+$/, '')}/v1`;
}

function modelsMap(models: Array<{ id: string; name: string }>) {
  return Object.fromEntries(models.map((m) => [m.id, { name: m.name }]));
}

function toOpencodeModel(
  name: string,
  contextLength: number,
  maxOutputTokens: number | undefined,
  capabilities: readonly string[] | null | undefined,
): OpencodeModel {
  const caps = (capabilities ?? []).map((c) => c.toLowerCase());
  return {
    name,
    limit: {
      context: contextLength,
      output: Math.min(maxOutputTokens ?? OUTPUT_CAP, OUTPUT_CAP, contextLength),
    },
    reasoning: caps.includes('reasoning'),
    tool_call: !caps.includes('no-tools'),
    attachment: caps.includes('multimodal') || caps.includes('vision'),
  };
}

async function activeModels() {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.models;
  const [allModels, pools] = await Promise.all([
    db
      .select({ id: s.models.publicModelId, name: s.models.displayName, status: s.models.status })
      .from(s.models),
    routablePools(),
  ]);
  const models = allModels
    .filter((m) => m.status === 'active')
    .map(({ id, name }) => ({ id, name }));
  const modelIds = new Set(allModels.map((m) => normalizeModelId(m.id)));
  for (const pool of pools.entries) {
    if (modelIds.has(normalizeModelId(pool.slug))) continue;
    models.push({ id: pool.slug, name: pool.displayName });
  }
  cached = { at: Date.now(), models };
  return models;
}

async function readyOpencodeModels(): Promise<Record<string, OpencodeModel>> {
  if (readyCache && Date.now() - readyCache.at < CACHE_MS) return readyCache.models;
  const [models, providers, pool, pools] = await Promise.all([
    db
      .select({
        id: s.models.id,
        providerId: s.models.providerId,
        fallbackProviderId: s.models.fallbackProviderId,
        publicModelId: s.models.publicModelId,
        displayName: s.models.displayName,
        contextLength: s.models.contextLength,
        capabilities: s.models.capabilities,
        status: s.models.status,
      })
      .from(s.models),
    db
      .select({
        id: s.providers.id,
        status: s.providers.status,
        encryptedCredentials: s.providers.encryptedCredentials,
        credentialReference: s.providers.credentialReference,
      })
      .from(s.providers),
    db
      .select({
        modelId: s.modelProviderPool.modelId,
        providerId: s.modelProviderPool.providerId,
        isEnabled: s.modelProviderPool.isEnabled,
        maxOutputTokens: s.modelProviderPool.maxOutputTokens,
      })
      .from(s.modelProviderPool)
      .orderBy(asc(s.modelProviderPool.priority)),
    routablePools(),
  ]);
  const liveModels = models.filter((m) => m.status === 'active');
  const ready = readyModelIds(liveModels, providers, pool);
  const maxOut = new Map<string, number>();
  for (const p of pool) {
    if (p.isEnabled && p.maxOutputTokens && !maxOut.has(p.modelId)) {
      maxOut.set(p.modelId, p.maxOutputTokens);
    }
  }
  const out: Record<string, OpencodeModel> = {};
  for (const m of liveModels) {
    if (!ready.has(m.id)) continue;
    out[m.publicModelId] = toOpencodeModel(m.displayName, m.contextLength, maxOut.get(m.id), m.capabilities);
  }
  const modelIds = new Set(models.map((m) => normalizeModelId(m.publicModelId)));
  for (const poolEntry of pools.entries) {
    if (modelIds.has(normalizeModelId(poolEntry.slug))) continue;
    out[poolEntry.slug] = toOpencodeModel(
      poolEntry.displayName,
      poolEntry.contextLength,
      undefined,
      poolEntry.capabilities,
    );
  }
  readyCache = { at: Date.now(), models: out };
  return out;
}

export async function handleOpencodeBash(c: Context): Promise<Response> {
  const models = await activeModels();
  const defaultModel = pickDefaultModel(models);
  const modelsJson = JSON.stringify(modelsMap(models), null, 2)
    .split('\n')
    .join('\n      ')
    .replace(/[\\$`]/g, '\\$&');
  const defaultBase = gatewayBase(c);

  const script = `#!/usr/bin/env bash
# Morphic x opencode quickstart. Writes ~/.config/opencode/opencode.json for the Morphic provider.
# Usage:
#   export MORPHIC_API_KEY=mp-...
#   curl -fsSL ${defaultBase.replace(/\/v1$/, '')}/quickstart/opencode.sh | bash
set -euo pipefail

BASE_URL="\${MORPHIC_BASE_URL:-${defaultBase}}"
BASE_URL="\${BASE_URL%/}"
API_KEY="\${MORPHIC_API_KEY:-\${API_KEY:-}}"

if [ -z "$API_KEY" ]; then
  echo "x MORPHIC_API_KEY is not set. Run: export MORPHIC_API_KEY=mp-your-key" >&2
  exit 1
fi
case "$API_KEY" in
  mp-*) ;;
  *) echo "x MORPHIC_API_KEY should start with mp-. Copy it from your Morphic dashboard (API Keys)." >&2; exit 1 ;;
esac
if ! printf '%s' "$API_KEY" | grep -Eq '^mp-[A-Za-z0-9_-]+$'; then
  echo "x MORPHIC_API_KEY contains unexpected characters." >&2
  exit 1
fi

echo "> Checking your key against $BASE_URL ..."
if ! curl -fsS -o /dev/null -H "Authorization: Bearer $API_KEY" "$BASE_URL/models"; then
  echo "x The gateway rejected this key (or is unreachable). Check the key." >&2
  exit 1
fi

CONFIG_DIR="\${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
CONFIG="$CONFIG_DIR/opencode.json"
mkdir -p "$CONFIG_DIR"
if [ -f "$CONFIG" ]; then
  BACKUP="$CONFIG.bak.$(date +%Y%m%d%H%M%S)"
  cp "$CONFIG" "$BACKUP"
  echo "> Existing config saved to $BACKUP"
fi

umask 077
cat > "$CONFIG" <<JSON
{
  "\\$schema": "https://opencode.ai/config.json",
  "provider": {
    "morphic": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Morphic AI",
      "options": {
        "baseURL": "$BASE_URL",
        "apiKey": "$API_KEY"
      },
      "models": ${modelsJson}
    }
  },
  "model": "morphic/${defaultModel}"
}
JSON
chmod 600 "$CONFIG"

echo "OK opencode is connected to Morphic (${models.length} models)."
echo "  Config: $CONFIG"
echo "  Run: opencode   then pick a model with /models"
echo "  New Morphic models: run once  opencode auth login \${BASE_URL%/v1}"
`;

  return c.body(script, 200, {
    'Content-Type': 'text/x-shellscript; charset=utf-8',
    'Cache-Control': 'private, no-store',
  });
}

export async function handleOpencodePs1(c: Context): Promise<Response> {
  const models = await activeModels();
  const defaultModel = pickDefaultModel(models);
  const modelsJson = JSON.stringify(modelsMap(models), null, 2);
  const defaultBase = gatewayBase(c);

  const script = `# Morphic x opencode quickstart for Windows. Writes %USERPROFILE%\\.config\\opencode\\opencode.json.
# Usage (PowerShell):
#   $env:MORPHIC_API_KEY = "mp-..."
#   irm ${defaultBase.replace(/\/v1$/, '')}/quickstart/opencode.ps1 | iex
& {
  $ErrorActionPreference = 'Stop'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $BaseUrl = if ($env:MORPHIC_BASE_URL) { $env:MORPHIC_BASE_URL } else { '${defaultBase}' }
  $BaseUrl = $BaseUrl.TrimEnd('/')
  $ApiKey = if ($env:MORPHIC_API_KEY) { $env:MORPHIC_API_KEY } else { $env:API_KEY }

  if (-not $ApiKey) {
    Write-Host 'x MORPHIC_API_KEY is not set. Run: $env:MORPHIC_API_KEY = "mp-your-key"' -ForegroundColor Red
    return
  }
  if ($ApiKey -notmatch '^mp-[A-Za-z0-9_-]+$') {
    Write-Host 'x MORPHIC_API_KEY should look like mp-... Copy it from your Morphic dashboard (API Keys).' -ForegroundColor Red
    return
  }

  Write-Host "> Checking your key against $BaseUrl ..."
  try {
    Invoke-RestMethod -Uri "$BaseUrl/models" -Headers @{ Authorization = "Bearer $ApiKey" } | Out-Null
  } catch {
    Write-Host 'x The gateway rejected this key (or is unreachable). Check the key.' -ForegroundColor Red
    return
  }

  $ConfigRoot = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $HOME '.config' }
  $ConfigDir = Join-Path $ConfigRoot 'opencode'
  $Config = Join-Path $ConfigDir 'opencode.json'
  New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
  if (Test-Path $Config) {
    $Backup = "$Config.bak.$(Get-Date -Format yyyyMMddHHmmss)"
    Copy-Item $Config $Backup
    Write-Host "> Existing config saved to $Backup"
  }

  $Models = @'
${modelsJson}
'@ | ConvertFrom-Json

  $Body = [ordered]@{
    '$schema' = 'https://opencode.ai/config.json'
    provider = [ordered]@{
      morphic = [ordered]@{
        npm = '@ai-sdk/openai-compatible'
        name = 'Morphic AI'
        options = [ordered]@{ baseURL = $BaseUrl; apiKey = $ApiKey }
        models = $Models
      }
    }
    model = 'morphic/${defaultModel}'
  }
  [IO.File]::WriteAllText($Config, ($Body | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding $false))

  Write-Host 'OK opencode is connected to Morphic (${models.length} models).' -ForegroundColor Green
  Write-Host "  Config: $Config"
  Write-Host '  Run: opencode   then pick a model with /models'
  Write-Host "  New Morphic models: run once  opencode auth login $($BaseUrl -replace '/v1$','')/windows"
}
`;

  return c.body(script, 200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'private, no-store',
  });
}

function opencodeWellKnown(command: string[]) {
  return async (c: Context) => {
    const hasCanonicalGateway = Boolean(process.env.NEXT_PUBLIC_GATEWAY_URL?.trim());
    const cacheHeaders: Record<string, string> = hasCanonicalGateway
      ? { 'Cache-Control': 'public, max-age=60' }
      : {
          'Cache-Control': 'private, no-store',
          Vary: 'Host, X-Forwarded-Proto',
        };
    return c.json(
      {
        auth: { command, env: OPENCODE_ENV },
        config: {
          provider: {
            morphic: {
              npm: '@ai-sdk/openai-compatible',
              name: 'Morphic',
              options: { baseURL: gatewayBase(c), apiKey: `{env:${OPENCODE_ENV}}` },
              models: await readyOpencodeModels(),
            },
          },
        },
      },
      200,
      cacheHeaders,
    );
  };
}

quickstart.get('/opencode.sh', handleOpencodeBash);
quickstart.get('/opencode.ps1', handleOpencodePs1);

const wellKnown = new Hono();
wellKnown.get('/.well-known/opencode', opencodeWellKnown(POSIX_AUTH_COMMAND));
wellKnown.get('/windows/.well-known/opencode', opencodeWellKnown(POWERSHELL_AUTH_COMMAND));

export { quickstart, wellKnown };
