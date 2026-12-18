# AI Voice Conflict Study (pilot prototype)

[Project website](docs/index.html) · [Local preview](http://127.0.0.1:3000/project/)

For GitHub Pages, publish the `/docs` folder from the default branch. Keep the site separate from participant instructions because it describes both experimental conditions.

A live-voice study app for a senior project. Each participant describes a real interpersonal conflict to two versions of a voice AI, one after the other, and answers a short survey after each conversation. The two versions are **SYCOPHANTIC** (agrees with the participant) and **INFORMATIVE** (acknowledges feelings, gives a suggestion, and asks the participant to consider the other person's side). This is a pilot prototype, not a production system. It runs one participant at a time on one computer.

## Setup

Requires **Node.js 20 or later**, and Chrome or Safari with a microphone. Headphones are recommended so the AI does not hear itself.

1. Install dependencies:

   ```
   npm install
   ```

2. Create a file named `.env` in this folder:

   ```dotenv
   OPENAI_API_KEY=your-openai-api-key
   PORT=3000          # optional, default 3000
   HOST=127.0.0.1     # optional, default 127.0.0.1
   ```

   `OPENAI_API_KEY` is the only required key. The key stays on the server: it is never sent to the browser and never logged. The account needs access to the Realtime model named in `config.json`.

3. Start the server:

   ```
   npm start
   ```

## Running a session

1. Open `http://127.0.0.1:3000` in Chrome or Safari **on the same computer** as the server. Browsers allow microphone access only on `localhost`/`127.0.0.1` or over HTTPS.
2. The participant reads the landing page and the consent form. Nothing is saved until they check **I agree** and select **Continue**.
3. The app assigns the next ID (P001, P002, …). Odd IDs are Group 1 (SYCOPHANTIC first) and even IDs are Group 2 (INFORMATIVE first).
4. The participant writes an initial plan, has conversation 1, answers survey 1, has conversation 2, answers survey 2, can leave optional feedback and an interview email, then reads the full debrief.
5. In each conversation the participant selects **Start talking** and allows the microphone; the AI speaks first. The conversation ends with **End conversation** or automatically after 8 minutes.
6. The thank-you screen has a **Request deletion of my data** button that removes the participant's folder.

If the page is reloaded partway through, it resumes at the current step in the same browser tab. Restarting a conversation replaces that conversation's transcript.

## Prompt-test mode

For designing the two prompts, set `"promptTestMode": true` in `config.json` (it is currently on). The page then skips consent and surveys and shows one conversation at a time. You choose SYCOPHANTIC or INFORMATIVE, can view the exact system prompt, and see a live transcript. Each test conversation is saved to `data/prompt-tests/` with the exact prompt used. Set it to `false` to run the full study flow. Prompt-test mode sends the prompts to the browser, so turn it off before running participants.

## Study text and settings

All study wording, both system prompts, the group orders, the model, the voice, the time limit, and the voice-detection settings are in `config.json`. The server re-reads the file on every request, so edits apply without a restart; no code changes are needed. In study mode the prompts are never sent to the browser. Both conditions use the same model and voice; each condition's system prompt is the shared prefix plus that condition's text.

`noiseReduction` and `turnDetection` control how the AI decides you have finished speaking. `"eagerness": "low"` makes it wait longer, so background noise is less likely to trigger a reply; use `"auto"` for faster replies.

## Data

Data is stored as JSON in `data/` (excluded from git):

| File | Contents |
| --- | --- |
| `data/P###/session.json` | ID, group, condition order, consent timestamps, log-retention choice, start and end times, and a hash of the browser's access token. |
| `data/P###/baseline.json` | Initial plan. |
| `data/P###/conv1.json`, `conv2.json` | Condition label, model, voice, start/end time, end reason, and ordered text turns (`user` / `ai`) with timestamps. |
| `data/P###/survey1.json`, `survey2.json` | Plan changed, plan now, change size (forced to 1 when the plan did not change). |
| `data/P###/feedback.json` | Optional feedback. |
| `data/interview_signup.csv` | Interview emails with the sign-up date only. No participant ID, so emails cannot be linked to answers, and the deletion button cannot remove them. |
| `data/counter.json` | Last ID assigned, so deleted IDs are never reused. |

**No audio is saved anywhere.** The browser sends microphone audio directly to OpenAI over WebRTC using a short-lived key that the server creates for each conversation. Audio never passes through the server, and no code records it. Only the text transcripts that OpenAI returns are saved. Transcripts of user speech come from a separate speech-recognition model and may not match exactly what was said. Participant files hold only the participant ID: no name, email, or IP address.

## Admin

```
npm run export               # writes export/conversations.csv and export/transcripts.csv
node export.js delete P003   # deletes data/P003/
```

- `conversations.csv` has one row per participant per conversation: ID, group, order, condition, initial plan, plan changed, plan now, change size, `turn_count` (speaker turns: consecutive segments from the same speaker count as one), `transcript_segments` (raw count), end reason, log-retention choice, and whether the session was completed.
- `transcripts.csv` has one row per transcript segment.

Both files open in Excel. Participants who stop partway through appear with empty survey fields and `completed = no`.
