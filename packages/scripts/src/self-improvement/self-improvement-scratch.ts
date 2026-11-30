// cspell:words gpgsign textconv
import {hasErrorCode, runCommand} from 'agent-storm-util';
import {type AnyDuration} from 'date-vir';
import {constants} from 'node:fs';
import {cp, mkdir, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {basename, join, relative, sep} from 'node:path';

/** Copying the checkout includes its `node_modules`, and adding it all to git takes a while. */
const scratchGitTimeout = {
    minutes: 5,
} as const satisfies AnyDuration;

export const scratchPatchDiffFlags = [
    '--cached',
    '--binary',
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/',
] as const;

/**
 * Top-level folders of the checkout a scratch copy leaves out: git history, logs, the user's own
 * scratch files, and release builds. `node_modules` and `dist` stay, since the workspace's packages
 * link to each other through them.
 */
const skippedTopLevelNames = [
    '.git',
    '.history',
    '.logs',
    '.not-committed',
    'coverage',
];

/** Kept out of git, so the journal and digest never end up in a proposal. */
export function findScratchNotesDir(scratchPath: string) {
    return join(scratchPath, '.not-committed');
}

async function runScratchGit(scratchPath: string, args: ReadonlyArray<string>) {
    return await runCommand(
        'git',
        [
            '-c',
            'user.name=Agent Storm',
            '-c',
            'user.email=agent-storm@localhost',
            '-c',
            'commit.gpgsign=false',
            ...args,
        ],
        {
            cwd: scratchPath,
            timeout: scratchGitTimeout,
        },
    );
}

/**
 * Writes everything that changed in the scratch copy since `baselineCommit` to `patchPath` as a
 * binary-safe patch the live checkout can `git apply`. Returns whether there was anything.
 */
export async function writeScratchPatch({
    scratchPath,
    baselineCommit,
    patchPath,
}: Readonly<{scratchPath: string; baselineCommit: string; patchPath: string}>) {
    await runScratchGit(scratchPath, [
        'add',
        '--all',
    ]);
    await runScratchGit(scratchPath, [
        'diff',
        ...scratchPatchDiffFlags,
        baselineCommit,
        `--output=${patchPath}`,
    ]);
    return ((await stat(patchPath).catch(() => undefined))?.size ?? 0) > 0;
}

export async function readScratchPatchIfExists(patchPath: string) {
    return await readFile(patchPath).catch((error: unknown) => {
        if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
            return undefined;
        }
        throw error;
    });
}

/**
 * Replaces the scratch copy's contents with a fresh copy of `checkoutPath` and commits it to a new
 * git repo, returning that commit. Empties the folder instead of deleting it, since a thread's AI
 * process keeps it as its working directory.
 */
export async function resetScratchCopy({
    checkoutPath,
    scratchPath,
}: Readonly<{checkoutPath: string; scratchPath: string}>) {
    await mkdir(scratchPath, {
        recursive: true,
    });
    await Promise.all(
        (await readdir(scratchPath)).map(async (name) => {
            await rm(join(scratchPath, name), {
                recursive: true,
                force: true,
            });
        }),
    );
    await cp(checkoutPath, scratchPath, {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
        verbatimSymlinks: true,
        filter(source) {
            const topLevelName = relative(checkoutPath, source).split(sep)[0] || '';
            return (
                !skippedTopLevelNames.includes(topLevelName) &&
                !topLevelName.startsWith('dist-release') &&
                basename(source) !== '.DS_Store'
            );
        },
    });
    await mkdir(findScratchNotesDir(scratchPath), {
        recursive: true,
    });
    await runScratchGit(scratchPath, [
        'init',
        '--quiet',
    ]);
    await runScratchGit(scratchPath, [
        'add',
        '--all',
    ]);
    await runScratchGit(scratchPath, [
        'commit',
        '--quiet',
        '--no-verify',
        '--message',
        'Live checkout',
    ]);
    return (
        await runScratchGit(scratchPath, [
            'rev-parse',
            'HEAD',
        ])
    ).stdout.trim();
}

/**
 * Returns a carry-over note after trying the previous patch against a fresh scratch copy. A patch
 * whose application fails is preserved at `unappliedPatchPath` for comparison.
 */
export async function carryPatchForward({
    scratchPath,
    patchPath,
    unappliedPatchPath,
}: Readonly<{scratchPath: string; patchPath: string; unappliedPatchPath: string}>) {
    const patch = await readScratchPatchIfExists(patchPath);
    if (!patch?.length) {
        return undefined;
    }
    const isAlreadyApplied = await runScratchGit(scratchPath, [
        'apply',
        '--reverse',
        '--check',
        patchPath,
    ]).then(
        () => true,
        () => false,
    );
    if (isAlreadyApplied) {
        return 'This scratch copy already contains the changes from your previous patch.';
    }
    try {
        await runScratchGit(scratchPath, [
            'apply',
            patchPath,
        ]);
        return 'Your previous patch was applied to this scratch copy.';
    } catch {
        await writeFile(unappliedPatchPath, patch);
        return `Applying the previous patch to this scratch copy failed. Some or all of its fixes may already be present. Compare ${unappliedPatchPath} with the current code and carry forward useful fixes that are still missing.`;
    }
}
