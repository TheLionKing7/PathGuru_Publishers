/**
 * Shared AI provider resolution — used by Command (agents, blog, CMS).
 * Book/KDP pipeline lives in TheScribe (aiPipeline.js).
 *
 * v2 — Free LLM Router (Phase 1 Command Center)
 *   - Task-class chains: reasoning / fast / local_private
 *   - $0 hard spend cap; Grok is the only credit-backed default
 *   - Missing keys are skipped; boot never throws
 *   - 402 → 6h cooldown + failover; 429 → Retry-After cooldown + failover
 *   - 404 model_not_found → 24h model quarantine
 *   - Quota/cooldown persist to cc_llm_quota_state when 0054 is applied;
 *     otherwise in-memory Maps (Render spin-down safe-degrade)
 */

const DEFAULT_PROVIDER_NAME = 'grok';
const PROVIDER_ALIASES = { xai: 'grok' };

const CHAINS = {
  reasoning:     ['grok', 'openrouter', 'gemini', 'groq', 'ollama'],
  strategy:      ['grok', 'openrouter', 'gemini', 'groq', 'ollama'],
  code:          ['grok', 'openrouter', 'gemini', 'groq', 'ollama'],
  fast:          ['gemini', 'groq', 'openrouter', 'grok', 'ollama'],
  classify:      ['gemini', 'groq', 'openrouter', 'grok', 'ollama'],
  summarize:     ['gemini', 'groq', 'openrouter', 'grok', 'ollama'],
  local_private: ['ollama', 'openrouter', 'gemini', 'groq'],
  offline:       ['ollama'],
};

/* Paid / trial-credit providers stay registered so a key already in the
   environment is visible to health checks, but they are not walked unless
   AI_ALLOW_PAID_LLM=1. Default is the $0 cap. */
const PAID_PROVIDERS = ['cerebras', 'deepseek', 'claude', 'perplexity'];

const PROVIDER_FALLBACK_CHAIN = [...CHAINS.reasoning, ...PAID_PROVIDERS];

const DEFAULT_MODELS = {
  grok: 'grok-4.7',
  openrouter: 'qwen/qwen3-8b:free',
  gemini: 'gemini-3.5-flash',
  geminiFast: 'gemini-3.5-flash-lite',
  groq: 'openai/gpt-oss-120b',
  groqFast: 'qwen/qwen3.8-27b',
  ollama: 'llama3.2',
  deepseek: 'deepseek-chat',
  cerebras: 'llama-4-scout-17b-16e-instruct',
  claude: 'claude-sonnet-4-5',
  perplexity: 'sonar-pro',
};

const DEFAULT_LIMITS = {
  grok:       { rpm: 60, rpd: 500,  tpd: 500000, tier: 'credit_default' },
  openrouter: { rpm: 20, rpd: 50,   tpd: 200000, tier: 'free' },
  gemini:     { rpm: 15, rpd: 200,  tpd: 200000, tier: 'free' },
  groq:       { rpm: 10, rpd: 100,  tpd: 200000, tier: 'free' },
  ollama:     { rpm: 30, rpd: 1000, tpd: 1000000, tier: 'free' },
};

function _normalizeProviderName(name) {
  const n = String(name || '').trim().toLowerCase();
  return PROVIDER_ALIASES[n] || n;
}

function _effectiveProviderName() {
  return _normalizeProviderName(process.env.AI_PROVIDER || DEFAULT_PROVIDER_NAME);
}

function _allowPaid() {
  return String(process.env.AI_ALLOW_PAID_LLM || '').trim() === '1';
}

function _trim(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function _buildProviderRegistry(taskClass = 'reasoning') {
  const fast = taskClass === 'fast' || taskClass === 'classify' || taskClass === 'summarize';
  const ollamaBase = _trim(process.env.OLLAMA_BASE_URL);
  return {
    grok: _trim(process.env.XAI_API_KEY) ? {
      name:    'grok',
      apiKey:  _trim(process.env.XAI_API_KEY),
      baseUrl: process.env.XAI_BASE_URL || 'https://api.x.ai/v1',
      model:   _trim(process.env.XAI_MODEL) || DEFAULT_MODELS.grok,
      tier:    'credit_default',
    } : null,
    openrouter: _trim(process.env.OPENROUTER_API_KEY) ? {
      name:    'openrouter',
      apiKey:  _trim(process.env.OPENROUTER_API_KEY),
      baseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
      model:   _trim(process.env.OPENROUTER_MODEL) || DEFAULT_MODELS.openrouter,
      tier:    'free',
    } : null,
    gemini: _trim(process.env.GEMINI_API_KEY) ? {
      name:   'gemini',
      apiKey: _trim(process.env.GEMINI_API_KEY),
      model:  _trim(process.env.GEMINI_MODEL) || (fast ? DEFAULT_MODELS.geminiFast : DEFAULT_MODELS.gemini),
      tier:   'free',
    } : null,
    groq: _trim(process.env.GROQ_API_KEY) ? {
      name:    'groq',
      apiKey:  _trim(process.env.GROQ_API_KEY),
      baseUrl: 'https://api.groq.com/openai/v1',
      model:   _trim(process.env.GROQ_MODEL) || (fast ? DEFAULT_MODELS.groqFast : DEFAULT_MODELS.groq),
      tier:    'free',
    } : null,
    /* Local Ollama is a Phase 4 PC worker. Phase 1 only registers it when
       OLLAMA_BASE_URL is set, so Render never tries to reach a missing host. */
    ollama: ollamaBase ? {
      name:    'ollama',
      apiKey:  _trim(process.env.OLLAMA_API_KEY) || 'ollama',
      baseUrl: ollamaBase.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1',
      model:   _trim(process.env.OLLAMA_MODEL) || DEFAULT_MODELS.ollama,
      tier:    'free',
    } : null,
    deepseek: _allowPaid() && _trim(process.env.DEEPSEEK_API_KEY) ? {
      name:    'deepseek',
      apiKey:  process.env.DEEPSEEK_API_KEY,
      baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
      model:   process.env.DEEPSEEK_MODEL || DEFAULT_MODELS.deepseek,
      tier:    'paid_disabled',
    } : null,
    cerebras: _allowPaid() && _trim(process.env.CEREBRAS_API_KEY) ? {
      name:    'cerebras',
      apiKey:  process.env.CEREBRAS_API_KEY,
      baseUrl: process.env.CEREBRAS_BASE_URL || 'https://api.cerebras.ai/v1',
      model:   process.env.CEREBRAS_MODEL || DEFAULT_MODELS.cerebras,
      tier:    'paid_disabled',
    } : null,
    claude: _allowPaid() && _trim(process.env.CLAUDE_API_KEY) ? {
      name:   'claude',
      apiKey: _trim(process.env.CLAUDE_API_KEY),
      model:  _trim(process.env.CLAUDE_MODEL) || DEFAULT_MODELS.claude,
      tier:   'paid_disabled',
    } : null,
    perplexity: _allowPaid() && _trim(process.env.PERPLEXITY_API_KEY) ? {
      name:    'perplexity',
      apiKey:  process.env.PERPLEXITY_API_KEY,
      baseUrl: 'https://api.perplexity.ai',
      model:   process.env.PERPLEXITY_MODEL || DEFAULT_MODELS.perplexity,
      tier:    'paid_disabled',
    } : null,
  };
}

function _resolveProviderByName(name, taskClass) {
  const providers = _buildProviderRegistry(taskClass);
  return providers[_normalizeProviderName(name)] || null;
}

/* ── Quota + cooldown store ─────────────────────────────────────────────── */

const _cooldowns = new Map(); // name -> { until, reason }
const _quota = new Map();     // name -> { rpd_used, tpd_used, window_date, model_id, ... }
const _retired = new Map();   // name -> { until, model, reason }
let _storeKind = 'memory';
let _hydratePromise = null;

function _utcDate(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function _envMs(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

function _quotaRow(name) {
  const today = _utcDate();
  let row = _quota.get(name);
  if (!row || row.window_date !== today) {
    const limits = DEFAULT_LIMITS[name] || { rpm: 10, rpd: 100, tpd: 200000, tier: 'free' };
    row = {
      provider: name,
      model_id: (_resolveProviderByName(name) || {}).model || name,
      tier: limits.tier,
      rpm_limit: limits.rpm,
      rpd_limit: limits.rpd,
      tpd_limit: limits.tpd,
      rpd_used: 0,
      tpd_used: 0,
      window_date: today,
      cooldown_until: null,
      cooldown_reason: null,
      consecutive_fails: 0,
      hard_spend_cap_mills: 0,
    };
    _quota.set(name, row);
  }
  return row;
}

function _missingRelation(error) {
  const msg = String(error?.message || error || '');
  return /does not exist|schema cache|Could not find the table/i.test(msg);
}

async function _db() {
  try {
    const { getSupabase } = await import('./supabaseClient.js');
    return getSupabase();
  } catch {
    return null;
  }
}

async function _hydrateFromDb() {
  const db = await _db();
  if (!db) { _storeKind = 'memory'; return; }
  try {
    const { data, error } = await db.from('cc_llm_quota_state').select('*');
    if (error) {
      if (_missingRelation(error)) { _storeKind = 'memory'; return; }
      console.warn('[AI] quota hydrate failed:', error.message);
      _storeKind = 'memory';
      return;
    }
    _storeKind = 'supabase';
    const today = _utcDate();
    for (const row of data || []) {
      const copy = { ...row };
      if (copy.window_date !== today) {
        copy.rpd_used = 0;
        copy.tpd_used = 0;
        copy.window_date = today;
      }
      _quota.set(copy.provider, copy);
      if (copy.cooldown_until && Date.parse(copy.cooldown_until) > Date.now()) {
        _cooldowns.set(copy.provider, { until: Date.parse(copy.cooldown_until), reason: copy.cooldown_reason || 'persisted' });
      }
    }
  } catch (e) {
    _storeKind = 'memory';
    console.warn('[AI] quota store unavailable, using memory:', e.message);
  }
}

function _ensureHydrated() {
  if (!_hydratePromise) _hydratePromise = _hydrateFromDb().catch(() => { _storeKind = 'memory'; });
  return _hydratePromise;
}

async function _persistProvider(name) {
  const row = _quotaRow(name);
  const cd = _cooldowns.get(name);
  row.cooldown_until = cd && cd.until > Date.now() ? new Date(cd.until).toISOString() : null;
  row.cooldown_reason = cd && cd.until > Date.now() ? cd.reason : null;
  row.updated_at = new Date().toISOString();
  if (_storeKind !== 'supabase') return;
  const db = await _db();
  if (!db) return;
  try {
    const { error } = await db.from('cc_llm_quota_state').upsert({
      provider: name,
      model_id: row.model_id,
      tier: row.tier || 'free',
      rpm_limit: row.rpm_limit,
      rpd_limit: row.rpd_limit,
      tpd_limit: row.tpd_limit,
      rpd_used: row.rpd_used,
      tpd_used: row.tpd_used,
      window_date: row.window_date,
      cooldown_until: row.cooldown_until,
      cooldown_reason: row.cooldown_reason,
      consecutive_fails: row.consecutive_fails || 0,
      hard_spend_cap_mills: 0,
      updated_at: row.updated_at,
    });
    if (error && _missingRelation(error)) _storeKind = 'memory';
  } catch {
    _storeKind = 'memory';
  }
}

function _cooldownUntil(name) {
  const retired = _retired.get(name);
  if (retired && retired.until > Date.now()) return retired.until;
  if (retired) _retired.delete(name);
  const c = _cooldowns.get(name);
  if (!c) return 0;
  if (c.until <= Date.now()) { _cooldowns.delete(name); return 0; }
  return c.until;
}

function _isCoolingDown(name) { return _cooldownUntil(name) > 0; }

function _quotaExhausted(name) {
  const row = _quotaRow(name);
  return row.rpd_used >= row.rpd_limit || row.tpd_used >= row.tpd_limit;
}

function _startCooldown(name, ms, reason) {
  if (!(ms > 0)) return;
  _cooldowns.set(name, { until: Date.now() + ms, reason });
  const row = _quotaRow(name);
  row.consecutive_fails = (row.consecutive_fails || 0) + 1;
  console.warn(`[AI] ${name} resting for ${Math.round(ms / 1000)}s — ${reason}`);
  _persistProvider(name).catch(() => {});
}

function _quarantineModel(name, model, reason) {
  const ms = _envMs('AI_MODEL_QUARANTINE_MS', 24 * 60 * 60 * 1000);
  _retired.set(name, { until: Date.now() + ms, model, reason });
  _startCooldown(name, ms, reason);
}

function _noteSuccess(name, tokens = 0) {
  const row = _quotaRow(name);
  row.rpd_used += 1;
  row.tpd_used += Math.max(0, Number(tokens) || 0);
  row.consecutive_fails = 0;
  _cooldowns.delete(name);
  _persistProvider(name).catch(() => {});
}

function _noteRateLimit(name) {
  const row = _quotaRow(name);
  row.rpd_used += 1;
  _persistProvider(name).catch(() => {});
}

/** True while a provider is resting after a 402/429/404. */
export function isProviderResting(name) { return _isCoolingDown(_normalizeProviderName(name)); }

/** Current cooldowns, for diagnostics: [{ name, secondsLeft, reason }] */
export function getProviderCooldowns() {
  const names = new Set([..._cooldowns.keys(), ..._retired.keys()]);
  return [...names]
    .filter(_isCoolingDown)
    .map(name => ({
      name,
      secondsLeft: Math.ceil((_cooldownUntil(name) - Date.now()) / 1000),
      reason: (_retired.get(name) || _cooldowns.get(name) || {}).reason,
    }));
}

export function getRetiredModels() {
  return [..._retired.entries()]
    .filter(([, v]) => v.until > Date.now())
    .map(([name, v]) => ({ name, model: v.model, secondsLeft: Math.ceil((v.until - Date.now()) / 1000), reason: v.reason }));
}

/** Test hook. */
export function _resetProviderState() {
  _cooldowns.clear();
  _quota.clear();
  _retired.clear();
  _storeKind = 'memory';
  _hydratePromise = Promise.resolve();
}

export function _quotaStoreKind() { return _storeKind; }

function _chainFor(taskClass, firstName) {
  const klass = CHAINS[taskClass] ? taskClass : 'reasoning';
  const names = [];
  const paid = _allowPaid() ? PAID_PROVIDERS : [];
  for (const n of [firstName, _effectiveProviderName(), ...CHAINS[klass], ...paid]) {
    const nn = _normalizeProviderName(n);
    if (nn && !names.includes(nn)) names.push(nn);
  }
  return names;
}

function _healthyProvider(name, taskClass) {
  if (_isCoolingDown(name) || _quotaExhausted(name)) return null;
  return _resolveProviderByName(name, taskClass);
}

export function resolveProvider(overrideName, options = {}) {
  const taskClass = options.taskClass || options.task_class || 'reasoning';
  const requested = _normalizeProviderName(overrideName || _effectiveProviderName());
  const direct = _healthyProvider(requested, taskClass);
  if (direct) return direct;
  for (const name of _chainFor(taskClass, requested)) {
    if (name === requested) continue;
    const p = _healthyProvider(name, taskClass);
    if (p) return p;
  }
  /* Everything resting: try the requested configured provider rather than nothing. */
  const fallbackDirect = _resolveProviderByName(requested, taskClass);
  if (fallbackDirect) return fallbackDirect;
  for (const name of _chainFor(taskClass)) {
    const p = _resolveProviderByName(name, taskClass);
    if (p) return p;
  }
  return _resolveProviderByName('gemini', taskClass);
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

function _isModelMissing(err) {
  if (err?.status === 404) return true;
  return /model_not_found|model not found|does not exist/i.test(String(err?.message || ''));
}

/**
 * Call a provider and, unless options.fallback === false, walk the fallback chain
 * until one answers. Options:
 *   json        – ask for JSON (default true)
 *   fallback    – walk the chain on failure (default true; health checks pass false)
 *   retries     – 429 retries per provider (default AI_RATE_LIMIT_RETRIES or 2)
 *   taskClass   – reasoning | fast | classify | summarize | local_private | offline
 */
export async function callAiProvider(provider, prompt, systemHint, options = {}) {
  await _ensureHydrated();
  const { json = true } = options;
  const fallback = options.fallback !== false;
  const retries = options.retries ?? _envMs('AI_RATE_LIMIT_RETRIES', 2);
  const taskClass = options.taskClass || options.task_class || 'reasoning';

  if (!provider) throw new AiProviderError('no AI provider configured', { status: 503 });

  const attempts = [];
  if (!fallback || !_isCoolingDown(provider.name)) attempts.push(provider);
  else console.warn(`[AI] ${provider.name} is resting (${(_cooldowns.get(provider.name) || _retired.get(provider.name) || {}).reason}) — skipping to fallback`);
  if (fallback) {
    for (const name of _chainFor(taskClass, provider.name)) {
      if (attempts.some(p => p.name === name) || name === provider.name) continue;
      if (_isCoolingDown(name) || _quotaExhausted(name)) continue;
      const p = _resolveProviderByName(name, taskClass);
      if (p) attempts.push(p);
    }
  }
  if (!attempts.length) attempts.push(provider);

  let lastErr;
  for (let i = 0; i < attempts.length; i++) {
    const p = attempts[i];
    const started = Date.now();
    try {
      const text = await _callWithBackoff(p, prompt, systemHint, json, retries);
      const via = p.name === provider.name ? '' : ` (fallback for ${provider.name})`;
      _noteSuccess(p.name, Math.ceil(String(text || '').length / 4));
      console.log(`[AI] served by ${p.name} (${p.model}) in ${Date.now() - started}ms${via}`);
      return text;
    } catch (err) {
      lastErr = err;
      const status = err.status;
      if (status === 402) {
        _startCooldown(p.name, _envMs('AI_CREDIT_COOLDOWN_MS', 6 * 60 * 60 * 1000), 'out of credit (402) — fail over, $0 cap');
      } else if (status === 429) {
        _noteRateLimit(p.name);
        const retryMs = err.retryAfterMs != null ? err.retryAfterMs : _envMs('AI_RATE_LIMIT_COOLDOWN_MS', 60 * 1000);
        const clamped = Math.min(300 * 1000, Math.max(60 * 1000, retryMs || 60 * 1000));
        _startCooldown(p.name, clamped, 'rate-limited (429) after retries');
      } else if (_isModelMissing(err)) {
        _quarantineModel(p.name, p.model, `model retired (404): ${p.model}`);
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
  if (/non-reasoning/i.test(model)) return {};
  const e = (process.env.XAI_REASONING_EFFORT || 'low').trim().toLowerCase();
  return e && e !== 'default' ? { reasoning_effort: e } : {};
}

async function callOpenAiCompatible(provider, prompt, systemHint, json = true) {
  const sendJsonFormat = json && provider.name !== 'deepseek' && provider.name !== 'ollama';
  const defaultSystem = json
    ? 'You are a senior nonfiction editor. Return strict JSON only.'
    : 'You are a helpful, professional assistant. Respond naturally in plain text.';
  let systemMsg = systemHint || defaultSystem;

  if (sendJsonFormat && !systemMsg.includes('json') && !prompt.includes('json')) {
    systemMsg = `${systemMsg}\nRespond with a single valid json object — no markdown fences, no commentary.`;
  }

  const headers = {
    'content-type':  'application/json',
    Authorization:   `Bearer ${provider.apiKey}`,
  };
  if (provider.name === 'openrouter') {
    headers['HTTP-Referer'] = process.env.PATHGURU_PUBLIC_URL || 'https://pathguru-publishers.onrender.com';
    headers['X-Title'] = 'GuruCMS';
  }

  const response = await fetch(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers,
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

const HEALTH_PROMPT = 'Reply with the single word: ok';

export async function checkProviders() {
  await _ensureHydrated();
  const registry = _buildProviderRegistry();
  const names = PROVIDER_FALLBACK_CHAIN;
  const results = [];

  for (const name of names) {
    const provider = registry[name] || (
      /* Health still reports paid keys as present-but-disabled rather than absent. */
      PAID_PROVIDERS.includes(name) && _trim(process.env[`${name === 'claude' ? 'CLAUDE' : name.toUpperCase()}_API_KEY`])
        ? { name, model: DEFAULT_MODELS[name], disabled: true }
        : null
    );
    if (!provider) { results.push({ name, status: 'absent', model: null, detail: name === 'ollama' ? 'OLLAMA_BASE_URL not set' : 'no API key set' }); continue; }
    if (provider.disabled) { results.push({ name, status: 'disabled', model: provider.model, detail: 'paid provider disabled ($0 cap)' }); continue; }

    const started = Date.now();
    try {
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

/** Cheap router snapshot — no live model calls. Never throws. */
export async function getRouterHealth({ taskClass = 'reasoning' } = {}) {
  try {
    await _ensureHydrated();
    const registry = _buildProviderRegistry(taskClass);
    const chain = _chainFor(taskClass).filter((name) => registry[name] || PAID_PROVIDERS.includes(name));
    const providers = PROVIDER_FALLBACK_CHAIN.map((name) => {
      const configured = Boolean(registry[name]);
      const row = _quota.get(name) || (configured ? _quotaRow(name) : null);
      const resting = _isCoolingDown(name);
      return {
        name,
        configured,
        resting,
        model: registry[name]?.model || row?.model_id || null,
        tier: registry[name]?.tier || (PAID_PROVIDERS.includes(name) ? 'paid_disabled' : null),
        rpd_used: row?.rpd_used ?? 0,
        rpd_limit: row?.rpd_limit ?? DEFAULT_LIMITS[name]?.rpd ?? null,
        rpd_remaining: row ? Math.max(0, (row.rpd_limit || 0) - (row.rpd_used || 0)) : null,
        cooldown_reason: resting ? ((_retired.get(name) || _cooldowns.get(name) || {}).reason || null) : null,
      };
    });
    const active = providers.filter((p) => p.configured && !p.resting);
    return {
      ok: true,
      store: _storeKind,
      spend_cap_mills: 0,
      task_class: taskClass,
      chain: _chainFor(taskClass).filter((n) => registry[n]),
      active: active.map((p) => p.name),
      resting: providers.filter((p) => p.resting).map((p) => p.name),
      retired: getRetiredModels(),
      all_resting: active.length === 0 && providers.some((p) => p.configured),
      providers,
    };
  } catch (e) {
    return { ok: false, store: 'memory', error: e.message, providers: [], chain: [], all_resting: false };
  }
}

/** One line per provider, for the boot log. Never throws. */
export async function logProviderHealth() {
  try {
    const { results, ok } = await checkProviders();
    for (const r of results) {
      if (r.status === 'ok')      console.log(`[AI] ${r.name.padEnd(10)} OK      ${r.model} (${r.ms}ms)`);
      else if (r.status === 'absent') console.log(`[AI] ${r.name.padEnd(10)} absent  ${r.detail}`);
      else if (r.status === 'disabled') console.log(`[AI] ${r.name.padEnd(10)} disabled ${r.detail}`);
      else                        console.error(`[AI] ${r.name.padEnd(10)} FAILED  ${r.model} — ${r.detail}`);
    }
    if (!ok.length) console.error('[AI] NO WORKING PROVIDER — every configured provider failed. Agents cannot generate.');
    else console.log(`[AI] working providers: ${ok.join(', ')}`);
  } catch (e) {
    console.error(`[AI] provider health check errored: ${e.message}`);
  }
}
