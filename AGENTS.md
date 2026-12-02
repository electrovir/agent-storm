# agent-storm

## Notes

-   Don't create or use `.claude/launch.json` — rely on the user's running `npm start` instead.
-   Element-vir components emit custom events via `defineElementEvent` and `dispatch(new events.X(detail))`.

## Editing this repo

The user is usually running agent-storm itself from this checkout, and it restarts on file changes. Every write you make interrupts their session, so minimize the number of write operations rather than the size of each one.

-   Work out the complete set of changes first, then apply them together: batch all edits into a single message of parallel tool calls, and prefer one full-file `Write` over a sequence of `Edit`s to the same file.
-   Never write to this checkout directly. Every code change, including a one-line edit that needs no iteration, goes first to a copy of the affected files in a scratch directory outside the repo (e.g. under `/tmp`). Get it right there, then apply the verified result here in one pass.
-   Before applying anything to this checkout, ask the user through the question tool (`AskUserQuestion`) whether they're ready, so Agent Storm shows the thread as waiting on them. This holds for changes made in a worktree too. Never end a turn with a printed "let me know when you're ready" instead.
