# Job-application autofill — as an instance of marionet's learn-once/replay loop

This is **not a bespoke feature bolted onto marionet.** marionet is already a general
"learn how to do a task on a website, then do it there (cheaply, repeatably)" agent. A job
application is just *one website task*. The only thing marionet was actually missing to do it
was a way to attach a file to a form — a generic gap (uploads happen everywhere), now filled.

The integration a caller wants is therefore boring by design: some other project hands marionet
a URL and says, in effect, *"fill this application, CV attached, and stop before you submit."*
Everything else is marionet's normal explore → compile → replay machinery and its normal
per-client data/policy model. Written to be picked up without the conversation that produced it;
both repos' state described as of 2026-07-07.

## Cross-repo shape (unchanged, and correct)

**slackjobalert** (Go, `~/src/sginal-kraken`) is a pure keyword scanner that alerts a Telegram
bot — "no servers, no DB beyond SQLite, no AI." It stays that way. **marionet** (this repo) is
the general browser agent. The integration point: slackjobalert *invokes marionet as a
subprocess with a generic run command* when the operator replies "apply" to an alert. It does
not teach marionet anything about jobs; it just points it at a URL.

---

## Part B — marionet (this repo)

### The reframe: application forms go through the same explore → compile → replay loop as everything else

marionet's whole thesis (DESIGN Phases 4–5) is: the **first** time it does a task on a site it
explores by trial and error (slow, one LLM call per perceive-act beat); a successful+verified run
is **compiled into a skill**; every subsequent run on that site is a **near-zero-LLM replay** with
parameters swapped, self-healing when the page shifts. Application forms are the same:

- **First application to a given ATS** (Greenhouse / Lever / Ashby / a company's own form): a full
  exploration run. marionet fills the fields from the saved profile, attaches the CV with
  `browser__set_files`, drafts any free-text answers from the posting, and pauses at submit. If it
  verifies (see "post-condition" below), `marionet compile` turns it into a skill, e.g.
  `apply_greenhouse`.
- **Every later Greenhouse posting**: `run_skill` / `replay` runs that compiled skill — the form
  layout is already known, so it's fast and mostly LLM-free. The job site has become "just another
  website marionet learned," exactly the general capability, not a special case.
- **When a form changes**, the replay engine self-heals (`heal.ts`) and persists the fix.

**Skill selection is marionet's job, not the caller's.** Because `run_skill` is exposed to the
exploration agent whenever the client's skill library is non-empty, the caller always sends the
same generic command; marionet decides internally whether it already has a skill for this ATS
(replay) or is seeing it for the first time (explore, then compile). slackjobalert never needs a
host→skill mapping.

### The one genuinely non-general part: free-text answers are generative, not replayable

An application form is **hybrid**:

- **Structural fields** — name, email, phone, location, work-authorization dropdown, LinkedIn,
  and the CV upload — are identical every time. These are what compile/replay handle perfectly.
- **Generative fields** — "why this company", cover-letter boxes — must be written *per posting*
  from that posting's text, so they inherently need an LLM pass every time; there is nothing to
  replay. A compiled `apply_<ats>` skill should either leave these blank for the model/human to
  fill on top of the replay, or the flow keeps a single LLM step for them.

So the honest model is: **replay the deterministic form-fill, invoke the model only for the prose.**
Don't over-promise "zero-LLM job applications" — the boilerplate is zero-LLM; the writing isn't.

### Parameterization is trivial here

The compiler parameterizes only *value-like literals* (quoted strings or tokens containing a
digit — see `parameterize.ts`). That's fine, because for this task almost nothing varies:

- Your profile values (name, email, …) are **constants** — your name is always your name — so they
  bake into the skill rather than becoming params. (They also wouldn't auto-parameterize: a name
  has no digit and isn't quoted in the task. That's a non-issue precisely because it needn't be a
  param.)
- The CV path (`clients/job-apply/resume.pdf`) is constant.
- The only per-application variable is the **job URL** (plus the generated free-text, which isn't a
  param at all — it's produced fresh each run).

### Post-condition semantics: "filled & ready", not "submitted"

The flow deliberately **stops before submitting** (human checkpoint). So a run's success criterion —
and therefore the compiled skill's post-condition — is *"the form is filled correctly and the CV is
attached,"* verified by reading the fields back **before** submit. It is emphatically **not** "the
application was submitted" (which would navigate to a thank-you page we can't verify against, and
would defeat the human gate). `assertCompilable` needs a verified success; that verification is the
filled-state read-back.

### B1 — `browser__set_files` — DONE and verified

The upload counterpart to `browser__download`: resolves paths relative to `workspace/`, calls
Playwright's `setInputFiles`, auto-settles, and pre-checks existence so a missing resume returns a
clear `File not found:` instead of a 6s element timeout. Implemented in
`mcp-servers/browser/src/server.ts`; policy `allow` in `config/policy.json5` (attaching a file
isn't an external send — only `submit_form` is). Verified end-to-end against a headless Chrome:
attaching a file lands it on the `<input type=file>` (name + byte count confirmed, `change` event
fires so submit-gating logic triggers), and the missing-file path returns the clean error.

### B2 — per-client policy overrides — DONE (`clients/job-apply/policy.json5`)

Evaluated before the global policy (first match wins), so these win without touching the global
defaults (which stay reasonable for a client like `opari` operating inside a controlled internal
PIM):

- **`browser__submit_form` → ask.** Submitting a job application is an irreversible external send;
  it must always pause for human confirmation, even on replay.
- **`browser__eval` → ask.** This client browses *arbitrary external job postings* — a
  prompt-injection surface. Arbitrary JS in the authenticated session shouldn't run unattended the
  way it can inside a trusted internal tool.

### B2-note — the `eval → ask` vs. replay tension (real, unresolved, flagged deliberately)

`browser__eval` is *also* the tool every compiled skill uses to verify its post-condition
(see the comment on the global `eval` rule). So `eval → ask` for this client means a replayed
application will **pause for human confirmation on each post-condition read-back**, not just at
submit. That undercuts the "near-free replay" story for this one client.

Worth being precise about *why* it's a tension and not simply a bug:

- The prompt-injection risk that motivates `eval → ask` lives on the **exploration/heal path** —
  where the *model* chooses what JS to run based on page content it just read, and a malicious
  posting could try to steer that choice.
- On the **replay path** the eval expressions are **fixed and trusted** — baked in from a prior
  verified run, no model in the loop choosing them. Gating those adds human prompts without adding
  safety.
- But the `PolicyEngine` gates purely by tool name; it has no notion of "model-proposed vs.
  replayed-from-a-trusted-skill" provenance, so it can't currently allow the trusted evals while
  asking on the model-chosen ones.

**Current decision:** keep `eval → ask` — safety wins, and a job-apply run is human-supervised
anyway (submit is already a checkpoint), so a couple of extra confirmations per application is
tolerable for v1. **Forward options** if that friction bites: (a) make the policy
provenance-aware (allow eval when it originates from a compiled skill's post-condition, ask when
model-proposed); or (b) route post-condition read-backs through a dedicated read-only tool
(e.g. a `browser__extract`-based check) so verification never needs `eval` at all. Either is an
engine change, out of scope for the first working version.

### B3 — client scaffold — DONE except the two operator-supplied files

`clients/job-apply/` (gitignored like all client dirs) contains:
- `profile.json` — `JOBAPPLY_` env prefix, description.
- `policy.json5` — B2 above.
- `playbooks/applicant-profile.md` — **TEMPLATE**, operator must fill in the `<...>` placeholders
  (name, email, phone, links, and standard answers: work authorization, sponsorship, notice
  period, salary, voice for drafted answers).
- `playbooks/README.md` — what the operator must supply and how to run it manually.
- **`resume.pdf` — NOT supplied yet.** The operator drops their actual CV here; `browser__set_files`
  points at this exact path.

### B4 — the (generic) run prompt

> Apply to {{url}}. Find the application form. Fill the fields from
> clients/job-apply/playbooks/applicant-profile.md. If there's a resume/CV upload field, attach
> clients/job-apply/resume.pdf with browser__set_files. Draft any free-text answers (cover letter,
> "why this company") inline from the posting content. Then call browser__submit_form — you'll be
> asked to confirm before it actually sends, so stop there and report what you filled in for review.

Invoked as `npm run marionet -- run --client job-apply "<prompt, url substituted>"`. Note this is a
plain `run`; marionet uses `run_skill` internally to replay a known ATS. (Once a per-ATS skill is
trusted, a caller *could* instead invoke `marionet replay --client job-apply apply_greenhouse
--param url=…` directly for the cheapest path — but that pushes ATS detection into the caller and
loses the explore-if-unknown fallback, so prefer plain `run` unless latency demands otherwise.)

### B5 — verify once, by hand, before trusting replay

Per the repo's verification ethos: run this against **one real posting per ATS** end-to-end,
manually, watch it pause at the `submit_form` (and, for now, `eval`) checkpoints, and confirm the
filled fields are correct before compiling the run into a skill — a bad autofill is cheap to catch
by hand once, expensive after it's the automatic path.

---

## Part A — slackjobalert (`~/src/sginal-kraken`) — mostly unchanged

The Go side just needs to correlate an "apply" reply with a stored posting and shell out. None of
this changes with the reframe except the exact command it runs (now the generic Part B4 prompt).

- **A1 — capture the Telegram message id.** `internal/telegram/telegram.go`'s `Send` discards the
  Bot API response beyond `ok`/`description`; parse and return `result.message_id` so a later
  reply can be correlated to a specific job post.
- **A2 — persist per-alert.** Add to `internal/store`'s `seen_messages` via the existing
  `migrate()` / `PRAGMA table_info` guarded pattern (see `category`'s precedent): `telegram_message_id
  INTEGER` and `apply_url TEXT`.
- **A3 — extract an application URL** from the message text at match time (regex `https?://\S+`,
  first match wins), stored as `apply_url`; leave null if none (the reply handler tells the operator
  there's no direct link rather than silently no-op).
- **A4 — a narrow inbound `listen` subcommand.** Relax `CLAUDE.md`'s "outbound Telegram only"
  constraint *narrowly* (mirror the tone of the earlier Summarization carve-out — this is not a
  general bot command surface). Long-poll `getUpdates` (using `update_id` as the next `offset`; no
  webhook, consistent with "no servers"). For each update where `reply_to_message.message_id`
  matches a stored `telegram_message_id` **and** `text` is (case-insensitively) "apply":
  - if `apply_url` is set → shell out (`os/exec`, cwd `~/src/marionet`) to
    `npm run marionet -- run --client job-apply "<Part B4 prompt, url substituted>"`;
  - if null → reply in-thread that no direct link was found, so the operator opens Slack manually.
  Run it panic-recovery-per-cycle (like `daemon`) so one bad update never kills the listener, and
  update the `CLAUDE.md` constraint line so the doc doesn't contradict the code.

---

## Open questions / to-dos

- **Operator must supply** `applicant-profile.md` content and `resume.pdf` (B3) before any run works.
- **First run per ATS must be watched + verified** before its compiled skill is trusted (B5).
- **The `eval → ask` vs. replay tension** (B2-note) — accepted for v1; provenance-aware policy or a
  read-only verification tool would resolve it.
- `listen` as its own process vs. `daemon` running both loops — leans toward one process (matches
  the "leave it running" model) but undecided.
- `config/run.config.json`'s `maxCostUsd: 0.15` may be tight for a long multi-field exploration run
  (replays are cheap; the *first* run per ATS is the costly one). Client profiles don't currently
  carry run-config overrides; add if runs hit the ceiling.
- CAPTCHA / bot-detection on the application form itself — separate from the Slack-login problem both
  repos dodge by attaching to a manually-authenticated browser; cross that bridge if it appears.
