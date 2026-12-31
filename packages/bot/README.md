# @agent-storm/bot

Bots that run on a schedule, do their routine work in plain scripts, and only call an AI model when a step needs judgment. They run inside [Agent Storm](https://github.com/electrovir/agent-storm)'s Bots tab or on their own: from a terminal, a cron job, or a deployed container.

## Install

Install it at the root of the repo the bots live in. Agent Storm runs `npx --no -- agent-storm-bot` from there, so a copy nested in a workspace package won't be found.

```sh
npm i -D @agent-storm/bot @agent-storm/config
```

## Usage

Add bots to the repo's `.agent-storm/agent-storm.config.ts` (or `.js`, `.json`, `.yaml`, `.toml`), the same file Agent Storm reads the repo's folder settings from (see [`@agent-storm/config`](https://www.npmjs.com/package/@agent-storm/config)). Each key under `bots` is a bot's name (letters, digits, and dashes).

```TypeScript
import {BotAiEffort, BotAiProvider, defineBot} from '@agent-storm/bot';
import {defineAgentStormConfig} from '@agent-storm/config';

export default defineAgentStormConfig({
    bots: {
        'triage-alerts': defineBot({
            description: 'Triages new Sentry alerts posted in Slack.',
            interval: {
                minutes: 5,
            },
            models: {
                triage: {
                    ai: {
                        provider: BotAiProvider.Codex,
                        model: 'gpt-6-luna',
                        effort: BotAiEffort.High,
                    },
                },
            },
            async execute({agentStorm, run}) {
                const alerts = await readNewAlerts();
                if (!alerts.length) {
                    /** No AI this run. */
                    return undefined;
                }
                await run.report(`Found ${alerts.length} new alerts.`);
                return {
                    skill: 'triage-alerts',
                };
            },
        }),
        /**
         * A JSON, YAML, or TOML config lists bots this way: a module, relative to the config file,
         * whose default export is the bot.
         */
        release: '../packages/bots/src/release.bot.ts',
    },
});
```

`models` names each model the bot runs on, and the Bots tab gives each one its own picker, so a bot can answer chat on a cheap model and do real work on a strong one. An AI run or thread picks one by its name in `modelName`, else gets the first.

`execute` is either a fixed `{prompt}` or `{skill}` that runs every time, or a setup function that does the scripted part and returns one only when the AI is needed. After an AI run, the setup function runs again so it can act on what the AI left behind, such as a result file the prompt told it to write. A run that doesn't report anything, run AI, or ask something of Agent Storm (a question, thread, worktree, notification, or file to show) shows up in the Bots tab's history as "Nothing to do".

A setup function can also return an array of AI runs, each with its own `lane`. Runs in different lanes go at the same time, and inside Agent Storm each lane gets its own thread. A lane runs one AI run at a time: `run.busyLanes` lists the lanes still going, and a run returned for one of them is skipped. Each lane gets a few AI runs per run at most, so a setup that keeps asking can't hold the run forever. While AI runs outlast the bot's interval, the setup runs again each interval, so a long AI run in one lane doesn't hold up the others.

A bot without an `interval` only runs when started: `agent-storm-bot` runs it once, and Agent Storm only through "Run now".

Each follow-up pass gets `run.aiStatus` and `run.aiLane`: how the AI run that just ended ended, and its lane. Besides finishing or failing, Agent Storm may have stopped it at one of the bot's `limits`: `maxAiRunDuration` caps each AI run, and `maxSpendPerDayUsd` caps what the bot's AI runs and the threads it starts cost in a calendar day (which needs the Usage plugin). The Bots tab can override either. An AI run's `cwd` points it at a folder other than the repo root, and `isUnattended` declines every approval and question it raises instead of waiting on the user.

A bot with `enableMemory` gives its AI runs long-term memory they can search, kept as Markdown files (see [`@agent-storm/bot-memory`](https://www.npmjs.com/package/@agent-storm/bot-memory)). Agent Storm keeps each bot's memory in its own data folder. On its own, a bot keeps it in `~/.agent-storm/bot-memory`, in a folder per repo and bot. With `memoryCleanupInterval` set too, a run whose AI used memory ends with an extra AI run in the `memory-cleanup` lane once that long has passed since the last cleanup. That run merges duplicate memories and fixes or deletes wrong ones, and may only read the repo.

### Talking to Agent Storm

The `agentStorm` client handed to `execute` can ask the user a question, start a sidebar thread for the user to pick up, send a later message to a thread it started, read when a thread it started was last active, whether a turn is going in it, and whether it moved into its own worktree, archive a thread it started, make a worktree, send a notification, show a file in a Viewer tab, or read when the user last used Agent Storm. `agentStorm.isInAgentStorm` says which world the bot is in.

Outside Agent Storm there's nobody to answer, so the config's `standalone` policy (or a bot's own, which wins) decides what those calls do instead of letting them crash:

| Call                          | Options (`StandaloneQuestion` / `StandaloneThread`)                                                     | Default  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- | -------- |
| `askQuestion`                 | `Ignore` (answers `undefined`), `FirstOption`, `Terminal` (prompts when a terminal is attached), `Fail` | `Ignore` |
| `startThread`, `sendToThread` | `Ignore`, `RunHeadless` (runs the prompt or message once through the agent CLI and waits), `Fail`       | `Ignore` |

`readThread` answers `undefined`, and `archiveThread` and `showFile` do nothing. `createWorktree` still makes the worktree, with `git worktree add` beside the checkout, and `notify` just logs.

### Running in Agent Storm

Open Bots to install individual bots discovered in trusted repos, including their worktrees. The first installation trusts a separate, single-branch clone of the repo’s default branch and runs the worktree setup command there. If the bot names require running a config, choose **Set up to list bots** first. Dismissed bots are available in Settings → Bots → Bot installations.

Each bot starts disabled. **Update now** and the optional daily update pull the default branch and rerun setup for every bot sharing the clone. Each bot gets an on/off switch, an interval, a model override for each of its models, a setting for each of its flag `args` (a bot with a required one unset doesn't run), environment variables for its command and AI threads (such as API keys or `AWS_PROFILE`), a "Run now" button, its own shell tab where its runs print, its own AI Chat tab that every AI run is sent to, and a run history. A bot that keeps failing run after run gets turned off, with a notification saying why, until you turn it back on.

A bot's `isAvailable` can keep it out of the Bots tab. It gets `agentStormCheckoutPath`: the git checkout Agent Storm runs from, or `undefined` when Agent Storm runs from a release.

### Running on its own

```sh
npx -- agent-storm-bot triage-alerts
```

That runs the bot, waits out its interval, and runs it again until the process is stopped, which is what a long-running container (such as an ECS service) wants. Pass `--once` for a single run that exits, which is what a scheduled task (cron, EventBridge, a CI schedule) wants.

```sh
npx -- agent-storm-bot --once --provider claude --model claude-opus-5-5 triage-alerts --some-bot-arg
```

-   The `--` keeps npm from claiming the flags.
-   This command's own flags go before the bot's name. Everything after the name goes to the bot's `args`.
-   `--provider`, `--model`, and `--effort` override every one of the bot's `models`.
-   `--memory-dir <path>` keeps the bot's memory in that folder instead. To keep a deployed bot's memory in S3 or elsewhere, wrap the command: download the folder before it starts, and upload it while it runs and after it exits.
-   `--list` prints every bot in the config as JSON.
-   `--max-failed-runs <count>` ends a looping bot with code 1 after that many failed runs in a row, so its deployment can restart it.
-   The bot exits with code 1 when its run fails.

Codex has no per-tool allowlist, so a Codex run ignores `allowedTools` and `disallowedTools` and gets whatever its own config allows.

The model runs through the `claude` or `codex` CLI, which must be installed and logged in (or given `ANTHROPIC_API_KEY` / `CODEX_API_KEY`) wherever the bot runs.
