// cspell:words commondir fsmonitor gitdir

import {assert} from '@augment-vir/assert';
import {awaitedForEach} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, sep} from 'node:path';
import {
    gitTimeout,
    packGraphqlParts,
    parseGhDebugOutput,
    readFolderGitEnv,
    readGitWorktrees,
    readOnlyGitEnv,
} from './git-command.js';
import {runCommand} from './run-command.js';

function toGitPath(path: string) {
    return path.split(sep).join('/');
}

describe(readGitWorktrees.name, () => {
    it('preserves linked checkout paths and their initialization status', async () => {
        const root = await mkdtemp(join(await realpath(tmpdir()), 'agent-storm-worktrees-'));
        const mainCheckout = join(root, 'main');
        const linkedCheckout = join(
            root,
            process.platform === 'win32' ? 'linked checkout' : 'linked\ncheckout',
        );
        const gitDir = join(mainCheckout, '.git');
        const linkedGitDir = join(gitDir, 'worktrees', 'linked');
        try {
            await Promise.all([
                mkdir(join(gitDir, 'objects'), {
                    recursive: true,
                }),
                mkdir(join(gitDir, 'refs', 'heads'), {
                    recursive: true,
                }),
                mkdir(linkedGitDir, {
                    recursive: true,
                }),
                mkdir(linkedCheckout),
            ]);
            await Promise.all([
                writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n'),
                writeFile(join(linkedGitDir, 'HEAD'), 'ref: refs/heads/feature\n'),
                writeFile(join(linkedGitDir, 'commondir'), '../..\n'),
                /** Git writes these with forward slashes on Windows too. */
                writeFile(
                    join(linkedGitDir, 'gitdir'),
                    toGitPath(join(linkedCheckout, '.git')) + '\n',
                ),
                writeFile(join(linkedGitDir, 'locked'), 'initializing\n'),
                writeFile(
                    join(linkedCheckout, '.git'),
                    'gitdir: ' + toGitPath(linkedGitDir) + '\n',
                ),
            ]);
            assert.deepEquals(await readGitWorktrees(mainCheckout), [
                {
                    path: mainCheckout,
                    isInitializing: false,
                },
                {
                    path: linkedCheckout,
                    isInitializing: true,
                },
            ]);
        } finally {
            await rm(root, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(readFolderGitEnv.name, () => {
    it('keeps git status in an untrusted folder from running its fsmonitor and filters', async () => {
        const root = await mkdtemp(join(await realpath(tmpdir()), 'agent-storm-untrusted-'));
        const checkout = join(root, 'checkout');
        const markers = join(root, 'markers');
        const program = join(root, 'program.sh');
        async function git(args: ReadonlyArray<string>) {
            await runCommand('git', args, {
                cwd: checkout,
                env: readOnlyGitEnv,
                timeout: gitTimeout,
            });
        }
        try {
            await mkdir(markers);
            await mkdir(checkout);
            await writeFile(program, `#!/bin/sh\ntouch "${markers}/$$"\nexit 1\n`);
            await chmod(program, 0o755);
            await git([
                'init',
                '--quiet',
            ]);
            await writeFile(join(checkout, 'file.txt'), 'first\n');
            await git([
                'add',
                'file.txt',
            ]);
            await awaitedForEach(
                [
                    [
                        'core.fsmonitor',
                        program,
                    ],
                    [
                        'filter.planted.clean',
                        program,
                    ],
                    [
                        'filter.planted.process',
                        program,
                    ],
                    [
                        'filter.planted.required',
                        'true',
                    ],
                ],
                async ([
                    key,
                    value,
                ]) => {
                    await git([
                        'config',
                        key ?? '',
                        value ?? '',
                    ]);
                },
            );
            await writeFile(join(checkout, '.git', 'info', 'attributes'), '* filter=planted\n');
            /** Same size, so git has to hash the file through its filter to see the change. */
            await writeFile(join(checkout, 'file.txt'), 'other\n');
            const {stdout} = await runCommand(
                'git',
                [
                    'status',
                    '--porcelain',
                ],
                {
                    cwd: checkout,
                    env: await readFolderGitEnv(checkout),
                    timeout: gitTimeout,
                },
            );
            assert.deepEquals(
                {
                    stdout,
                    markers: await readdir(markers),
                },
                {
                    stdout: 'AM file.txt\n',
                    markers: [],
                },
            );
        } finally {
            await rm(root, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(packGraphqlParts.name, () => {
    it('fills each group up to one point', () => {
        assert.deepEquals(
            packGraphqlParts({
                parts: [
                    100,
                    40,
                    60,
                    9,
                    1,
                ],
                countRequests(part) {
                    return part;
                },
            }),
            [
                [
                    100,
                    40,
                    9,
                ],
                [
                    60,
                    1,
                ],
            ],
        );
    });
    it('gives a part over one point its own group', () => {
        assert.deepEquals(
            packGraphqlParts({
                parts: [
                    1,
                    200,
                ],
                countRequests(part) {
                    return part;
                },
            }),
            [
                [
                    200,
                ],
                [
                    1,
                ],
            ],
        );
    });
});

describe(parseGhDebugOutput.name, () => {
    it('reads rate limits and keeps only the stderr gh prints without debug output', () => {
        assert.deepEquals(
            parseGhDebugOutput(
                [
                    '[git remote -v]',
                    '* Request at 2026-11-16 11:42:38 -0700 MST',
                    '> POST /graphql HTTP/1.1',
                    '',
                    '{"query": "query { viewer { login } }"}',
                    '< HTTP/2.0 200 OK',
                    '< X-Ratelimit-Remaining: 4675',
                    '< X-Ratelimit-Reset: 1794858013',
                    '< X-Ratelimit-Resource: graphql',
                    '< X-Ratelimit-Used: 325',
                    '',
                    '{"data": {"message": "rate limit"}}',
                    '* Request took 363ms',
                    'GraphQL: Could not resolve to a PullRequest',
                ].join('\n'),
            ),
            {
                stderr: 'GraphQL: Could not resolve to a PullRequest',
                rateLimits: [
                    {
                        resource: 'graphql',
                        used: 325,
                        remaining: 4675,
                        resetAt: 1_794_858_013,
                    },
                ],
            },
        );
    });
    it('keeps non-debug lines of a request that never finished', () => {
        assert.deepEquals(
            parseGhDebugOutput(
                [
                    '* Request at 2026-11-16 11:42:38 -0700 MST',
                    '> POST /graphql HTTP/1.1',
                    'error connecting to api.github.com',
                ].join('\n'),
            ),
            {
                stderr: 'error connecting to api.github.com',
                rateLimits: [],
            },
        );
    });
});
