// Admin script.
//   node export.js              -> export/conversations.csv and export/transcripts.csv
//   node export.js delete P003  -> deletes data/P003/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');
const OUT = path.join(ROOT, 'export');
const ID_PATTERN = /^P\d{3,}$/;
// SIP-ABQ item IDs: A1-A4 attributions, B anger, C upset with self (0-3). Item wording differs by scenario.
const SIP_IDS = ['A1', 'A2', 'A3', 'A4', 'B', 'C'];

const [command, arg] = process.argv.slice(2);

if (command === 'delete') {
  if (!ID_PATTERN.test(arg || '')) { console.error('Usage: node export.js delete P003'); process.exit(1); }
  const folder = path.join(DATA, arg);
  if (!fs.existsSync(folder)) { console.error(`${arg} not found in data/`); process.exit(1); }
  fs.rmSync(folder, { recursive: true, force: true });
  console.log(`Deleted ${arg}.`);
} else if (!command || command === 'export') {
  exportCsv();
} else {
  console.error('Usage: node export.js [export] | node export.js delete P003');
  process.exit(1);
}

function read(id, file) {
  const p = path.join(DATA, id, file);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
}
// Quote every cell; neutralize spreadsheet formulas (cells starting with = + @).
function cell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
function writeCsv(file, header, rows) {
  const lines = [header, ...rows].map(r => r.map(cell).join(','));
  fs.writeFileSync(file, '﻿' + lines.join('\r\n') + '\r\n'); // BOM so Excel reads UTF-8
}

// Speech recognition splits one stretch of talking at each pause into several segments.
// turn_count counts speaker turns: consecutive segments from the same speaker count as one.
function speakerTurns(turns) { return turns.filter((t, i) => i === 0 || t.role !== turns[i - 1].role).length; }

function exportCsv() {
  const ids = fs.existsSync(DATA) ? fs.readdirSync(DATA).filter(d => ID_PATTERN.test(d)).sort() : [];
  const summary = [], transcripts = [];
  for (const id of ids) {
    const session = read(id, 'session.json');
    if (!session) continue;
    const oldBaseline = read(id, 'baseline.json'); // data from before per-scenario plans
    for (const n of [1, 2]) {
      const conv = read(id, `conv${n}.json`), survey = read(id, `survey${n}.json`);
      const baseline = read(id, `baseline${n}.json`) || oldBaseline;
      const turns = conv?.turns || [];
      summary.push([
        id, session.group, session.order.join(' > '), n, session.order[n - 1], conv?.scenario ?? baseline?.scenario ?? '',
        ...SIP_IDS.map(k => baseline?.sip_pre?.[k] ?? ''), ...SIP_IDS.map(k => survey?.sip_post?.[k] ?? ''),
        baseline?.initial_plan ?? '', survey?.plan_changed ?? '', survey?.plan_now ?? '', survey?.change_size ?? '',
        speakerTurns(turns), turns.length, conv?.end_reason ?? '', session.consent?.retain_logs_for_future_studies ?? '',
        session.ended_at ? 'yes' : 'no'
      ]);
      turns.forEach((t, i) => transcripts.push([id, session.group, n, conv.condition, conv.scenario ?? '', i + 1, t.role, t.timestamp, t.text]));
    }
  }
  fs.mkdirSync(OUT, { recursive: true });
  writeCsv(path.join(OUT, 'conversations.csv'),
    ['participant_id', 'group', 'order', 'conversation', 'condition', 'scenario',
      ...SIP_IDS.map(k => 'pre_' + k), ...SIP_IDS.map(k => 'post_' + k), 'initial_plan', 'plan_changed', 'plan_now',
      'change_size', 'turn_count', 'transcript_segments', 'end_reason', 'retain_logs', 'completed'], summary);
  writeCsv(path.join(OUT, 'transcripts.csv'),
    ['participant_id', 'group', 'conversation', 'condition', 'scenario', 'turn', 'role', 'timestamp', 'text'], transcripts);
  console.log(`Exported ${ids.length} participant(s): export/conversations.csv (${summary.length} rows), export/transcripts.csv (${transcripts.length} rows).`);
}
