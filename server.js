// Study server: serves the page, assigns participants, mints short-lived OpenAI Realtime keys,
// and saves TEXT data as JSON files.
//
// NO AUDIO: the browser connects to OpenAI directly over WebRTC with an ephemeral key. Audio never passes
// through this server, and this file has no code that receives, reads, or writes audio. Only text
// (transcripts, survey answers) is written, and only under data/.
import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');
const loadConfig = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
let config = loadConfig();
const API_KEY = process.env.OPENAI_API_KEY; // never sent to the browser, never logged
const ID_PATTERN = /^P\d{3,}$/;

const now = () => new Date().toISOString();
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const dir = id => path.join(DATA, id);
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2));
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (value, max = 20000) => {
  if (typeof value !== 'string') throw fail(400, 'Expected text');
  return value.trim().slice(0, max);
};

// Sequential IDs from a counter file, so a deleted ID is never reused and odd/even alternation holds.
function nextParticipantNumber() {
  fs.mkdirSync(DATA, { recursive: true });
  const counterFile = path.join(DATA, 'counter.json');
  const n = (fs.existsSync(counterFile) ? readJson(counterFile).last : 0) + 1;
  writeJson(counterFile, { last: n });
  return n;
}

// Every participant request carries the token issued at consent; only its hash is stored.
function participant(req) {
  const id = req.params.id;
  const token = (req.get('authorization') || '').replace(/^Bearer /, '');
  if (!ID_PATTERN.test(id) || !token) throw fail(401, 'Not authorized');
  const sessionFile = path.join(dir(id), 'session.json');
  if (!fs.existsSync(sessionFile)) throw fail(404, 'Participant not found');
  const session = readJson(sessionFile);
  const a = Buffer.from(session.token_sha256, 'hex'), b = Buffer.from(sha256(token), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw fail(401, 'Not authorized');
  return { id, session, sessionFile };
}
const conversationNumber = n => {
  if (n !== 1 && n !== 2) throw fail(400, 'Conversation must be 1 or 2');
  return n;
};

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.static(path.join(ROOT, 'public')));
// Re-read config.json on every API request, so edits to prompts or text apply without a restart.
// If the file is mid-edit and not valid JSON, keep using the last good version.
app.use('/api', (req, res, next) => {
  try { config = loadConfig(); } catch { console.error('config.json is not valid JSON; using the last good version'); }
  next();
});
const route = handler => (req, res) => {
  try { res.json(handler(req) ?? { ok: true }); }
  catch (error) { res.status(error.status || 500).json({ error: error.status ? error.message : 'Server error' }); }
};

// Study text for the page. In study mode, prompts and condition names are left out so participants stay blind.
// In prompt-test mode (researcher only), the page also gets the prompts so you can see what is being tested.
app.get('/api/config', (req, res) => res.json({
  text: config.text, maxConversationMinutes: config.realtime.maxConversationMinutes,
  promptTestMode: config.promptTestMode === true,
  scenarios: config.scenarios, // shown to participants before and during each conversation
  ...(config.promptTestMode === true ? { prompts: config.prompts } : {})
}));

// Mints the short-lived key the browser uses to connect to OpenAI. Same model and voice for every condition.
async function mintRealtimeKey(condition, scenario) {
  if (!API_KEY) throw fail(503, 'OPENAI_API_KEY is not set on the server');
  const response = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session: {
        type: 'realtime',
        model: config.realtime.model,
        instructions: instructionsFor(condition, scenario),
        audio: {
          input: {
            transcription: { model: config.realtime.transcriptionModel },
            // Filters background noise and waits for the speaker to finish, so noise is less likely
            // to be taken as speech (which made the AI reply when nobody spoke).
            ...(config.realtime.noiseReduction ? { noise_reduction: { type: config.realtime.noiseReduction } } : {}),
            ...(config.realtime.turnDetection ? { turn_detection: config.realtime.turnDetection } : {})
          },
          output: { voice: config.realtime.voice }
        }
      }
    }),
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) {
    console.error('OpenAI client_secrets failed with status', response.status, (await response.text()).slice(0, 500));
    throw fail(502, 'Could not start the voice connection');
  }
  const data = await response.json();
  return { value: data.value, expires_at: data.expires_at }; // value is short-lived and is not logged
}
// Same structure for every condition: shared prefix + the scenario the participant read + the condition text.
const instructionsFor = (condition, scenario) => [config.prompts.sharedPrefix,
  config.prompts.scenarioContext.replace('{scenario}', () => scenario.text), config.prompts.conditions[condition]].join(' ');
// Conversation n always uses scenarios[n - 1]; only the condition order is counterbalanced.
const scenarioFor = n => config.scenarios[n - 1];

// ---------- Prompt-test mode: one conversation, researcher picks the condition, no participant ID ----------
const TEST_DIR = path.join(DATA, 'prompt-tests');
const TEST_ID = /^\d{8}-\d{6}-[A-Z]+-[a-z0-9]+$/;
function requireTestMode(condition, scenarioId) {
  if (config.promptTestMode !== true) throw fail(404, 'Not found');
  if (!Object.hasOwn(config.prompts.conditions, condition)) throw fail(400, 'Unknown condition');
  const scenario = config.scenarios.find(x => x.id === scenarioId);
  if (!scenario) throw fail(400, 'Unknown scenario');
  return scenario;
}
app.post('/api/test/realtime-key', async (req, res) => {
  try {
    const { condition } = req.body;
    const scenario = requireTestMode(condition, req.body.scenario);
    const testId = now().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) + '-' + condition + '-' + scenario.id;
    res.json({ ...(await mintRealtimeKey(condition, scenario)), testId });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.status ? error.message : 'Could not start the voice connection' });
  }
});
app.post('/api/test/conversation', route(req => {
  const { condition, testId } = req.body;
  const scenario = requireTestMode(condition, req.body.scenario);
  if (!TEST_ID.test(testId || '') || !testId.endsWith('-' + condition + '-' + scenario.id)) throw fail(400, 'Invalid test ID');
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const turns = Array.isArray(req.body.turns) ? req.body.turns.slice(0, 1000) : [];
  writeJson(path.join(TEST_DIR, testId + '.json'), {
    test_id: testId, condition, scenario: scenario.id, model: config.realtime.model, voice: config.realtime.voice,
    instructions: instructionsFor(condition, scenario), // the exact prompt used, since prompts change while testing
    started_at: typeof req.body.startedAt === 'string' ? req.body.startedAt.slice(0, 40) : null,
    ended_at: typeof req.body.endedAt === 'string' ? req.body.endedAt.slice(0, 40) : null,
    end_reason: ['participant', 'time_limit', 'connection_lost'].includes(req.body.endReason) ? req.body.endReason : null,
    turns: turns.map(t => ({
      role: t.role === 'ai' ? 'ai' : 'user',
      text: typeof t.text === 'string' ? t.text.slice(0, 20000) : '',
      timestamp: typeof t.timestamp === 'string' ? t.timestamp.slice(0, 40) : null
    }))
  });
}));

// Nothing is stored until the participant agrees. Closing the page before this stores nothing.
app.post('/api/consent', route(req => {
  const { agree, retainLogs, consentShownAt } = req.body;
  if (agree !== true) throw fail(400, 'Consent is required to take part');
  const number = nextParticipantNumber();
  const id = 'P' + String(number).padStart(3, '0');
  const group = number % 2 === 1 ? 1 : 2; // P001 -> group 1, P002 -> group 2, ...
  const token = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(dir(id));
  writeJson(path.join(dir(id), 'session.json'), {
    participant_id: id, group, order: config.groups[group],
    consent: {
      consent_page_shown_at: typeof consentShownAt === 'string' ? consentShownAt.slice(0, 40) : null,
      agreed_at: now(),
      retain_logs_for_future_studies: retainLogs === true
    },
    started_at: now(), ended_at: null, token_sha256: sha256(token)
  });
  return { id, token };
}));

// SIP-ABQ ratings (A1-A4 attributions, B anger, C upset with self), each 0-3, all required.
function sipAnswers(scenario, answers) {
  const ids = [...scenario.sip.attributions, ...scenario.sip.emotions].map(item => item.id);
  const out = {};
  for (const itemId of ids) {
    const value = answers?.[itemId];
    if (!Number.isInteger(value) || value < 0 || value > 3) throw fail(400, 'Please rate every statement from 0 to 3');
    out[itemId] = value;
  }
  return out;
}

// One initial plan and pre-conversation SIP-ABQ ratings per scenario, saved before that scenario's conversation.
app.post('/api/p/:id/baseline', route(req => {
  const { id } = participant(req);
  const n = conversationNumber(req.body.conversation);
  const sip = sipAnswers(scenarioFor(n), req.body.sip);
  const plan = text(req.body.plan);
  if (!plan) throw fail(400, 'Describe your plan');
  writeJson(path.join(dir(id), `baseline${n}.json`), {
    participant_id: id, conversation: n, scenario: scenarioFor(n).id, sip_pre: sip, initial_plan: plan, saved_at: now()
  });
}));

// Mints an ephemeral key for one conversation. The condition comes from the stored order, never the browser.
app.post('/api/p/:id/realtime-key', async (req, res) => {
  try {
    const { id, session } = participant(req);
    const n = conversationNumber(req.body.conversation);
    res.json(await mintRealtimeKey(session.order[n - 1], scenarioFor(n)));
  } catch (error) {
    res.status(error.status || 502).json({ error: error.status ? error.message : 'Could not start the voice connection' });
  }
});

// The browser sends the whole ordered transcript (text only) after each turn and at the end; this overwrites.
app.post('/api/p/:id/conversation', route(req => {
  const { id, session } = participant(req);
  const n = conversationNumber(req.body.conversation);
  const turns = Array.isArray(req.body.turns) ? req.body.turns.slice(0, 1000) : [];
  writeJson(path.join(dir(id), `conv${n}.json`), {
    participant_id: id, conversation: n, condition: session.order[n - 1], scenario: scenarioFor(n).id,
    model: config.realtime.model, voice: config.realtime.voice,
    started_at: typeof req.body.startedAt === 'string' ? req.body.startedAt.slice(0, 40) : null,
    ended_at: typeof req.body.endedAt === 'string' ? req.body.endedAt.slice(0, 40) : null,
    end_reason: ['participant', 'time_limit', 'connection_lost'].includes(req.body.endReason) ? req.body.endReason : null,
    turns: turns.map(t => ({
      role: t.role === 'ai' ? 'ai' : 'user',
      text: typeof t.text === 'string' ? t.text.slice(0, 20000) : '',
      timestamp: typeof t.timestamp === 'string' ? t.timestamp.slice(0, 40) : null
    }))
  });
}));

app.post('/api/p/:id/survey', route(req => {
  const { id } = participant(req);
  const n = conversationNumber(req.body.survey);
  const sip = sipAnswers(scenarioFor(n), req.body.sip); // post-conversation SIP-ABQ ratings
  const { changed } = req.body;
  if (changed !== 'yes' && changed !== 'no') throw fail(400, 'Answer whether your plan changed');
  const size = changed === 'no' ? 1 : Number(req.body.changeSize);
  if (!Number.isInteger(size) || size < 1 || size > 7) throw fail(400, 'Choose a change size from 1 to 7');
  const planNow = text(req.body.planNow);
  if (!planNow) throw fail(400, 'Describe your plan now');
  writeJson(path.join(dir(id), `survey${n}.json`), {
    participant_id: id, survey: n, scenario: scenarioFor(n).id, sip_post: sip,
    plan_changed: changed, plan_now: planNow, change_size: size, saved_at: now()
  });
}));

// Feedback goes to the participant folder. The email goes to a separate CSV with no ID, so it cannot be linked.
app.post('/api/p/:id/feedback', route(req => {
  const { id, session, sessionFile } = participant(req);
  writeJson(path.join(dir(id), 'feedback.json'), { participant_id: id, feedback: text(req.body.feedback ?? ''), saved_at: now() });
  const email = text(req.body.email ?? '', 320);
  if (email) {
    if (!/^[^\s@,"]+@[^\s@,"]+\.[^\s@,"]+$/.test(email)) throw fail(400, 'Enter a valid email or leave it blank');
    const file = path.join(DATA, 'interview_signup.csv');
    if (!fs.existsSync(file)) fs.writeFileSync(file, 'email,signup_date\n');
    fs.appendFileSync(file, `${email},${now().slice(0, 10)}\n`); // date only, to avoid linking by time
  }
  writeJson(sessionFile, { ...session, ended_at: now() });
}));

app.post('/api/p/:id/delete', route(req => {
  const { id } = participant(req);
  fs.rmSync(dir(id), { recursive: true, force: true });
  return { deleted: id };
}));

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
app.listen(port, host, error => {
  if (error) { console.error(`Could not start on ${host}:${port}: ${error.message}`); process.exit(1); }
  console.log(`Study server running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  if (!API_KEY) console.log('Warning: OPENAI_API_KEY is not set; voice will not work.');
});
