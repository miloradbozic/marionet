# marionet

A testbed for fully agentic solutions: an agent with the same access a human operator would have — files, shell, browser, apps — and the latitude to decide how to use it.

The name is a deliberate inversion of Puppeteer: a puppet on strings is *controlled*; this one isn't.

## Goal

Explore how far an agent can go when it isn't boxed into a narrow tool API — what it can accomplish, and where giving it broad access actually breaks down in practice (safety, reliability, judgment).

## Ground rules

- Shell commands (including sudo) run unattended by default. A denylist still pauses for confirmation: disk-destroying commands (rm -rf /, mkfs, dd to a disk device), fork bombs, shutdown/reboot, piping a remote script straight into a shell, and `git push` to a remote.
- No evading anti-automation or anti-bot detection (e.g. stealth browser plugins, spoofing `navigator.webdriver`). If a flow needs SSO login, authenticate manually in a plain browser first, then have the agent attach to that session.
- Outside of shell: treat irreversible or high-blast-radius actions — sending messages, completing payments, GUI/desktop control — as requiring a human checkpoint, even though the agent could technically do them unattended.
- Log what the agent did and why it chose to, well enough that a run can be reconstructed after the fact.

## How it works: learn once, replay cheap

The first 30 runs (about 15 model turns each, 53% *self-reported* success) showed that runs succeeded in proportion to how much knowledge had moved out of the model and into artifacts. So marionet now does that itself:

1. **Explore.** The first time a task is seen, the full agent loop runs under supervision, grounded by accessibility-tree snapshots. The goal is a clean recorded trajectory, not just a finished task.
2. **Compile.** The successful trajectory is distilled into a Markdown playbook of the system's quirks and **parameterized skills**: declarative steps with semantic locators and post-condition assertions.
3. **Replay.** Later runs execute skills deterministically, with no model calls, verified by assertions.
4. **Self-heal.** When a step breaks (redeploy, redesign), the model wakes up for that step only, re-discovers the element, patches the skill and resumes.

A run counts as a success only if a read-only check, run by the loop and not by the model, confirms the result in the system of record. Full design and roadmap in [DESIGN.md](DESIGN.md); the longer-term redesign spec is in [REINVENTION.md](REINVENTION.md).

## Usage

```
npm install
npm run marionet -- run "list the files in workspace/ and tell me what you see"
npm run marionet -- compile                       # turn the latest run into skills
npm run marionet -- skills                        # list compiled skills
npm run marionet -- replay <skill> --param k=v    # replay without the model (--csv for batches)
npm run marionet -- last                          # duration, cost, LLM turns, replay or not
```

`--client <name>` keeps skills and memory per client system.

For tasks that need the browser tool, start Chrome yourself first (so the agent attaches to an already-authenticated session instead of triggering a fresh, automation-flagged login):

```
google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/marionet-chrome
```

Log into whatever sites the task needs in that window, then run marionet.

Permission rules live in `config/policy.json5`; run settings (model, turn/cost ceilings, MCP server list) in `config/run.config.json`. Every run is logged under `runs/<run-id>/`.

If a run gets killed (Ctrl-C, crash) before it finalizes, `events.jsonl` still has the full history but `transcript.md` never got written. Render it after the fact:

```
npm run marionet -- transcript            # latest run
npm run marionet -- transcript <run-id>   # a specific one
```

## Status

v2: the explore, compile, replay, self-heal loop is implemented (design phases 1–5 in [DESIGN.md](DESIGN.md)): verified outcomes, accessibility-tree snapshots, client profiles with merged memory, the trajectory compiler, and the replay engine with self-heal. Dogfooded on real back-office work in a PIM (Akeneo).

Not yet built: the Docker-sandboxed shell with an effect-based policy (phase 6, [PHASE6-DOCKER-SANDBOX.md](PHASE6-DOCKER-SANDBOX.md)) and GUI/desktop control. Work from the redesign spec (read-only verification, skill lineage, anchor stability scoring, human-demonstration capture) is in progress on `feat/reinvention-phase1`.
