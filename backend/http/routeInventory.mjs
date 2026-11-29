/**
 * Static route inventory for backend/server.js (test + review aid, not loaded
 * by the server). Lists every `path === '...'`, `path.startsWith('...')`,
 * `path.match(/.../)` and `/.../.test(path)` condition with its method and a
 * concrete sample path, so tests can check each route against isPublicPath().
 */
import { readFileSync } from 'node:fs';

const SAMPLE_SUBS = [
  [/\(([a-z-]+)(\|[a-z-]+)+\)/g, '$1'],          // (run|task) → run
  [/\(\[0-9a-f-\]\{36\}\)/g, '00000000-0000-4000-8000-000000000000'],
  [/\(\[\^\/\]\+\)|\[\^\/\]\+|\(\[\\w-\]\+\)|\(\[a-z\]\+\)|\(\.\+\)/g, 'x'],
];

function regexToSample(src) {
  let s = src.replace(/^\^/, '').replace(/\$$/, '').replace(/\(\?:[^)]*\)\??/g, '');
  for (const [re, v] of SAMPLE_SUBS) s = s.replace(re, v);
  return s.replace(/\\\//g, '/').replace(/[()?]/g, '');
}

export function extractRoutes(serverPath = new URL('../server.js', import.meta.url)) {
  const lines = readFileSync(serverPath, 'utf8').split('\n');
  const out = [];
  const seen = new Set();
  lines.forEach((line, i) => {
    const isIf = /\bif\s*\(/.test(line);
    const isMatchVar = /=\s*(req\.method === '[A-Z]+' && )?path\.match\(/.test(line);
    if (!(isIf || isMatchVar) || !/path/.test(line)) return;
    let method = (line.match(/req\.method === '([A-Z]+)'/) || [])[1];
    if (!method && isMatchVar) {
      // `const m = path.match(...)` then `if (req.method === 'X' && m)` below.
      const v = (line.match(/const (\w+)\s*=/) || [])[1];
      const next = lines.slice(i + 1, i + 4).find((l) => v && l.includes(v) && /req\.method/.test(l));
      method = next ? (next.match(/req\.method === '([A-Z]+)'/) || [])[1] : undefined;
    }
    method = method || 'ANY';
    const add = (route, sample, kind) => {
      const k = `${method} ${route}`;
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ line: i + 1, method, route, sample, kind });
    };
    for (const m of line.matchAll(/path === '([^']+)'/g)) add(m[1], m[1], 'exact');
    for (const m of line.matchAll(/path\.startsWith\('([^']+)'\)/g)) add(`${m[1]}*`, `${m[1]}x`, 'prefix');
    for (const m of line.matchAll(/path\.match\(\/(.+?)\/[a-z]*\)/g)) add(`/${m[1]}/`, regexToSample(m[1]), 'regex');
    for (const m of line.matchAll(/\/(\^\\\/api[^ ]*?)\/\.test\(path\)/g)) add(`/${m[1]}/`, regexToSample(m[1]), 'regex');
  });
  return out.filter((r) => r.sample.startsWith('/'));
}
