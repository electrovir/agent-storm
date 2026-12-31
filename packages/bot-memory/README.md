# @agent-storm/bot-memory

Long-term memory for [`@agent-storm/bot`](https://www.npmjs.com/package/@agent-storm/bot) bots. It works with any AI provider, and keeps working long after a bot has more memories than fit in a prompt.

## Install

Install it beside `@agent-storm/bot`, at the root of the repo the bots live in.

```sh
npm i -D @agent-storm/bot-memory
```

## Usage

Turn on a bot's `enableMemory`. Every AI run then gets three MCP tools: `search_memories`, `save_memory`, and `delete_memory`. It also gets instructions to search before it works and to save what a later run would want to know. The instructions list the ids and titles of the memories searches return most, so a run knows what its memory holds before it searches.

Set the bot's `memoryCleanupInterval` to have it clean up its memory now and then: an extra AI run merges duplicate memories and fixes or deletes wrong ones.

```TypeScript
import {BotAiProvider, defineBot} from '@agent-storm/bot';
import {defineAgentStormConfig} from '@agent-storm/config';

export default defineAgentStormConfig({
    bots: {
        'triage-alerts': defineBot({
            description: 'Triages new Sentry alerts posted in Slack.',
            models: {
                main: {
                    ai: {
                        provider: BotAiProvider.Claude,
                        model: 'claude-opus-5-5',
                    },
                },
            },
            enableMemory: true,
            execute: {
                skill: 'triage-alerts',
            },
        }),
    },
});
```

The runner gives each bot its own memory folder. Agent Storm keeps it in its data folder. `agent-storm-bot` keeps it in the folder its `--memory-dir` names, else under `~/.agent-storm/bot-memory`.

Each memory is a Markdown file named by its id. The file starts with a front matter block holding `title:` and `tags:`, then the body. You can read, edit, add, or delete these files by hand. A file is only a memory when its name is lowercase letters and digits joined by dashes, ending in `.md`.

Search matches any of the query's words, and word forms match each other, so `deploys` finds `deploying`. A match in a memory's title ranks above one in its tags, and either ranks above one in its body.

## Keeping memory somewhere else

To keep a deployed bot's memory in S3 or another store, wrap `agent-storm-bot`: download the store into a folder, run the bot with `--memory-dir` set to it, and upload the folder while the bot runs and after it exits. Mirror deletes too, such as with `aws s3 sync --delete`, or deleted memories come back.

The index checks each file's modification time and size, so a download that doesn't keep modification times makes the first run re-read every file once.

## How it works

The Markdown files are the only source of truth. A SQLite full-text index, `memory-index.sqlite`, sits beside them as a cache:

-   Memory starts with a run's first AI run, so a run with nothing to do never touches the folder.
-   On start, the bot reads the index, lists the folder, and re-reads only the files whose version changed. A missing, corrupt, or outdated index is rebuilt from the files.
-   Each save or delete reaches the folder right away. The index is saved when the run ends, and only when something changed.
-   Two runs that save the index at the same time can't lose memories: the next run finds every file the index disagrees with and re-reads it.
-   The index counts how often searches return each memory, which orders the list in the instructions. A rebuilt index starts every count over. The cleanup run's searches don't count.
-   `memory-cleanup.json` holds when the memory was last cleaned up.

The bot serves the tools on a localhost port that only accepts a random token. The model's CLI starts a small stdio MCP server that forwards each call there, found through a connection file only your user can read. Outside the bot's runs, such as when someone types into the bot's thread in Agent Storm, the tools answer that memory is unavailable.

Like any `mcpServers`, memory makes a standalone Claude run ignore the repo's `.mcp.json`.
