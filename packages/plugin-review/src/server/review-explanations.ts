import {busyPaneStatuses, ThreadOrigin} from '@agent-storm/common';
import {waitUntil} from '@augment-vir/assert';
import {extractErrorMessage, log} from '@augment-vir/common';
import {reviewBranchPrefix, tryGit} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {readdir, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {checkValidShape, defineShape, recordShape} from 'object-shape-tester';
import {isSafeBranchName} from './branch-name.js';
import {readReviewBuild} from './review-host.js';
import {readReviewThreadStatus} from './review-threads.js';

const fileExplanationsShape = defineShape(
    recordShape({
        keys: '',
        values: '',
    }),
);

/**
 * Where the explanations of the review the folder holds live: its git dir, and the end of the
 * file's name, which starts with the reviewer that wrote them. Undefined when the folder is not on
 * a review branch.
 */
async function findReviewExplanationsFiles(folder: string) {
    const [
        ,
        branch,
        ,
        gitDir,
    ] =
        /**
         * Matches the line endings exactly instead of `.trim()`, which would strip whitespace that
         * is part of the path.
         */
        /^([^\r\n]+)(?<lineEnding>\r?\n)(.+)\k<lineEnding>$/s.exec(
            (await tryGit(folder, [
                'rev-parse',
                '--abbrev-ref',
                'HEAD',
                '--absolute-git-dir',
            ])) || '',
        ) || [];
    const headBranch = branch?.startsWith(reviewBranchPrefix)
        ? branch.slice(reviewBranchPrefix.length)
        : undefined;
    if (!headBranch || !isSafeBranchName(headBranch) || !gitDir) {
        return undefined;
    }
    /** The branch's slashes are flattened so the note stays one file. */
    const suffix = `-review-explanations-${headBranch.replaceAll('/', '-')}.json`;
    return {
        gitDir,
        suffix,
        fileNames: (await readdir(gitDir).catch(() => [])).filter((name) => name.endsWith(suffix)),
    };
}

/**
 * The explanation written for each file of the review the folder holds, keyed by repo-relative
 * path. They live in its review notes' git dir, as `<reviewer>-review-explanations-<head
 * branch>.json`, written by {@link writeReviewExplanations} or the manual-review skill, which
 * deletes its file when the review ends. Empty when the folder is not on a review branch or none
 * were written.
 */
export async function readReviewExplanations(
    folder: string,
): Promise<Readonly<Record<string, string>>> {
    const files = await findReviewExplanationsFiles(folder);
    const fileName = files?.fileNames[0];
    if (!files || !fileName) {
        return {};
    }
    try {
        const parsed: unknown = JSON.parse(await readFile(join(files.gitDir, fileName), 'utf8'));
        return checkValidShape(parsed, fileExplanationsShape) ? parsed : {};
    } catch {
        return {};
    }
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
 * Has the folder's AI Review thread replace the explanation of each file the PR changes, and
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
        const files = await findReviewExplanationsFiles(folder);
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
                `Explain each file ${prUrl} changes, for a reviewer about to read it in this checkout.`,
                `List the changed files with \`gh pr diff ${prUrl} --name-only\`, and read the diff and the code around it.`,
                'For each file, say in plain words what the change does there and why the PR needs it, and point out anything a reviewer should look at closely.',
                'Keep each explanation short plain text, no Markdown. Separate paragraphs with a blank line.',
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
