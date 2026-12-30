import {createKeyedSingleFlight} from '@agent-storm/common';
import {convertByteSize, createCuid2, type AnyByteSize} from '@augment-vir/common';
import {constants, createReadStream} from 'node:fs';
import {mkdir, readFile, stat, writeFile} from 'node:fs/promises';
import {dirname, extname, join, resolve} from 'node:path';
import {buffer as readStreamBuffer} from 'node:stream/consumers';
import {attachmentPreviewLength} from '../util/message-attachments.js';

const fullUploadReads = createKeyedSingleFlight<string, string | undefined>();
const textPreviewReads = createKeyedSingleFlight<string, string | undefined>();

function safeFilename(input: string): string {
    const trimmed = input.trim() || 'upload';
    /**
     * Strip anything that isn't word/dash/dot/underscore so the resulting filesystem name can't be
     * a directory traversal attempt or contain shell metacharacters that bite us later when the
     * path is dropped into a terminal.
     */
    const sanitized = trimmed.replace(/[^\w.-]/g, '_');
    return sanitized.slice(0, 80);
}

/** Writes one dropped file into `uploadsDir` under a unique, sanitized name, and returns its path. */
export async function saveUpload({
    filename,
    dataBase64,
    uploadsDir,
}: Readonly<{filename: string; dataBase64: string; uploadsDir: string}>) {
    await mkdir(uploadsDir, {
        recursive: true,
    });
    const safe = safeFilename(filename);
    const stem = safe.slice(0, safe.length - extname(safe).length) || 'upload';
    const ext = extname(safe);
    const filePath = join(uploadsDir, `${Date.now()}-${createCuid2()}-${stem}${ext}`);
    const buffer = Buffer.from(dataBase64, 'base64');
    await writeFile(filePath, buffer);
    return filePath;
}

function resolveUploadPath({
    uploadPath,
    uploadsDir,
}: Readonly<{uploadPath: string; uploadsDir: string}>) {
    const filePath = resolve(uploadPath);
    if (dirname(filePath) !== resolve(uploadsDir)) {
        throw new Error(`Not an uploaded file: '${uploadPath}'.`);
    }
    return filePath;
}

/**
 * Adds to the end of a file `saveUpload` wrote. Rejects any path outside `uploadsDir`, and a file
 * that doesn't exist.
 */
export async function appendUpload({
    uploadPath,
    dataBase64,
    uploadsDir,
}: Readonly<{uploadPath: string; dataBase64: string; uploadsDir: string}>) {
    const filePath = resolveUploadPath({
        uploadPath,
        uploadsDir,
    });
    try {
        await writeFile(filePath, Buffer.from(dataBase64, 'base64'), {
            /** `appendFile` would create a missing file, under a name `saveUpload` never sanitized. */
            flag: constants.O_WRONLY | constants.O_APPEND,
        });
    } finally {
        fullUploadReads.discard(filePath);
        textPreviewReads.discard(filePath);
    }
}

/** The content travels base64-encoded inside one JSON response, so it can't be unbounded. */
const maxReadUploadSize = {
    megabytes: 20,
} as const satisfies AnyByteSize;

/** Allow four UTF-8 bytes per displayed character and room for a leading BOM. */
const maxTextPreviewBytes = 4 * (attachmentPreviewLength + 1);

async function readUploadContents(filePath: string, isTextPreview: boolean | undefined) {
    if (
        (await stat(filePath)).size >
        convertByteSize(maxReadUploadSize, {
            bytes: true,
        }).bytes
    ) {
        return undefined;
    }
    const contents = isTextPreview
        ? await readStreamBuffer(
              createReadStream(filePath, {
                  end: maxTextPreviewBytes - 1,
              }),
          )
        : await readFile(filePath);
    return contents.toString('base64');
}

/** Reads a file `saveUpload` wrote, as base64. Rejects any path outside `uploadsDir`. */
export async function readUpload({
    uploadPath,
    uploadsDir,
    isTextPreview,
}: Readonly<{uploadPath: string; uploadsDir: string; isTextPreview?: boolean | undefined}>) {
    const filePath = resolveUploadPath({
        uploadPath,
        uploadsDir,
    });
    const contents = await (isTextPreview ? textPreviewReads : fullUploadReads).run(
        filePath,
        () => {
            return readUploadContents(filePath, isTextPreview);
        },
    );
    if (contents == undefined) {
        throw new Error(`Uploaded file is too large to preview: '${uploadPath}'.`);
    }
    return contents;
}
