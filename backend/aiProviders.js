/**
 * Shared AI provider resolution — used by Command (agents, blog, CMS).
 * Book/KDP pipeline lives in TheScribe (aiPipeline.js).
 */

/* Firm default: Grok (xAI) primary, then the fallback chain in order.

   History: DeepSeek was primary until its account ran out of credit (HTTP 402)
   and Groq's free tier started returning 429s. xAI Grok is now the default.
   Set AI_PROVIDER to any name below (grok | deepseek | groq | cerebras | gemini |
   claude | perplexity) to pin a different primary; "xai" is accepted as an alias
   of "grok".

   Chain order: Grok first, then the free-tier OpenAI-compatible providers
   (groq, cerebras), Gemini (different API shape, native JSON), then DeepSeek,
   and finally the metered Claude and Perplexity. A provider with no API key in
   the environment is skipped, so the chain degrades rather than breaks.

   Failure handling (see callAiProvider):
   - 429 → retry the SAME provider with exponential backoff (honours
     Retry-After), then move down the chain and rest the provider briefly.
   - 402 (out of credit) → never retried; the provider is skipped for
     AI_CREDIT_COOLDOWN_MS (default 30 min) so we don't burn a request on a
     dead account every call.
   - any other error → move down the chain.
   Every call logs which provider served it. */
const DEFAULT_PROVIDER_NAME = 'grok';
const PROVIDER_FALLBACK_CHAIN = ['grok', 'groq', 'cerebras', 'gemini', 'deepseek', 'claude', 'perplexity'];
const PROVIDER_ALIASES = { xai: 'grok' };

function _normalizeProviderName(name) {
  const n = String(name || '').trim().toLowerCase();
  return PROVIDER_ALIASES[n] || n;
}

function _effectiveProviderName() {
  return _normalizeProviderName(process.env.AI_PROVIDER || DEFAULT_PROVIDER_NAME);
}

function _buildProviderRegistry() {
  return {
    /* xAI Grok — OpenAI-compatible chat completions at https://api.x.ai/v1.
       grok-4.7 is xAI's current flagship general model (docs.x.ai/developers/models,
       checked Nov 2026). Do not hard-code: set XAI_MODEL to move to another id
       (e.g. grok-4.3 for cheaper, or the "grok-4.7-latest" alias). GET
       https://api.x.ai/v1/models lists what a given key can use. */
    grok: process.env.XAI_API_KEY ? {
      name:    'grok',
      apiKey:  process.env.XAI_API_KEY.trim(),
      baseUrl: process.env.XAI_BASE_URL || 'https://api.x.ai/v1',
      model:   (process.env.XAI_MODEL || 'grok-4.7').trim(),
    } : null,
    deepseek: process.env.DEEPSEEK_API_KEY ? {
      name:    'deepseek',
      apiKey:  process.env.DEEPSEEK_API_KEY,
      baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
      model:   process.env.DEEPSEEK_MODEL || 'deepseek-chat',
    } : null,
    /* Groq decommissioned llama-3.3-70b-versatile for free and developer-tier
       accounts on 16 August 2026 — it returns 404 model_not_found, which
       surfaced here as "Blog publish failed after approval". The model was
       withdrawn under us; nothing in this codebase changed.
       A hard-coded model name is a dependency on someone else's roadmap. When
       this one is retired in turn, the symptom will again be a 404 naming the
       model, and the fix is again here plus GROQ_MODEL in render.yaml. */
    groq: process.env.GROQ_API_KEY ? {
      name:    'groq',
      apiKey:  process.env.GROQ_API_KEY,
      baseUrl: 'https://api.groq.com/openai/v1',
      model:   process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
    } : null,
    cerebras: process.env.CEREBRAS_API_KEY ? {
      name:    'cerebras',
      apiKey:  process.env.CEREBRAS_API_KEY,
      baseUrl: process.env.CEREBRAS_BASE_URL || 'https://api.cerebras.ai/v1',
      model:   process.env.CEREBRAS_MODEL || 'llama-4-scout-17b-16e-instruct',
    } : null,
    claude: process.env.CLAUDE_API_KEY ? {
      name:   'claude',
      apiKey: (process.env.CLAUDE_API_KEY || '').trim(),
      model:  (process.env.CLAUDE_MODEL || 'claude-sonnet-4-5').trim(),
    } : null,
    perplexity: process.env.PERPLEXITY_API_KEY ? {
      name:    'perplexity',
      apiKey:  process.env.PERPLEXITY_API_KEY,
      baseUrl: 'https://api.perplexity.ai',
      model:   process.env.PERPLEXITY_MODEL || 'sonar-pro',
    } : null,
    /* gemini-2.5-flash still resolves, but it is a generation behind and its
       line has been under deprecation discussion. Defaulting to a current
       stable model instead — same lesson as the Groq entry above. */
    gemini: process.env.GEMINI_API_KEY ? {
      name:   'gemini',
      apiKey: process.env.GEMINI_API_KEY,
      model:  process.env.GEMINI_MODEL || 'gemini-3.5-flash',
    } : null,
  };
}

function _resolveProviderByName(name) {
  const providers = _buildProviderRegistry();
  return providers[_normalizeProviderName(name)] || null;
}

/* ── Provider cooldowns ─────────────────────────────────────────────────────
   Module-level, in-memory (resets on restart, which is fine: a restart is also
   the moment a top-up is likely to have happened). */
const _cooldowns = new Map(); // name -> { until, reason }

function _envMs(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

function _cooldownUntil(name) {
  const c = _cooldowns.get(name);
  if (!c) return 0;
  if (c.until <= Date.now()) { _cooldowns.delete(name); return 0; }
  return c.until;
}

function _isCoolingDown(name) { return _cooldownUntil(name) > 0; }

function _startCooldown(name, ms, reason) {
  if (!(ms > 0)) return;
  _cooldowns.set(name, { until: Date.now() + ms, reason });
  console.warn(`[AI] ${name} resting for ${Math.round(ms / 1000)}s — ${reason}`);
}

/** True while a provider is resting after a 402/429. */
export function isProviderResting(name) { return _isCoolingDown(_normalizeProviderName(name)); }

/** Current cooldowns, for diagnostics: [{ name, secondsLeft, reason }] */
export function getProviderCooldowns() {
  return [..._cooldowns.keys()]
    .filter(_isCoolingDown)
    .map(name => ({ name, secondsLeft: Math.ceil((_cooldowns.get(name).until - Date.now()) / 1000), reason: _cooldowns.get(name).reason }));
}

/** Test hook. */
export function _resetProviderState() { _cooldowns.clear(); }

/** Ordered, de-duplicated provider names to try: explicit AI_PROVIDER first, then the chain. */
function _chainNames(firstName) {
  const names = [];
  for (const n of [firstName, _effectiveProviderName(), ...PROVIDER_FALLBACK_CHAIN]) {
    const nn = _normalizeProviderName(n);
    if (nn && !names.includes(nn)) names.push(nn);
  }
  return names;
}

function _resolveFallbackProvider(excludeName) {
  for (const name of _chainNames()) {
    if (name === excludeName) continue;
    if (_isCoolingDown(name)) continue;
    const p = _resolveProviderByName(name);
    if (p) return p;
  }
  return null;
}

export function resolveProvider(overrideName) {
  const requested = _normalizeProviderName(overrideName || _effectiveProviderName());
  const direct = _resolveProviderByName(requested);
  if (direct && !_isCoolingDown(direct.name)) return direct;
  /* Requested provider absent or resting (e.g. out of credit): next healthy one. */
  for (const name of _chainNames(requested)) {
    if (name === requested) continue;
    if (_isCoolingDown(name)) continue;
    const p = _resolveProviderByName(name);
    if (p) return p;
  }
  /* Everything is resting: better to try the requested one than to return nothing. */
  if (direct) return direct;
  for (const name of PROVIDER_FALLBACK_CHAIN) {
    const p = _resolveProviderByName(name);
    if (p) return p;
  }
  return _resolveProviderByName('gemini');
}

export function resolveResearchProvider() {
  return resolveProvider('perplexity') || resolveProvider('groq') || resolveProvider();
}

export function resolveEditorialProvider() {
  return resolveProvider();
}

/** Error carrying the HTTP status so callers can tell 402/429 from the rest. */
export class AiProviderError extends Error {
  constructor(message, { status = null, provider = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'AiProviderError';
    this.status = status;
    this.provider = provider;
    this.retryAfterMs = retryAfterMs;
  }
}

function _parseRetryAfter(response) {
  const raw = response?.headers?.get?.('retry-after');
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

async function _failFromResponse(label, provider, response) {
  const errorText = await response.text();
  return new AiProviderError(`${label} generation failed with ${response.status}: ${errorText.slice(0, 240)}`, {
    status: response.status,
    provider: provider.name,
    retryAfterMs: _parseRetryAfter(response),
  });
}

const _sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function _dispatch(provider, prompt, systemHint, json) {
  if (provider.name === 'gemini') return callGemini(prompt, provider.model, systemHint, json);
  if (provider.name === 'claude') return callClaude(provider, prompt, systemHint);
  return callOpenAiCompatible(provider, prompt, systemHint, json);
}

/** One provider, with 429 backoff. 402 and other errors throw straight out. */
async function _callWithBackoff(provider, prompt, systemHint, json, maxRetries) {
  const baseMs = _envMs('AI_RETRY_BASE_MS', 2000);
  const capMs  = _envMs('AI_RETRY_MAX_MS', 30000);
  for (let attempt = 0; ; attempt++) {
    try {
      return await _dispatch(provider, prompt, systemHint, json);
    } catch (err) {
      if (err.status !== 429 || attempt >= maxRetries) throw err;
      const backoff = Math.min(capMs, baseMs * 2 ** attempt);
      const wait = Math.min(capMs, Math.max(err.retryAfterMs ?? 0, backoff)) + Math.floor(Math.random() * Math.min(500, baseMs));
      console.warn(`[AI] ${provider.name} rate-limited (429), retry ${attempt + 1}/${maxRetries} in ${Math.round(wait / 100) / 10}s`);
      await _sleep(wait);
    }
  }
}

/**
 * Call a provider and, unless options.fallback === false, walk the fallback chain
 * until one answers. Options:
 *   json        – ask for JSON (default true)
 *   fallback    – walk the chain on failure (default true; health checks pass false)
 *   retries     – 429 retries per provider (default AI_RATE_LIMIT_RETRIES or 2)
 * With fallback:false the named provider is always tried (cooldowns are ignored),
 * so health checks report the truth rather than a skip.
 */
export async function callAiProvider(provider, prompt, systemHint, options = {}) {
  const { json = true } = options;
  const fallback = options.fallback !== false;
  const retries = options.retries ?? _envMs('AI_RATE_LIMIT_RETRIES', 2);

  const attempts = [];
  if (!fallback || !_isCoolingDown(provider.name)) attempts.push(provider);
  else console.warn(`[AI] ${provider.name} is resting (${_cooldowns.get(provider.name).reason}) — skipping to fallback`);
  if (fallback) {
    for (const name of _chainNames()) {
      if (attempts.some(p => p.name === name) || name === provider.name) continue;
      if (_isCoolingDown(name)) continue;
      const p = _resolveProviderByName(name);
      if (p) attempts.push(p);
    }
  }
  /* Everything resting and nothing else configured: try the requested one anyway. */
  if (!attempts.length) attempts.push(provider);

  let lastErr;
  for (let i = 0; i < attempts.length; i++) {
    const p = attempts[i];
    const started = Date.now();
    try {
      const text = await _callWithBackoff(p, prompt, systemHint, json, retries);
      const via = p.name === provider.name ? '' : ` (fallback for ${provider.name})`;
      _cooldowns.delete(p.name); // it answered, so any earlier cooldown is over
      console.log(`[AI] served by ${p.name} (${p.model}) in ${Date.now() - started}ms${via}`);
      return text;
    } catch (err) {
      lastErr = err;
      const status = err.status;
      if (status === 402) {
        _startCooldown(p.name, _envMs('AI_CREDIT_COOLDOWN_MS', 30 * 60 * 1000), 'out of credit (402) — top up the account');
      } else if (status === 429) {
        _startCooldown(p.name, _envMs('AI_RATE_LIMIT_COOLDOWN_MS', 60 * 1000), 'rate-limited (429) after retries');
      }
      const next = attempts[i + 1];
      console.warn(`[AI] ${p.name} (${p.model}) failed${status ? ` [${status}]` : ''}: ${String(err.message).slice(0, 100)}${next ? ` — falling back to ${next.name}` : ' — no providers left'}`);
    }
  }
  throw lastErr;
}

async function callGemini(prompt, model, systemHint, json = true) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const systemInstruction = systemHint ? { parts: [{ text: systemHint }] } : undefined;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: json ? 0.72 : 0.82,
      ...(json ? { responseMimeType: 'application/json' } : { responseMimeType: 'text/plain' }),
      maxOutputTokens: json ? Number(process.env.AI_MAX_TOKENS || 65536) : 1024,
    },
  };
  if (systemInstruction) body.system_instruction = systemInstruction;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw await _failFromResponse('Gemini', { name: 'gemini' }, response);
  }
  const payload = await response.json();
  const text = payload.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('').trim();
  if (!text) throw new Error('Gemini returned an empty response.');
  return text;
}

async function callClaude(provider, prompt, systemHint) {
  const system = systemHint || 'You are an expert content writer. Return strict, valid JSON only — no markdown fences, no commentary.';
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type':      'application/json',
      'x-api-key':         provider.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model:      provider.model,
      max_tokens: Number(process.env.AI_MAX_TOKENS || 32000),
      system,
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!response.ok) {
    throw await _failFromResponse('Claude', { name: 'claude' }, response);
  }
  const payload = await response.json();
  const text = payload.content?.[0]?.text?.trim();
  if (!text) throw new Error('Claude returned an empty response.');
  return text;
}

function _grokReasoning(model = '') {
  if (/non-reasoning/i.test(model)) return {}; // those ids reject reasoning_effort
  const e = (process.env.XAI_REASONING_EFFORT || 'low').trim().toLowerCase();
  return e && e !== 'default' ? { reasoning_effort: e } : {};
}

async function callOpenAiCompatible(provider, prompt, systemHint, json = true) {
  const sendJsonFormat = json && provider.name !== 'deepseek';
  const defaultSystem = json
    ? 'You are a senior nonfiction editor. Return strict JSON only.'
    : 'You are a helpful, professional assistant. Respond naturally in plain text.';
  let systemMsg = systemHint || defaultSystem;

  // Groq (and other OpenAI-compatible providers) rejects json_object mode with a
  // 400 unless a message contains the literal word "json". Callers pass their own
  // persona system hints that never mention it, so guarantee it here — using the
  // lowercase word, since the provider check is on the literal string.
  if (sendJsonFormat && !systemMsg.includes('json') && !prompt.includes('json')) {
    systemMsg = `${systemMsg}\nRespond with a single valid json object — no markdown fences, no commentary.`;
  }

  const response = await fetch(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type':  'application/json',
      Authorization:   `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify({
      model: provider.model,
      messages: [
        { role: 'system', content: systemMsg },
        { role: 'user',   content: prompt },
      ],
      stream: false,
      temperature: json ? 0.78 : 0.82,
      max_tokens: json ? Number(process.env.AI_MAX_TOKENS || 32000) : 1024,
      ...(sendJsonFormat ? { response_format: { type: 'json_object' } } : {}),
      /* grok-4.7 reasons at "high" by default, which is slow and burns the small
         max_tokens used for chat/health calls (reasoning tokens count against
         it). Default to "low"; raise via XAI_REASONING_EFFORT (low|medium|high|xhigh)
         or set it to "default" to leave it to xAI. */
      ...(provider.name === 'grok' ? _grokReasoning(provider.model) : {}),
    }),
  });
  if (!response.ok) {
    throw await _failFromResponse(provider.name, provider, response);
  }
  const payload = await response.json();
  const text = payload.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error(`${provider.name} returned an empty response.`);
  return text;
}

/* ══════════════════════════════════════════════════════════════════════════
   PROVIDER HEALTH CHECK

   Every AI failure this estate has had was a provider problem wearing a
   different costume: Groq retiring a model under us surfaced as "Blog publish
   failed after approval"; a dead Tavily key surfaced as six weeks of two-word
   research briefs. In both cases the key or the model was wrong for days and
   nothing said so, because the fallback chain quietly moved on and the symptom
   appeared somewhere else entirely.

   This sends one trivial prompt to each CONFIGURED provider and reports what
   came back. It never throws — a provider that fails is a result, not an error.
   Providers with no key are reported as 'absent', which is a normal state, not
   a fault.
   ══════════════════════════════════════════════════════════════════════════ */

const HEALTH_PROMPT = 'Reply with the single word: ok';

export async function checkProviders() {
  const registry = _buildProviderRegistry();
  const names = PROVIDER_FALLBACK_CHAIN;
  const results = [];

  for (const name of names) {
    const provider = registry[name];
    if (!provider) { results.push({ name, status: 'absent', model: null, detail: 'no API key set' }); continue; }

    const started = Date.now();
    try {
      /* fallback:false is essential — with the chain enabled a broken provider
         would be silently answered by a working one and reported healthy. */
      const text = await callAiProvider(provider, HEALTH_PROMPT, 'You are a health check.', { json: false, fallback: false, retries: 0 });
      results.push({
        name, status: 'ok', model: provider.model,
        ms: Date.now() - started,
        detail: String(text || '').slice(0, 40),
      });
    } catch (e) {
      results.push({
        name, status: 'failed', model: provider.model,
        ms: Date.now() - started,
        detail: String(e.message || e).slice(0, 200),
      });
    }
  }

  const ok      = results.filter(r => r.status === 'ok').map(r => r.name);
  const failed  = results.filter(r => r.status === 'failed');
  const absent  = results.filter(r => r.status === 'absent').map(r => r.name);
  return { results, ok, failed, absent, healthy: ok.length > 0 };
}

/** One line per provider, for the boot log. Never throws. */
export async function logProviderHealth() {
  try {
    const { results, ok } = await checkProviders();
    for (const r of results) {
      if (r.status === 'ok')      console.log(`[AI] ${r.name.padEnd(10)} OK      ${r.model} (${r.ms}ms)`);
      else if (r.status === 'absent') console.log(`[AI] ${r.name.padEnd(10)} absent  no API key set`);
      else                        console.error(`[AI] ${r.name.padEnd(10)} FAILED  ${r.model} — ${r.detail}`);
    }
    if (!ok.length) console.error('[AI] NO WORKING PROVIDER — every configured provider failed. Agents cannot generate.');
    else console.log(`[AI] working providers: ${ok.join(', ')}`);
  } catch (e) {
    console.error(`[AI] provider health check errored: ${e.message}`);
  }
}
