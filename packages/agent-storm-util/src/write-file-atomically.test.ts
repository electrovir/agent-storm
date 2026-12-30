import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCoalescedFileWriter, writeFileAtomically} from './write-file-atomically.js';

describe(writeFileAtomically.name, () => {
    it('creates missing folders and leaves no temp file behind', async () => {
        const root = await mkdtemp(join(tmpdir(), 'write-file-atomically-'));
        try {
            const path = join(root, 'nested', 'state.json');
            await writeFileAtomically({
                path,
                contents: 'first',
            });
            await writeFileAtomically({
                path,
                contents: 'second',
            });
            assert.deepEquals(
                {
                    contents: await readFile(path, 'utf8'),
                    files: await readdir(join(root, 'nested')),
                },
                {
                    contents: 'second',
                    files: [
                        'state.json',
                    ],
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

describe(createCoalescedFileWriter.name, () => {
    it('shares a waiting write and skips contents the file already holds', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'coalesced-file-writer-'));
        const path = join(dir, 'file.txt');
        const state = {
            contents: 'saved',
            readCount: 0,
        };
        try {
            const write = createCoalescedFileWriter({
                path,
                savedContents: 'saved',
                readContents() {
                    ++state.readCount;
                    return state.contents;
                },
            });
            await write();
            await assert.throws(() => readFile(path));

            state.contents = 'new';
            await Promise.all([
                write(),
                write(),
                write(),
            ]);

            assert.deepEquals(
                {
                    contents: await readFile(path, 'utf8'),
                    /** The unchanged write, the running one, and the one waiting behind it. */
                    readCount: state.readCount,
                },
                {
                    contents: 'new',
                    readCount: 3,
                },
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });
});
