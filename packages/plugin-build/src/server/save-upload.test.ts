import {assert} from '@augment-vir/assert';
import {awaitedForEach, DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import fsPromises, {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {mock} from 'node:test';
import {attachmentPreviewLength, pastedTextFilename} from '../util/message-attachments.js';
import {appendUpload, readUpload, saveUpload} from './save-upload.js';

async function withUploadsDir(callback: (root: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), 'save-upload-'));
    try {
        await callback(root);
    } finally {
        await rm(root, {
            recursive: true,
            force: true,
        });
    }
}

describe(appendUpload.name, () => {
    it('adds each part to the end of the upload', async () => {
        await withUploadsDir(async (uploadsDir) => {
            const uploadPath = await saveUpload({
                filename: 'video.mp4',
                dataBase64: Buffer.from('first ').toString('base64'),
                uploadsDir,
            });
            await awaitedForEach(
                [
                    'second ',
                    'third',
                ],
                async (part) => {
                    await appendUpload({
                        uploadPath,
                        dataBase64: Buffer.from(part).toString('base64'),
                        uploadsDir,
                    });
                },
            );
            assert.strictEquals(await readFile(uploadPath, 'utf8'), 'first second third');
        });
    });

    it('rejects paths outside the uploads folder and files that do not exist', async () => {
        await withUploadsDir(async (root) => {
            const uploadsDir = join(root, 'uploads');
            const outsidePath = join(root, 'secret.txt');
            await mkdir(uploadsDir);
            await writeFile(outsidePath, 'secret');
            await assert.throws(
                appendUpload({
                    uploadPath: outsidePath,
                    dataBase64: '',
                    uploadsDir,
                }),
                {
                    matchMessage: 'Not an uploaded file',
                },
            );
            await assert.throws(
                appendUpload({
                    uploadPath: join(uploadsDir, 'missing.txt'),
                    dataBase64: '',
                    uploadsDir,
                }),
                {
                    matchMessage: 'ENOENT',
                },
            );
        });
    });
});

describe(readUpload.name, () => {
    it('reads back what saveUpload wrote', async () => {
        await withUploadsDir(async (root) => {
            const uploadsDir = join(root, 'uploads');
            const dataBase64 = Buffer.from('hello').toString('base64');
            const path = await saveUpload({
                filename: '../../evil name.txt',
                dataBase64,
                uploadsDir,
            });
            assert.strictEquals(
                await readUpload({
                    uploadPath: path,
                    uploadsDir,
                }),
                dataBase64,
            );
        });
    });

    it('shares pending reads until an append changes the file', async () => {
        await withUploadsDir(async (uploadsDir) => {
            const original = Buffer.from('first');
            const originalBase64 = original.toString('base64');
            const uploadPath = await saveUpload({
                filename: 'notes.txt',
                dataBase64: originalBase64,
                uploadsDir,
            });
            const request = {
                uploadPath,
                uploadsDir,
            };
            const readStarted = new DeferredPromise<void>();
            const pendingContents = new DeferredPromise<Buffer>();
            const readOriginalFile = readFile;
            const readMock = mock.method(
                fsPromises,
                'readFile',
                (...args: Parameters<typeof readFile>) => {
                    if (readMock.mock.callCount()) {
                        return readOriginalFile(...args);
                    }
                    readStarted.resolve();
                    return pendingContents.promise;
                },
            );
            syncBuiltinESMExports();

            const overlappingReads = Promise.all([
                readUpload(request),
                readUpload({
                    ...request,
                    uploadPath: relative(process.cwd(), uploadPath),
                }),
            ]);
            try {
                await readStarted.promise;
                await appendUpload({
                    ...request,
                    dataBase64: Buffer.from(' second').toString('base64'),
                });
                const updatedRead = readUpload(request);
                pendingContents.resolve(original);
                assert.deepEquals(
                    await Promise.all([
                        overlappingReads,
                        updatedRead,
                    ]),
                    [
                        [
                            originalBase64,
                            originalBase64,
                        ],
                        Buffer.from('first second').toString('base64'),
                    ],
                );
                assert.strictEquals(readMock.mock.callCount(), 2);
            } finally {
                pendingContents.resolve(original);
                readMock.mock.restore();
                syncBuiltinESMExports();
                await overlappingReads;
            }
        });
    });

    it('reads a bounded text preview with the same Unicode prefix as the full upload', async () => {
        await withUploadsDir(async (uploadsDir) => {
            const text = `\uFEFF${'漢'.repeat(attachmentPreviewLength - 1)}🙂${'é'.repeat(10_000)}`;
            const bytes = Buffer.from(text);
            const dataBase64 = bytes.toString('base64');
            const path = await saveUpload({
                filename: pastedTextFilename,
                dataBase64,
                uploadsDir,
            });
            const preview = Buffer.from(
                await readUpload({
                    uploadPath: path,
                    uploadsDir,
                    isTextPreview: true,
                }),
                'base64',
            );

            assert.isBelow(preview.byteLength, bytes.byteLength / 2);
            assert.strictEquals(
                new TextDecoder().decode(preview).slice(0, attachmentPreviewLength),
                text.slice(1, attachmentPreviewLength + 1),
            );
            assert.strictEquals(
                await readUpload({
                    uploadPath: path,
                    uploadsDir,
                }),
                dataBase64,
            );
        });
    });

    it('rejects paths outside the uploads folder', async () => {
        await withUploadsDir(async (root) => {
            const uploadsDir = join(root, 'uploads');
            const siblingFile = join(`${uploadsDir}-other`, 'file.txt');
            await writeFile(join(root, 'secret.txt'), 'secret');
            await assert.throws(
                readUpload({
                    uploadPath: join(uploadsDir, '..', 'secret.txt'),
                    uploadsDir,
                }),
                {
                    matchMessage: 'Not an uploaded file',
                },
            );
            await assert.throws(
                readUpload({
                    uploadPath: siblingFile,
                    uploadsDir,
                }),
                {
                    matchMessage: 'Not an uploaded file',
                },
            );
        });
    });
});
