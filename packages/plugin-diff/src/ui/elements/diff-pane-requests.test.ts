import {GitDiffSide, GitFileChange} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {pickObjectKeys} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {type GitDiffFileContents} from '../../diff-api.js';
import {diffClient, readDiffFile} from './diff-pane-requests.js';

describe(readDiffFile.name, () => {
    it('shares a pending PR file read and allows a fresh read after it fails', async () => {
        const params = {
            folder: '/fixtures/pr-diff',
            selected: {
                side: GitDiffSide.PullRequest,
                file: {
                    path: 'example.ts',
                    change: GitFileChange.Modified,
                    insertions: 1,
                    deletions: 1,
                },
            },
            baseCommit: 'a'.repeat(40),
            headCommit: 'b'.repeat(40),
            allowLarge: false,
            previousRead: undefined,
        } satisfies Parameters<typeof readDiffFile>[0];
        const failed = Promise.withResolvers<GitDiffFileContents>();
        const transport = {
            callCount: 0,
            response: failed.promise,
        };
        const originalClient = pickObjectKeys(diffClient, [
            'call',
        ]);
        Object.assign(diffClient, {
            call() {
                transport.callCount++;
                return transport.response;
            },
        });
        const error = 'Preview request failed.';
        try {
            const reads = Promise.all([
                readDiffFile(params),
                readDiffFile(params),
            ]);
            failed.reject(new Error(error));
            assert.deepEquals(await reads, [
                {
                    error,
                },
                {
                    error,
                },
            ]);
            const failedReadCount = transport.callCount;

            const content = {
                oldContent: 'before',
                newContent: 'after',
                isImage: false,
                tooLargeOrBinary: false,
                canShowAnyway: false,
            } satisfies GitDiffFileContents;
            transport.response = Promise.resolve(content);
            const retry = await readDiffFile(params);
            assert.hasKey(retry, 'content');
            assert.strictEquals(retry.content, content);
            assert.deepEquals(
                [
                    failedReadCount,
                    transport.callCount,
                ],
                [
                    1,
                    2,
                ],
            );
        } finally {
            Object.assign(diffClient, originalClient);
        }
    });
});
