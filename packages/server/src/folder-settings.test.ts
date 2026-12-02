import {FolderSettingsApproval, ForgeType} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {type PartialWithUndefined} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {runCommand} from 'agent-storm-util';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readFolderSettingsFiles} from './folder-settings.js';

async function readSettingsFile({
    fileName,
    contents,
    isApproved,
    approvedPath,
    isDenied,
    origin,
    decisionRemoteUrl,
}: Readonly<{
    fileName: string;
    contents: string;
}> &
    PartialWithUndefined<{
        isApproved: boolean;
        /** Where the approved copy of `contents` was. Defaults to the file being read. */
        approvedPath: string;
        isDenied: boolean;
        /** Makes the folder a Git repo with this `origin`. */
        origin: string;
        /** The normalized `origin` the decision was made in. */
        decisionRemoteUrl: string;
    }>) {
    const folder = await mkdtemp(join(tmpdir(), 'agent-storm-folder-settings-'));
    try {
        await mkdir(join(folder, '.agent-storm'));
        if (origin) {
            await runCommand(
                'git',
                [
                    'init',
                    '--quiet',
                ],
                {
                    cwd: folder,
                    timeout: {
                        seconds: 10,
                    },
                },
            );
            await runCommand(
                'git',
                [
                    'remote',
                    'add',
                    'origin',
                    origin,
                ],
                {
                    cwd: folder,
                    timeout: {
                        seconds: 10,
                    },
                },
            );
        }
        await writeFile(
            join(folder, 'package.json'),
            JSON.stringify({
                type: 'module',
            }),
        );
        const path = join(folder, '.agent-storm', fileName);
        await writeFile(path, contents);
        const contentHash = createHash('sha256').update(contents).digest('hex');
        const files = await readFolderSettingsFiles({
            folder,
            approvals: isApproved
                ? [
                      {
                          path: approvedPath || path,
                          contentHash,
                          remoteUrl: decisionRemoteUrl,
                      },
                  ]
                : [],
            denials: isDenied
                ? [
                      {
                          path,
                          contentHash,
                          remoteUrl: decisionRemoteUrl,
                      },
                  ]
                : [],
        });
        return files.map((file) => {
            return {
                folderSettings: file.folderSettings,
                approval: file.approval,
                hasProblem: !!file.problem,
            };
        });
    } finally {
        await rm(folder, {
            recursive: true,
            force: true,
        });
    }
}

const dataFields = {
    forges: {
        [ForgeType.Github]: {
            trustedBotLogins: [
                'repo-bot',
            ],
        },
    },
};

const commandFields = {
    postWorktreeCmd: 'npm ci',
    review: {
        initCmd: 'npm ci',
    },
};

const otherCopyPath = join(tmpdir(), 'other-worktree', '.agent-storm', 'agent-storm.config.json');

describe(readFolderSettingsFiles.name, () => {
    it('reads data fields without a problem', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify(dataFields),
            }),
            [
                {
                    folderSettings: dataFields,
                    approval: FolderSettingsApproval.NotNeeded,
                    hasProblem: false,
                },
            ],
        );
    });
    it('reads bots beside folder settings', async () => {
        const config = {
            ...dataFields,
            bots: {
                hello: '../hello.bot.ts',
            },
        };
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify(config),
            }),
            [
                {
                    folderSettings: config,
                    approval: FolderSettingsApproval.NotNeeded,
                    hasProblem: false,
                },
            ],
        );
    });
    it('holds back fields that run commands', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
            }),
            [
                {
                    folderSettings: dataFields,
                    approval: FolderSettingsApproval.NeedsApproval,
                    hasProblem: true,
                },
            ],
        );
    });
    it('applies fields that run commands once approved', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
                isApproved: true,
            }),
            [
                {
                    folderSettings: {
                        ...dataFields,
                        ...commandFields,
                    },
                    approval: FolderSettingsApproval.Approved,
                    hasProblem: false,
                },
            ],
        );
    });
    it('applies a file whose text was approved in another copy of its repo', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
                isApproved: true,
                approvedPath: otherCopyPath,
                origin: 'git@github.com:Owner/repo.git',
                decisionRemoteUrl: 'github.com/owner/repo',
            }),
            [
                {
                    folderSettings: {
                        ...dataFields,
                        ...commandFields,
                    },
                    approval: FolderSettingsApproval.Approved,
                    hasProblem: false,
                },
            ],
        );
    });
    it('keeps matching an approval saved before approvals recorded a repo', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
                isApproved: true,
                origin: 'git@github.com:Owner/repo.git',
            }),
            [
                {
                    folderSettings: {
                        ...dataFields,
                        ...commandFields,
                    },
                    approval: FolderSettingsApproval.Approved,
                    hasProblem: false,
                },
            ],
        );
    });
    it('holds back a file whose text was approved in another repo', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    ...dataFields,
                    ...commandFields,
                }),
                isApproved: true,
                approvedPath: otherCopyPath,
                origin: 'https://github.com/owner/repo.git',
                decisionRemoteUrl: 'github.com/owner/other-repo',
            }),
            [
                {
                    folderSettings: dataFields,
                    approval: FolderSettingsApproval.NeedsApproval,
                    hasProblem: true,
                },
            ],
        );
    });
    it('skips TS settings files', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.ts',
                contents: 'export default {};',
            }),
            [
                {
                    folderSettings: undefined,
                    approval: FolderSettingsApproval.NeedsApproval,
                    hasProblem: true,
                },
            ],
        );
    });
    it('keeps a denied TS settings file skipped', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.ts',
                contents: `export default ${JSON.stringify(dataFields)};`,
                isDenied: true,
            }),
            [
                {
                    folderSettings: undefined,
                    approval: FolderSettingsApproval.Denied,
                    hasProblem: true,
                },
            ],
        );
    });
    it('runs an approved TS settings file', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.ts',
                contents: `export default ${JSON.stringify(dataFields)};`,
                isApproved: true,
            }),
            [
                {
                    folderSettings: dataFields,
                    approval: FolderSettingsApproval.Approved,
                    hasProblem: false,
                },
            ],
        );
    });
    it('skips an invalid file', async () => {
        assert.deepEquals(
            await readSettingsFile({
                fileName: 'agent-storm.config.json',
                contents: JSON.stringify({
                    forges: 5,
                }),
            }),
            [
                {
                    folderSettings: undefined,
                    approval: FolderSettingsApproval.NotNeeded,
                    hasProblem: true,
                },
            ],
        );
    });
});
