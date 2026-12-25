// Draft masking for #72: shape token + every other candidate in the context masked. Synthetic values only.
import assert from 'node:assert/strict'
const PREFIXES = ['github_pat_', 'ghp_', 'gho_', 'ghs_', 'sk-proj-', 'sk-ant-', 'sk-', 'sk_live_', 'sk_test_', 'rk_live_', 'xoxb-', 'xoxp-', 'AKIA', 'ASIA', 'AIza', 'glpat-', 'npm_', 'eyJ', '-----BEGIN']
const entropy = s => { const n = {}; for (const c of s) n[c] = (n[c] ?? 0) + 1; return -Object.values(n).reduce((a, k) => a + k / s.length * Math.log2(k / s.length), 0) }
const charset = s => /^[0-9]+$/.test(s) ? 'digits' : /^[0-9a-f]+$/i.test(s) ? 'hex' : /^[A-Za-z0-9]+$/.test(s) ? 'alnum' : /^[A-Za-z0-9+/=_-]+$/.test(s) ? 'base64ish' : 'mixed'
export const shape = s => { const p = PREFIXES.find(x => s.startsWith(x)); return `<masked len=${s.length} set=${charset(s)} entropy=${entropy(s).toFixed(1)}${p ? ` prefix=${p}` : ''}>` }
// Every form a value may take in the text around it. A form shorter than 6 is still masked where the finding is.
const forms = s => [...new Set([s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1), Buffer.from(s).toString('base64').replace(/=+$/, ''), ...s.split(/\r?\n/).filter(l => l.length >= 6)])].filter(Boolean).sort((a, b) => b.length - a.length)
export function mask(text, secrets) {
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) for (const f of forms(s)) text = text.replaceAll(f, () => shape(s))
  // Long random-looking runs gitleaks did not flag are masked too: fail closed.
  return text.replace(/[A-Za-z0-9+/_=-]{20,}/g, r => entropy(r) >= 3.5 && !/^masked/.test(r) ? shape(r) : r)
}
const a = 'gh' + 'p_' + 'x7Kq2Lm9Pz4Rt8Wv1Yb6Nc3Df5Gh0JsAaBbC', b = 'hunter2$&!'
const line = `TOKEN=${a}\npassword: "${b}"\nurl=https://x.test/?t=${encodeURIComponent(b)}\nb64=${Buffer.from(a).toString('base64')}\nother=Zk3v9QpL7sWx2TnB5rYc8MdF\ncommit 3f2a9c1d4e5b6a7f8091a2b3c4d5e6f708192a3b`
const out = mask(line, [a, b]); console.log(out)
for (const v of [a, b, encodeURIComponent(b)]) assert(!out.includes(v)); assert(!out.includes('Zk3v9QpL7')); console.log('no raw value left')
