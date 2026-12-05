// Rescores saved V08 chat eval rows with scorer v2 (scoreRow) and scorer v3 (scoreRowV3) side by side.
// Why it exists: the v3 rubric (verdict + reason) must be measured against the frozen v2 baseline on the same
// recorded rows before any chat fix is judged, so every gain is v3-before vs v3-after.
//
// usage: node scripts/live-run/v08-rescore-v3.mjs <rowsDir> <goldensDir> <products.json> <out.jsonl> [subs.jsonl]
//   <rowsDir>      folder of <UIN>/eval.jsonl (the recorded rows)
//   <goldensDir>   folder of <UIN>/golden.json
//   <products.json> array of {uin, id}; id is the short product label used in row ids (E01..)
//   <out.jsonl>    one scored row per line
//   subs.jsonl     optional replacement rows {id, answer, status, answer_source, sources:[{page}]} (fix replay)
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { scoreRow } from './v08-score.mjs';
import { scoreRowV3 } from './v08-score-v3.mjs';

const [rowsDir, goldensDir, productsFile, out, subsFile] = process.argv.slice(2);
if (!rowsDir || !goldensDir || !productsFile || !out) {
  console.error('usage: node scripts/live-run/v08-rescore-v3.mjs <rowsDir> <goldensDir> <products.json> <out.jsonl> [subs.jsonl]');
  process.exit(2);
}
const productLabelByUin = Object.fromEntries(JSON.parse(readFileSync(productsFile, 'utf8')).map(p => [p.uin, p.id]));
const substitutes = new Map();
if (subsFile && existsSync(subsFile)) {
  for (const l of readFileSync(subsFile, 'utf8').split('\n').filter(Boolean)) { const s = JSON.parse(l); substitutes.set(s.id, s); }
}
const rows = [];
for (const uin of readdirSync(rowsDir).filter(d => existsSync(join(rowsDir, d, 'eval.jsonl'))).sort()) {
  const items = JSON.parse(readFileSync(join(goldensDir, uin, 'golden.json'), 'utf8'));
  const saved = new Map(readFileSync(join(rowsDir, uin, 'eval.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(r => [r.id, r]));
  for (const item of items) {
    const r = saved.get(item.id); if (!r) continue;
    const s = substitutes.get(item.id);
    const row = s
      ? { answer: s.answer, status: s.status, answer_source: s.answer_source ?? 'model', model_status: s.model_status ?? null, sources: s.sources ?? [], http: 200 }
      : { answer: r.answer ?? r.reply, status: r.status, answer_source: r.answer_source, model_status: r.model_status, sources: r.source_list ?? [], http: r.http, error_code: r.error_code ?? null };
    const v2 = scoreRow(item, row, { question: item.question });
    const v3 = scoreRowV3(item, row, v2);
    rows.push({ id: item.id, e: `${productLabelByUin[uin]}-${item.id.slice(-3)}`, slot: item.id.slice(-3), substituted: Boolean(s), answer: row.answer, a_ok: v2.a_ok, b_ok: v2.b_ok, c_ok: v2.c_ok, ...v3 });
  }
}
writeFileSync(out, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const n = f => rows.filter(f).length;
const slots = [...new Set(rows.map(r => r.slot))].sort();
console.log(`rows ${rows.length} | v2 strict ${n(r => r.strict_v2)} | v3 strict ${n(r => r.strict_v3)} | wrong_verdict v2 ${n(r => r.wrong_verdict_v2)} v3 ${n(r => r.wrong_verdict_v3)} | overclaim v3 ${n(r => r.overclaim_v3)}`);
console.log('per slot v2/v3: ' + slots.map(q => `${q} ${n(r => r.slot === q && r.strict_v2)}/${n(r => r.slot === q && r.strict_v3)}`).join(' | '));
console.log(`wrong_verdict v3 ids: ${rows.filter(r => r.wrong_verdict_v3).map(r => r.e).join(' ') || '-'} | overclaim ids: ${rows.filter(r => r.overclaim_v3).map(r => r.e).join(' ') || '-'}`);
const flips = rows.filter(r => r.strict_v2 !== r.strict_v3);
console.log(`flips ${flips.length}: ` + flips.map(r => `${r.e}(${r.strict_v2 ? 'pass->fail' : 'fail->pass'})`).join(' '));
