// cspell:words gpgsign textconv
import {hasErrorCode, runCommand} from 'agent-storm-util';
import {type AnyDuration} from 'date-vir';
import {createHash} from 'node:crypto';
import {constants, createReadStream} from 'node:fs';
import {copyFile, cp, mkdir, readdir, rm, stat} from 'node:fs/promises';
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
            /** Git searches parent directories when the scratch repository is missing. */
            '--git-dir=.git',
            '--work-tree=.',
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
    const patch = await stat(patchPath);
    if (!patch.isFile()) {
        throw new Error('Scratch patch export requires a regular output file.');
    }
    return patch.size > 0;
}

export async function hashScratchPatch(patchPath: string | undefined) {
    const hash = createHash('sha256');
    if (patchPath) {
        try {
            const chunks: AsyncIterable<Buffer> = createReadStream(patchPath);
            for await (const chunk of chunks) {
                hash.update(chunk);
            }
        } catch (error) {
            if (!hasErrorCode(error, 'ENOENT') && !hasErrorCode(error, 'ENOTDIR')) {
                throw error;
            }
        }
    }
    return hash.digest('hex');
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
    const patchStats = await stat(patchPath).catch((error: unknown) => {
        if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
            return undefined;
        }
        throw error;
    });
    if (patchStats && !patchStats.isFile()) {
        throw new Error('Carry-over requires a regular patch file.');
    } else if (!patchStats?.size) {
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
        await copyFile(patchPath, unappliedPatchPath, constants.COPYFILE_FICLONE);
        return `Applying the previous patch to this scratch copy failed. Some or all of its fixes may already be present. Compare ${unappliedPatchPath} with the current code and carry forward useful fixes that are still missing.`;
    }
}
