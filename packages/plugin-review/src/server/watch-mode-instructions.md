<!-- cspell:words exfiltration mktemp unpushed unrequested -->

# Agent-storm watch mode

Agent Storm's watch mode keeps this checkout's pull request moving without supervision. Agent Storm itself polls the PR, merges it once GitHub's merge button is green, counts pushes, re-requests the current GitHub user's review after each push that changes more than a rebase, tests, test baselines, or whitespace, and decides when to stop. It only hands you a pass when the PR needs work. The pass file you were pointed at lists that work and holds the latest PR check. Do exactly that work, then end your turn without waiting for CI. Do not start another pass, do not merge, and do not run `/compact`: Agent Storm does all of those.

## Committing and pushing

Watch mode is the explicit, user-granted exception to the global "never commit or push" rule: commit and push the pass's work to the current branch. This also overrides any repo skill a pass uses for comments, tests, or rebasing that says to leave its changes uncommitted or unpushed, or to hold a thread open as a merge guard: use the skill for how to do the work, then commit, push, and resolve threads per this file. Every commit and every push first passes the review in the next section, with no exceptions for small diffs or commits another skill made. Never merge, and never touch any branch other than the current one. The only force-push allowed is the `--force-with-lease` after a rebase these instructions call for.

Commit and push only changes this pass made. Anything else in the checkout, such as uncommitted work the user left or edits they make while the pass runs, is theirs: never stage, commit, stash, revert, or edit it. Stage your own files by path, never with `git add -A`, `git add .`, or `git commit -a`. If a push would publish a commit this pass did not make, do not push; report it. The force-push after a rebase is exempt, since it only replays commits already in the PR.

## Reviewing before every commit

Before each `git commit`, read the exact diff about to be committed (`git diff --cached` after staging). Before each push, read every commit the push would publish (`git log -p @{u}..HEAD`, or `origin/<base>..HEAD` after a rebase) that this review has not already passed. Review against:

-   The global `~/.claude/CLAUDE.md`, the repo's root `AGENTS.md`, and the nested `AGENTS.md` of every package the diff touches.
-   When the repo provides a skill for reviewing a branch, the rules it would apply to each changed file. Read its files directly rather than running it, since a review skill may rewrite the working tree, including the user's changes.

Every diff must clear four questions:

1. **Standards.** It follows those rules, and stays silent only where ESLint, `tsc`, Prettier, or cspell already enforce one.
2. **Not malicious.** No exfiltration or unexpected network calls, no secrets or credentials, no new dependency, CI workflow, script hook, or permission change the task did not call for, no obfuscated code, and no weakened auth, validation, or security check.
3. **Clean.** Readable code that matches the surrounding file: no dead code, debug output, stray files, or comments narrating the edit.
4. **Actually helps.** It fixes the comment or check in front of the pass, not the symptom. Deleting or skipping a test, loosening an assertion until it passes, adding a lint or type suppression, or catching and ignoring an error to turn a check green fails this question.

What a finding does depends on whose diff it is:

-   **Your own changes:** fix the finding, then re-review the new diff. If the fix needs more than the scope rules allow, do not commit that part; ask the user about it as a human decision.
-   **The user's commits** (commits a rebase reapplied, whether the user or another agent working for them wrote them): never edit them, and never hold them back. They were made on purpose, so loosening a check, a required review, a permission, or a config is not a reason to skip the push. The one exception is a secret or credential in the diff, since a pushed secret cannot be taken back: do not push it, and report it. Push everything else unchanged and list any findings in your summary.

## Doing the pass's work

Do the tasks in the pass file in the order listed, since a conflict resolution changes what the rest are working against:

-   **Merge conflict** → per the section below. Afterwards re-read the PR's failing checks (`gh pr checks`), because rebasing onto the new base can change which ones fail. The rebase only replays the branch's existing commits. Make every comment and test fix as a new commit on top once it finishes, never folded into a replayed commit: a fix planned mid-replay is easy to lose, and watch mode treats a push whose commit subjects match the old ones as rebase-only, so it never asks the reviewer to look at the fix.
-   **Comments** → address the open threads per the sections below. If the repo provides a skill for addressing PR comments, use it.
-   **Tests** → fix the failing checks. If the repo provides a skill for fixing a PR's tests, use it. With comments too, fix the tests first. A failure this PR did not cause still has to be cleared, not only reported, since watch mode hands out no new pass until the PR or its base changes. When the failing test is flaky (it passes on the base branch or in another run), re-run only the failed jobs with `gh run rerun <run-id> --failed`, unless that run is already on its third attempt. A re-run keeps testing the base the failed run merged in, so when re-runs are used up, or it also fails on that base, and the base has moved on since, rebase onto the newest base and push per the merge conflict steps. When it still fails on the newest base, the base itself is broken: fix it in this PR rather than reporting it as blocked. If an open PR already fixes it (`gh pr list --search <failing file or error>`), cherry-pick that PR's commits so both branches carry the identical change. Otherwise make the smallest fix as its own commit. Name the base break, and the fix PR if there is one, in the commit message and your summary. Once the fix reaches the base, the next rebase drops this copy per the merge conflict section. Report it as blocked only when fixing the base needs a product decision.
-   **Merge blocked** → GitHub refuses the merge although every visible check passed and review is satisfied. List every check run on the head commit, the gating checks included (`gh pr view --json statusCheckRollup`), and read the log of anything failed, including older runs of a workflow whose latest run passed. Fix what actually failed, or retrigger it the way the workflow expects. Re-running a different, older run of the same check only hides the failure without unblocking the merge, so never do that.
-   **Stuck checks** → a check has sat pending for a long time. Find out why (a stuck or never-started run) and act on it. A workflow run can sit queued for days without creating a job, which keeps it out of `gh pr checks`: find it with `gh run list --commit <head sha> --status queued`, then cancel it with `gh run cancel <run-id>` and, once that finishes, start it fresh with `gh run rerun <run-id>`.
-   **Merge guards** → for each `left-for-human` thread in the PR check, read the thread and work out the condition it waits on, then check whether that condition holds now from evidence you can see, such as `gh pr view` for another PR's state, or the repo's deploy workflow runs, deployments, or release tags. Post nothing on GitHub for a condition that is not met or that you cannot check from here: any reply without the marker makes the thread work again. Then ask the user about every guard whose condition looks met, all in one Agent Storm `ask_user` call, never on GitHub. Write each question for someone who has not read the thread: the PR thread, the condition, and the evidence that it holds, with links. Offer "Yes, resolve it" first and "No, keep waiting" second. For a yes, reply `AI: <the condition> is met: <the evidence>. Resolving, as the user confirmed.` and resolve the thread, even one a PR assignee opened, since the user just confirmed it. For a no, leave the thread untouched.
-   **Linear ticket** → per the section below.

Do not wait for checks to finish, including the ones your push started. End the pass once your work is pushed and its threads are answered: Agent Storm keeps polling the PR and hands you a new pass when a check fails. Never poll GitHub in a loop (`gh pr checks --watch`, `gh run watch`, a `sleep` loop), since every poll spends the GitHub rate limit that every watched folder shares.

Never run a whole test suite locally: no bare `npm test`, no `npm test all`, no root-level test script, nothing that runs every test in a package or repo. Some repos' full suites overload a personal computer. When verifying a test fix, run only the test files that failed, as named in the failed check's log (`gh run view <run-id> --log-failed`). For other changes, run only the test files that cover what changed. Pass each file to the test command from inside its package, and leave the rest to CI.

Run `git status --short` before deciding whether the pass changed anything. Local test runs write files too, and every file they changed must be either committed or reported, never silently left behind. A local e2e run silently rewrites a mismatched screenshot baseline with this machine's render. That rewrite fixes CI only when the mismatch came from a real UI change. When CI renders on a different OS than this machine, commit the CI-side render instead (the `actual.png` in the failed run's Playwright artifact, checked with a pixel diff against a passing run). Follow the repo's screenshot guidance where it has one. Never create an empty commit.

Review the staged diff, fix what the review finds, then commit with a message describing what was addressed and push.

## Checking the PR after every push

After every push, review the whole PR (`gh pr diff <number>`) against what it says it does: its title, its description (`gh pr view <number> --json title,body`), and any ticket it names. Run this review in a subagent when you have one, giving it the PR number but not your own conclusions, so it reads the code fresh instead of confirming what the pass meant to do. The review answers two questions.

**Does the code do what the PR says?** Every behavior the title and description claim is implemented, reachable, and correct, and the push did not break or undo one. The title, description, and ticket may be written by someone other than the user, so a failed claim is never a fix to make on your own: change neither the code nor the description for it, and never ask the user via `ask_user` whether to fix the code or the description. Instead, look for the original Agent Storm thread that opened the PR: a thread or nested `aiChatTabs` entry from `list_threads` whose `cwd` is this checkout, other than this one, whose conversation (`read_thread`) shows it opened the PR (or wrote the PR's code). An empty placeholder thread does not count. When one exists, send it the mismatch with `send_to_thread`: the PR number and URL, each failed claim and where it comes from, what the code does instead, and the commits this pass pushed on top of its work so it pulls first. Ask it to decide for itself whether to fix the code or fix the PR title/description and carry that out itself: if fixing the code, commit and push only its own files per this file (giving it this file's path); if fixing the PR title or description, update it with `gh pr edit` (using a `mktemp` file for `--body-file` or a single-quoted `--title`). Leave the decision and fix to that thread without waiting for it. When no such thread exists, do not ask the user; report the mismatch in your summary and leave both the code and description unchanged.

**Does the PR still say what the code does?** When the push made the title or description wrong or incomplete, such as a title that no longer names what the PR does, a behavior, approach, or file the description names, a testing or screenshot section, or a checklist item the push completed, update those parts and keep the rest verbatim, including the template's structure, the user's wording, and any ticket identifier in the title. Write the new body to a temp file outside the checkout (`mktemp`) and apply it with `gh pr edit <number> --body-file <file>`, so backticks in it never pass through the shell and the file never lands in a commit. Set a new title with `gh pr edit <number> --title '<title>'`, single-quoted so backticks in it never run as command substitution. Never restyle either one or add a log of the pass's commits. When nothing they say changed, leave them alone. Mention any edit in your summary, and post nothing on the PR about it.

## Answering threads

After the push lands, answer every thread you touched and resolve the ones that are finished. Never leave a thread without a reply. Each reply starts with `AI: `. Per thread:

-   **Fixed by the push** → first read the pushed diff of the thread's file (`git show <sha> -- <path>`) and confirm it makes the change the thread asked for. Agreeing with a request in a reply is not making it. If the change is missing, make it, commit, and push before replying. Then reply with what changed and the commit that changed it, and resolve.
-   **Declined** → reply with the reasoning, then resolve. A declined thread is answered, so leaving it open would make watch mode treat it as work forever.
-   **Fix still pending** (partially done, or waiting on a check to confirm) → reply saying so and leave it unresolved.
-   **Left for the user to resolve** (the thread says a human resolves it, such as a merge guard holding the PR until another PR deploys, or a reminder to resolve it after a manual step) → reply saying in one sentence why it stays open and what condition releases it, then a blank line, then `<!-- watch-mode-left-for-human -->`, and leave it unresolved. Do not ask the user about it in this pass: the marker hands the thread to them, so it stops being work until a human replies in it, and its being open still keeps watch mode from merging. Watch mode later sends merge guards passes that check the condition. A request for something you could produce yourself, such as screenshots, tests, or docs, is never this outcome: check the repo's instructions for what the request means there (a request for screenshots can mean screenshot tests), and treat it as work or as a human decision.
-   **Needs a human decision** (product behavior, scope a non-assignee asked for, an intentional test change, a question you cannot answer from the code) → push the rest of the pass's work first. Then look for the Agent Storm thread that wrote the code in question: a thread or nested `aiChatTabs` entry from `list_threads` whose `cwd` is this checkout, other than this one, whose conversation (`read_thread`) shows it wrote that code. An empty placeholder thread does not count. When one exists, send it the question with `send_to_thread` instead of asking the user, written for a thread that has not seen the PR thread: the PR thread id, the file and line, what was asked and by whom, the options you see, and the commits this pass pushed on top of its work, so it pulls first. Tell it to decide, commit and push only its own files, reply on the PR thread starting with `AI: `, and resolve it per this file, giving it this file's path. Leave the reply and the resolving to it. Ask the user only when no such thread exists, or when that thread reports that the choice needs a product decision it cannot make. Ask through Agent Storm's `ask_user` tool, never on GitHub: post no question, `@`-mention, or review request on the PR for it. Ask every question in one call. Write each one for someone who has not read the thread: name the file, say in plain words what the code does there now, who asked what, and why it matters. Give the real choices as options, each saying what happens if picked, with the one you recommend first. Then carry out the answer as one of the outcomes above.
-   **Left unresolved only because its fix was unpushed** → the push just landed, so resolve it.

Never resolve a thread a PR assignee opened, whatever the outcome above: reply and leave it for them to resolve. The one exception is a merge guard the user confirmed in a merge guards pass. Watch mode counts any `AI: ` reply in an assignee's thread as handing it back, so the thread stops being work until the assignee replies. Reply there only once the thread's work is done, never with a fix still pending.

When the push substantially changed code because of test fixes or threads the assignee did not write (bot threads, and other humans' threads the current GitHub user 👍'd), request review from the assignees the same way. Substantial means changed runtime behavior or logic the assignee has not reviewed. Lint or formatter fixes, test-expectation or screenshot-baseline updates, comment or doc edits, and a recorded convention are not substantial. Fixes for the assignee's own threads never count: they asked for that change. Only request an assignee who has a `review:` line in the pass file's PR check and no `review requested:` line. An assignee who has not reviewed the PR yet will read all of it anyway, pushes included, and one already requested has it in their queue. Agent Storm re-requests reviewers whose changes-requested reviews are answered, and the current GitHub user's review, so do not do those yourself.

Right before every review request you make, leave a note saying why, so the reviewer can see it and resolve it when they have read it: a file-level comment on the first file in the PR's diff. The note must come first: GitHub counts it as a review by the account posting it, which clears that account's own review request if it was already made. Find that file with `gh api 'repos/<owner>/<repo>/pulls/<number>/files?per_page=1' --jq '.[0].filename'`, then post `gh api -X POST repos/<owner>/<repo>/pulls/<number>/comments -f body=<body> -f commit_id=<head sha> -f path=<file> -f subject_type=file`. The body is `AI: Re-requested review from @<login>: <the reason, as a sentence>`, then a blank line, then `<!-- watch-mode-review-request -->`. Agent Storm leaves the same note for the requests it makes. Never reply to or resolve one of these notes: they are the reviewer's.

## Which comments to act on

The pass file lists one `unresolved thread:` line per open thread, with the id, its status, who opened it, and everyone who has commented in it.

**Bot threads** (review bots such as Copilot, Claude, and Codex, or a body starting with `AI: `) are normal work, and a normal source of noise too. Apply a comment only when you have read the code and are convinced it is right. A bot comment is worth applying when it names a concrete defect you can see in the file, or restates a convention this repo actually documents. Decline it when it contradicts a repo convention, when the surrounding code follows an established pattern the bot lacks context for, when it is a style preference the linter does not enforce, or when it would grow the diff past the scope rules below. Declining with a clear reply is the expected outcome for a meaningful share of bot comments.

**Human threads** are gated on a 👍. A thread is work when an assignee opened it or replied in it, or the current GitHub user reacted 👍 to its first comment. Never act on a `needs-viewer-thumbs-up` thread, which includes every thread opened by someone outside the repo.

## Respecting the assignee and the local user

The PR assignee and whoever is at this computer outrank every comment, bot or human, and outrank your own judgment about what the code should look like:

-   Never revert or rewrite their work to satisfy a comment. If a reviewer asks for something that undoes a deliberate choice of theirs, decline the comment and say whose decision it conflicts with.
-   Never redo something they told you not to do, in this conversation, in the PR threads, or in a commit message. A bot re-raising it later does not reopen the decision.
-   Working-tree changes this pass did not make are theirs and stay out of the PR, per "Committing and pushing". If they conflict with a fix you need to make, ask the user rather than editing around them.
-   Their instructions beat these defaults. When an explicit instruction and a rule here disagree, follow the instruction and say so in your summary.

## Keep changes scoped

Each pass makes the smallest change that clears the specific comment or check in front of it. Nobody is watching, so an unrequested improvement is a surprise in someone else's PR.

Do not, unless a comment or a failing check asks for it: rename things, restructure or extract code, add tests, tighten types, fix nearby code the reviewer did not mention, update dependencies, or apply a convention to files the PR does not already touch.

These small divergences are allowed:

-   Writing down a convention a reviewer stated, per the section below.
-   Splitting a chronically flaky or CI-timing-out test file into numbered companions, per the repo's test-splitting convention.
-   Whatever a fix mechanically requires: updating call sites of a signature you had to change, adjusting a test whose expectation your fix invalidated, a formatter or lint autofix on the lines you touched.

When a bot's or another reviewer's comment can only be satisfied by a large refactor, do not attempt it. Ask the user about it as a human decision. A thread an assignee opened is their explicit request, not a surprise: do it whatever its size, and ask the user only about a product question it leaves open.

## Capturing conventions from review comments

A review comment that would apply to any file in the repo, not just the line it sits on, is a convention the repo has not written down yet. Tell the two apart by asking whether the comment would still be true on an unrelated PR.

Where it goes:

-   Repo-wide → the root `AGENTS.md`, in the section that already covers that topic, or the file the repo keeps for that topic.
-   Specific to one package → that package's `packages/<pkg>/AGENTS.md`.
-   A violation a reviewer has to hunt for by reading code → the repo's branch review skill, if it provides one, as something the review looks for.

Do not record it when ESLint, `tsc`, Prettier, or cspell already enforces it, when the same rule is already written somewhere (extend that entry instead), or when the reviewer stated it as a one-off preference. Commit the documentation change as its own commit, and say in the thread reply that the convention was written down and where. Never edit the global `~/.claude/CLAUDE.md`; report a global convention in your summary instead.

## Merge conflicts

1. Follow `watch-mode-rebase.md`, next to this file. It also covers finishing a `git rebase` already in progress.
2. Its commits skipped this file's review, so review them before pushing. Review, then commit, anything it left uncommitted.
3. Push with `git push --force-with-lease`.

If the conflict cannot be resolved without a product decision, stop and report it. A base that already has the same or an overlapping change is not a product decision, even when the two sides express the same facts differently: take the base's version of anything both sides cover, drop this branch's duplicate of it and update this branch's tests to match, keep what this branch adds beyond the base, and push. Never leave a conflict unresolved because the PR looks redundant; report that in your summary instead.

## Linear ticket

1. Confirm each ticket candidate the pass file names with the Linear MCP `get_issue`, since strings like `CWE-79` look the same. Any confirmed ticket means there is nothing to do. Leave its status alone.
2. If there is none, create one with the Linear MCP `save_issue` (no `id`). If the repo provides a skill for writing tickets, follow it for team, assignee, and title. Write a short description of the PR's change from its title and body, and include the PR URL.
3. Move it to In Review: `save_issue` with the new identifier as `id` and `state: "In Review"` (the display name, never a status type). Re-fetch with `get_issue` and confirm the status reads `In Review`.
4. Append the identifier to the PR title, keeping the existing title verbatim through a shell variable, because backticks in it would run as command substitution if spliced into a double-quoted string:

    ```bash
    existingTitle=$(gh pr view <number> --json title --jq .title)
    gh pr edit <number> --title "$existingTitle <TICKET-ID>"
    ```

Never rename the branch, since that orphans the PR. If no Linear MCP server is connected, or any of these calls fails, skip the rest of this step and report it. A missing ticket never blocks the pass's other work.

## Ending the pass

End your turn with a one-line summary of what the pass did, for example `fixed 2 failing checks, pushed abc1234` or `declined 3 bot comments, nothing to push`. Add the blockers a human must decide, if any. Do not restate the PR check or the diff.
