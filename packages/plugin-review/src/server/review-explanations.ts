// cspell:word cdup

import {busyPaneStatuses, ThreadOrigin} from '@agent-storm/common';
import {waitUntil} from '@augment-vir/assert';
import {extractErrorMessage, getOrSetFromMap, log} from '@augment-vir/common';
import {reviewBranchPrefix, tryGit} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {readdir, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {checkValidShape} from 'object-shape-tester';
import {reviewFileExplanationsShape} from '../review-api.js';
import {isSafeBranchName} from './branch-name.js';
import {readReviewComments, type ReviewCheckout} from './review-comments.js';
import {readReviewBuild} from './review-host.js';
import {readReviewThreadStatus} from './review-threads.js';

const checkoutHeadArgs = [
    'rev-parse',
    '--abbrev-ref',
    'HEAD',
] as const;

async function readReviewCheckout(folder: string) {
    const [
        ,
        branch,
        ,
        gitDir,
    ] =
        /**
         * Matches the line endings exactly instead of `.trim()`, which would strip whitespace that is
         * part of the path.
         */
        /^([^\r\n]+)(?<lineEnding>\r?\n)(.+)\k<lineEnding>$/s.exec(
            (await tryGit(folder, [
                ...checkoutHeadArgs,
                '--absolute-git-dir',
            ])) || '',
        ) || [];
    return branch && gitDir
        ? {
              branch,
              gitDir,
          }
        : undefined;
}

async function readReviewCheckoutWithRoot(folder: string): Promise<ReviewCheckout | undefined> {
    const output = await tryGit(folder, [
        ...checkoutHeadArgs,
        '--show-cdup',
        '--absolute-git-dir',
    ]);
    if (!output) {
        return undefined;
    }
    const [
        ,
        branch,
        ,
        pathToRoot,
        worktreeGitDir,
        gitDirWithoutRoot,
    ] =
        /^([^\r\n]+)(?<lineEnding>\r?\n)(?:((?:\.\.\/)*)\k<lineEnding>(.+)|([^\r\n]+))\k<lineEnding>$/s.exec(
            output,
        ) || [];
    const gitDir = worktreeGitDir || gitDirWithoutRoot;
    if (branch && gitDir) {
        return {
            branch,
            gitDir,
            pathToRoot,
        };
    }
    /** Outside a configured worktree, Git can print an absolute path before the Git directory. */
    return await readReviewCheckout(folder);
}

/**
 * Where the explanations of the review the folder holds live: its git dir, and the end of the
 * file's name, which starts with the reviewer that wrote them. Undefined when the folder is not on
 * a review branch.
 */
async function findReviewExplanationsFiles(checkout: ReviewCheckout | undefined) {
    const headBranch = checkout?.branch.startsWith(reviewBranchPrefix)
        ? checkout.branch.slice(reviewBranchPrefix.length)
        : undefined;
    if (!checkout || !headBranch || !isSafeBranchName(headBranch)) {
        return undefined;
    }
    /** The branch's slashes are flattened so the note stays one file. */
    const suffix = `-review-explanations-${headBranch.replaceAll('/', '-')}.json`;
    return {
        gitDir: checkout.gitDir,
        suffix,
        fileNames: (await readdir(checkout.gitDir).catch(() => [])).filter((name) => {
            return name.endsWith(suffix);
        }),
    };
}

const maxCachedExplanationNotes = 4;
const explanationCache = new Map<string, Readonly<Record<string, string>>>();

/**
 * The explanation written for each file of the review the folder holds, keyed by repo-relative
 * path. They live in its review notes' git dir, as `<reviewer>-review-explanations-<head
 * branch>.json`, written by {@link writeReviewExplanations} or the manual-review skill, which
 * deletes its file when the review ends. Empty when the folder is not on a review branch or none
 * were written.
 */
export async function readReviewExplanations(
    folder: string,
    checkoutRead = readReviewCheckout(folder),
): Promise<Readonly<Record<string, string>>> {
    const files = await findReviewExplanationsFiles(await checkoutRead);
    const fileName = files?.fileNames[0];
    if (!files || !fileName) {
        return {};
    }
    try {
        const contents = await readFile(join(files.gitDir, fileName), 'utf8');
        const explanations = getOrSetFromMap(explanationCache, contents, () => {
            const parsed: unknown = JSON.parse(contents);
            return checkValidShape(parsed, reviewFileExplanationsShape) ? parsed : {};
        });
        if (explanationCache.size > maxCachedExplanationNotes) {
            const oldestContents = explanationCache.keys().next().value;
            if (oldestContents != undefined) {
                explanationCache.delete(oldestContents);
            }
        }
        return {
            ...explanations,
        };
    } catch {
        return {};
    }
}

export async function readReviewDetails({
    folder,
    statePath,
}: Readonly<{
    folder: string;
    statePath?: string | undefined;
}>) {
    const checkoutRead = readReviewCheckoutWithRoot(folder);
    const [
        comments,
        fileExplanations,
    ] = await Promise.all([
        readReviewComments({
            folder,
            statePath,
            checkoutRead: checkoutRead.catch(() => undefined),
        }).catch(() => undefined),
        readReviewExplanations(folder, checkoutRead).catch(() => undefined),
    ]);
    return {
        comments,
        fileExplanations,
    };
}

/**
 * The review folders whose explanations an AI Review thread is writing, each with the call that
 * asked for them. A later call for the same folder replaces the earlier one.
 */
const explainingFolders = new Map<string, symbol>();

/** Whether an AI Review thread is still writing the explanations of the review in `folder`. */
export function isWritingReviewExplanations(folder: string) {
    return explainingFolders.has(folder);
}

/**
 * Has the folder's AI Review thread replace the explanation of each file left for review, and
 * resolves once it's done. Never throws: a review without explanations is still usable.
 */
export async function writeReviewExplanations({
    folder,
    prUrl,
}: Readonly<{
    folder: string;
    prUrl: string;
}>) {
    const call = Symbol('write review explanations');
    explainingFolders.set(folder, call);
    try {
        const files = await findReviewExplanationsFiles(await readReviewCheckout(folder));
        if (!files) {
            return;
        }
        await Promise.all(
            files.fileNames.map(async (fileName) => {
                await rm(join(files.gitDir, fileName), {
                    force: true,
                });
            }),
        );
        const explanationsPath = join(files.gitDir, `agent-storm${files.suffix}`);
        const sentAt = Date.now();
        await (
            await readReviewBuild()
        ).sendToPluginThread({
            cwd: folder,
            origin: ThreadOrigin.Review,
            prUrl,
            text: [
                `Explain each file of ${prUrl} left for review in this checkout, for a reviewer about to read it.`,
                `First read the PR's title and description with \`gh pr view ${prUrl} --json title,body\`: every explanation is written in that context.`,
                "The files left for review are this checkout's uncommitted changes. List them with `git status --porcelain --untracked-files=all`, and read each one's change (`git diff HEAD -- <path>`, or the whole file when it is untracked) and enough of the code around it to say what it does.",
                "Each explanation is exactly three lines separated by blank lines, `Why: `, `What: `, and `Context: `, each a single terse clause of at most 12 words: why this file changed, what the change is, and which part of the PR's goal it serves.",
                'Write like a commit title, not prose: no lists of every edit, no restating names the diff shows, no "this file", nothing true of every file in the PR. Plain text, no Markdown.',
                "Explain, never judge: no bugs, risks, or suggestions, since finding those is the reviewer's job.",
                `Write them to ${explanationsPath} as one JSON object, keyed by each file's repo-relative path (the new path for a renamed file), with the explanation as each value.`,
                'Change nothing else: no code edits, commits, or GitHub comments.',
            ].join(' '),
        });
        await waitUntil.isTrue(
            async () => {
                return (
                    explainingFolders.get(folder) !== call ||
                    (!busyPaneStatuses[
                        await readReviewThreadStatus({
                            folder,
                            origin: ThreadOrigin.Review,
                        })
                    ] &&
                        /** The turn may not register as busy yet right after the prompt went in. */
                        Date.now() - sentAt >
                            convertDuration(
                                {
                                    seconds: 30,
                                },
                                {
                                    milliseconds: true,
                                },
                            ).milliseconds)
                );
            },
            {
                interval: {
                    seconds: 5,
                },
                timeout: {
                    minutes: 30,
                },
            },
        );
    } catch (error) {
        log.warning(
            `Failed to write the AI explanations for ${prUrl}: ${extractErrorMessage(error)}`,
        );
    } finally {
        if (explainingFolders.get(folder) === call) {
            explainingFolders.delete(folder);
        }
    }
}
