import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {attachmentPreviewLength, pastedTextFilename} from '../util/message-attachments.js';
import {readUpload, saveUpload} from './save-upload.js';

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
