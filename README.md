# agent-storm

Web-based multi-folder development environment for running AI coding sessions (Claude, by default) alongside a shell — one pair of panes per git repo / git worktree — plus an embedded VS Code editor per folder. Everything runs locally over your LAN.

## Get started

```bash
npx agent-storm@latest
```

The first run downloads the latest release from GitHub and installs it under `~/.agent-storm`. Every run then starts agent-storm in the background, if it isn't already running, and opens it in your browser. agent-storm updates itself after that, so the command only needs to run again to reopen it.

### From source

```bash
git clone https://github.com/electrovir/agent-storm.git
cd agent-storm
npm ci
npm start
```

Then open the logged localhost URL in your browser.

To run a second, separate instance beside it (say, to debug agent-storm from inside agent-storm), run `npm run start:debug`. It gets its own port (`BACKEND_PORT`), pty daemon (`AGENT_STORM_INSTANCE`), and data folder (`AGENT_STORM_DATA_DIR`, `~/.agent-storm-debug`), which also holds its auth secret and caches. Set those env vars on `npm start` yourself for any other instance.

## Auth

On first launch the backend generates a random bearer secret and prints it once to the terminal:

```
auth secret: 3f9a…
```

Copy that string and paste it into the browser when prompted.

If you lose the secret, delete `~/.agent-storm/server-state/auth-secret` and restart agent-storm.

## Config

User settings live at `~/.agent-storm/settings.json` (YAML and TOML also work, and are converted to JSON on the first save). The settings modal (gear icon, top of the sidebar) edits it in place. A repo can add its own read-only defaults in `.agent-storm/agent-storm.config.ts` (or `.js`, `.json`, `.yaml`, `.toml`) in any folder from the repo up to your home folder. The same file at the repo root defines the repo's bots (see [`@agent-storm/bot`](packages/bot)). Type a TS config with `defineAgentStormConfig` from [`@agent-storm/config`](packages/config). TS and JS configs, and the commands a config sets (`postWorktreeCmd` and `review.initCmd`), wait for your approval in Settings. Once you approve a repo's config file, later versions of it are trusted too: a changed TS or JS config, or a changed command, runs without asking again unless you denied that version.

## Custom providers

A custom provider runs Codex against any OpenAI-compatible API that serves the Responses API, such as Together AI. Admins add one from a thread's model picker, with the **+** button under the provider icons.

### Together AI

<!-- cspell:words kimi moonshotai -->

1. Create an API key in your Together AI account.
2. Open the model picker in a thread's prompt box and click **+** (Add a custom provider).
3. Fill in the form:
    - **Name:** `Together AI`
    - **Base URL:** `https://api.together.ai/v1`
    - **Models:** the Together model ids to offer, one per line, the default first (such as `moonshotai/Kimi-K3.1-Pro`). The picker shows each one by the name Together's model list gives it.
    - **Extra request fields:** `{"max_output_tokens": 131072}`
    - **API key:** your Together API key.
4. Click **Add**.

The extra request field matters. Codex doesn't say how long a reply may be, and Together then stops every reply at 2,048 tokens, thinking included. A long turn fails with `Incomplete response returned, reason: max_output_tokens`. The value is only a ceiling, so any large one works.

List only models Together runs serverless. A model that needs a dedicated endpoint fails with `Unable to access non-serverless model`.

## Built-in skills

Every Agent Storm thread gets the `agent-storm` plugin's skills: `/agent-storm:start-worktree` (start work in a new worktree), `/agent-storm:open-worktree` (the same, then open a PR), and `/agent-storm:open-pr` (review, commit, and open a PR). They also work in plain Claude Code, making the worktree with `git worktree add` and reading the repo's `postWorktreeCmd`, `reviewSkill`, and `triageSkill` with [`@agent-storm/config`](packages/config)'s `agent-storm-config` command.

To turn them on for everyone in a repo, including people who don't run Agent Storm, add this to the repo's `.claude/settings.json`:

```json
{
    "enabledPlugins": {
        "agent-storm@agent-storm": true
    },
    "extraKnownMarketplaces": {
        "agent-storm": {
            "source": {
                "repo": "electrovir/agent-storm",
                "source": "github"
            }
        }
    }
}
```

To install them for yourself instead, run `/plugin marketplace add electrovir/agent-storm`, then `/plugin install agent-storm@agent-storm`, in Claude Code. Agent Storm threads use their own copy of the plugin either way, so an installed copy doesn't list the skills twice.
