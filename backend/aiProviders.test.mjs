/**
 * Run:  node backend/aiProviders.test.mjs
 *
 * Free LLM router v2: Grok primary, keyless providers skipped, 429 backoff,
 * 402 cooldown + failover, OpenRouter/Gemini/Groq chain, Ollama gated on
 * OLLAMA_BASE_URL, paid providers off unless AI_ALLOW_PAID_LLM=1.
 * fetch is stubbed — no network, no real keys.
 */
const KEYS = ['XAI_API_KEY','XAI_MODEL','XAI_REASONING_EFFORT','DEEPSEEK_API_KEY','GROQ_API_KEY','CEREBRAS_API_KEY',
  'GEMINI_API_KEY','CLAUDE_API_KEY','PERPLEXITY_API_KEY','OPENROUTER_API_KEY','OPENROUTER_MODEL',
  'OLLAMA_BASE_URL','OLLAMA_MODEL','AI_PROVIDER','AI_ALLOW_PAID_LLM'];
for (const k of KEYS) delete process.env[k];
process.env.AI_RETRY_BASE_MS = '1';
process.env.AI_RETRY_MAX_MS = '5';

const ai = await import('./aiProviders.js');
const realFetch = globalThis.fetch;
const realLog = console.log, realWarn = console.warn;
let logs = [];
console.log = (...a) => logs.push(a.join(' '));
console.warn = (...a) => logs.push(a.join(' '));

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? pass++ : fail++; realLog(`  ${cond ? 'PASS' : 'FAIL'} ${name}`); };

const ok = (text = 'hi') => new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200 });
const geminiOk = (text = 'hi') => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
const err = (status, headers = {}, body = '{"error":"x"}') => new Response(body, { status, headers });

let calls;
function stub(script) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    const host = new URL(url).host;
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ host, url, body, auth: init?.headers?.Authorization });
    const q = script[host] || [() => err(500)];
    const n = calls.filter(c => c.host === host).length - 1;
    return q[Math.min(n, q.length - 1)]();
  };
}
function reset(env = {}) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  ai._resetProviderState();
  logs = [];
}

console.log = realLog; realLog('— registry & primary —'); console.log = (...a) => logs.push(a.join(' '));
reset({ XAI_API_KEY: 'x', GROQ_API_KEY: 'g', DEEPSEEK_API_KEY: 'd' });
let p = ai.resolveProvider();
t('Grok is the default primary when XAI_API_KEY is set', p.name === 'grok');
t('default model is grok-4.7', p.model === 'grok-4.7');
t('baseUrl is api.x.ai/v1', p.baseUrl === 'https://api.x.ai/v1');
reset({ XAI_API_KEY: 'x', XAI_MODEL: 'grok-4.3' });
t('XAI_MODEL overrides the model', ai.resolveProvider().model === 'grok-4.3');
reset({ GROQ_API_KEY: 'g', DEEPSEEK_API_KEY: 'd' });
t('no XAI key → skips grok, falls to next free provider (groq)', ai.resolveProvider().name === 'groq');
reset({ XAI_API_KEY: 'x', GROQ_API_KEY: 'g', AI_PROVIDER: 'groq' });
t('AI_PROVIDER pins a different primary', ai.resolveProvider().name === 'groq');
reset({ XAI_API_KEY: 'x', AI_PROVIDER: 'xai' });
t('"xai" is an alias for grok', ai.resolveProvider().name === 'grok');
reset({ XAI_API_KEY: 'x', AI_PROVIDER: 'deepseek' });
t('AI_PROVIDER naming a paid/disabled provider falls back to grok', ai.resolveProvider().name === 'grok');
reset({ OPENROUTER_API_KEY: 'or' });
t('OpenRouter registers when its key is set', ai.resolveProvider().name === 'openrouter');
reset({ GEMINI_API_KEY: 'gm' });
t('Gemini registers when its key is set', ai.resolveProvider('gemini').name === 'gemini');
reset({});
t('no keys at all → resolveProvider does not throw', ai.resolveProvider() == null || typeof ai.resolveProvider() === 'object');
reset({ OLLAMA_BASE_URL: 'http://127.0.0.1:11434' });
t('Ollama registers only when OLLAMA_BASE_URL is set', ai.resolveProvider('ollama')?.name === 'ollama');
reset({});
t('Ollama stays disabled without OLLAMA_BASE_URL', ai.resolveProvider('ollama') == null || ai.resolveProvider('ollama')?.name !== 'ollama');

console.log = realLog; realLog('— request shape —'); console.log = (...a) => logs.push(a.join(' '));
reset({ XAI_API_KEY: 'xk' });
stub({ 'api.x.ai': [() => ok('{"a":1}')] });
let out = await ai.callAiProvider(ai.resolveProvider(), 'p', 'sys', { json: true });
t('returns text', out === '{"a":1}');
t('posts to /v1/chat/completions with bearer key', calls[0].url === 'https://api.x.ai/v1/chat/completions' && calls[0].auth === 'Bearer xk');
t('sends model + json response_format', calls[0].body.model === 'grok-4.7' && calls[0].body.response_format?.type === 'json_object');
t('defaults reasoning_effort to low', calls[0].body.reasoning_effort === 'low');
t('logs which provider served the call', logs.some(l => l.includes('[AI] served by grok (grok-4.7)')));
reset({ XAI_API_KEY: 'xk', XAI_REASONING_EFFORT: 'default' });
stub({ 'api.x.ai': [() => ok()] });
await ai.callAiProvider(ai.resolveProvider(), 'p', 'sys', { json: false });
t('XAI_REASONING_EFFORT=default omits reasoning_effort', !('reasoning_effort' in calls[0].body));
reset({ XAI_API_KEY: 'xk', XAI_MODEL: 'grok-4.20-0309-non-reasoning' });
stub({ 'api.x.ai': [() => ok()] });
await ai.callAiProvider(ai.resolveProvider(), 'p', 'sys', { json: false });
t('non-reasoning ids never get reasoning_effort', !('reasoning_effort' in calls[0].body));

console.log = realLog; realLog('— 429 backoff —'); console.log = (...a) => logs.push(a.join(' '));
reset({ XAI_API_KEY: 'xk', GROQ_API_KEY: 'g' });
stub({ 'api.x.ai': [() => err(429), () => err(429, { 'retry-after': '0' }), () => ok('third time')] });
out = await ai.callAiProvider(ai.resolveProvider(), 'p', 's');
t('429 is retried on the same provider and then succeeds', out === 'third time' && calls.length === 3 && calls.every(c => c.host === 'api.x.ai'));
reset({ XAI_API_KEY: 'xk', GROQ_API_KEY: 'g' });
stub({ 'api.x.ai': [() => err(429)], 'api.groq.com': [() => ok('from groq')] });
out = await ai.callAiProvider(ai.resolveProvider(), 'p', 's');
t('persistent 429 → 1 try + 2 retries, then falls back to groq', out === 'from groq' && calls.filter(c => c.host === 'api.x.ai').length === 3);
t('429-exhausted provider rests briefly', ai.isProviderResting('grok'));
t('fallback is logged', logs.some(l => l.includes('served by groq') && l.includes('fallback for grok')));

console.log = realLog; realLog('— 402 / 429 failover across free chain —'); console.log = (...a) => logs.push(a.join(' '));
reset({ XAI_API_KEY: 'xk', OPENROUTER_API_KEY: 'or', GEMINI_API_KEY: 'gm', GROQ_API_KEY: 'g' });
stub({
  'api.x.ai': [() => err(402)],
  'openrouter.ai': [() => err(429)],
  'generativelanguage.googleapis.com': [() => geminiOk('gemini ok')],
});
out = await ai.callAiProvider(ai.resolveProvider(), 'p', 's');
t('402 on Grok is not retried and failovers down the free chain', calls.filter(c => c.host === 'api.x.ai').length === 1 && out === 'gemini ok');
t('402 provider enters cooldown', ai.isProviderResting('grok'));
t('429 OpenRouter failovers onward', ai.isProviderResting('openrouter'));
calls.length = 0;
await ai.callAiProvider(ai.resolveProvider('grok'), 'p', 's');
t('next call does not touch the 402 provider', calls.every(c => c.host !== 'api.x.ai'));
t('resolveProvider skips a resting provider', ai.resolveProvider('grok').name !== 'grok');
calls.length = 0;
await ai.callAiProvider({ name: 'grok', apiKey: 'xk', baseUrl: 'https://api.x.ai/v1', model: 'grok-4.7' }, 'p', 's', { fallback: false }).catch(() => {});
t('fallback:false (health check) still probes a resting provider', calls.some(c => c.host === 'api.x.ai'));
reset({ XAI_API_KEY: 'xk' });
process.env.AI_CREDIT_COOLDOWN_MS = '20';
stub({ 'api.x.ai': [() => err(402), () => ok('topped up')] });
await ai.callAiProvider(ai.resolveProvider(), 'p', 's').catch(() => {});
await new Promise(r => setTimeout(r, 40));
out = await ai.callAiProvider(ai.resolveProvider(), 'p', 's');
t('cooldown expires and the provider is used again', out === 'topped up' && !ai.isProviderResting('grok'));
delete process.env.AI_CREDIT_COOLDOWN_MS;

console.log = realLog; realLog('— missing key skip + 404 quarantine —'); console.log = (...a) => logs.push(a.join(' '));
reset({ GROQ_API_KEY: 'g' });
stub({ 'api.groq.com': [() => ok('groq only')] });
out = await ai.callAiProvider(ai.resolveProvider(), 'p', 's');
t('missing XAI/OpenRouter/Gemini keys are skipped, Groq serves', out === 'groq only' && calls.every(c => c.host === 'api.groq.com'));
reset({ XAI_API_KEY: 'xk', OPENROUTER_API_KEY: 'or' });
stub({
  'api.x.ai': [() => err(404, {}, '{"error":"model_not_found"}')],
  'openrouter.ai': [() => ok('or ok')],
});
out = await ai.callAiProvider(ai.resolveProvider(), 'p', 's');
t('404 model_not_found quarantines the model and failovers', out === 'or ok' && ai.getRetiredModels().some(r => r.name === 'grok'));

console.log = realLog; realLog('— chain —'); console.log = (...a) => logs.push(a.join(' '));
reset({ XAI_API_KEY: 'x', OPENROUTER_API_KEY: 'or', GROQ_API_KEY: 'g' });
stub({ 'api.x.ai': [() => err(500)], 'openrouter.ai': [() => err(503)], 'api.groq.com': [() => ok('groq')] });
out = await ai.callAiProvider(ai.resolveProvider(), 'p', 's');
t('walks the free chain (grok → openrouter → groq), not just one hop', out === 'groq');
reset({ XAI_API_KEY: 'x' });
stub({ 'api.x.ai': [() => err(500)] });
let threw = null;
try { await ai.callAiProvider(ai.resolveProvider(), 'p', 's'); } catch (e) { threw = e; }
t('throws the last error when every provider fails (with status)', threw && threw.status === 500 && /grok generation failed with 500/.test(threw.message));
reset({ XAI_API_KEY: 'x' });
stub({ 'api.x.ai': [() => err(500)] });
threw = null;
try { await ai.callAiProvider(ai.resolveProvider(), 'p', 's', { fallback: false }); } catch (e) { threw = e; }
t('fallback:false does not walk the chain', threw && calls.length === 1);

console.log = realLog; realLog('— router health snapshot —'); console.log = (...a) => logs.push(a.join(' '));
reset({ XAI_API_KEY: 'x', GROQ_API_KEY: 'g' });
const health = await ai.getRouterHealth();
t('health lists configured chain without live calls', health.ok && health.chain.includes('grok') && health.spend_cap_mills === 0);
t('missing-key providers are not in the active chain', !health.chain.includes('openrouter'));
t('quota store degrades to memory without 0054', health.store === 'memory' || health.store === 'supabase');

console.log = realLog; console.warn = realWarn;
globalThis.fetch = realFetch;
realLog(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
