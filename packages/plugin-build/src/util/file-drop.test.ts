import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {collectDroppedFiles} from './file-drop.js';

function createScreenshot() {
    return new File(['image'], 'screenshot.png', {
        type: 'image/png',
    });
}

/**
 * Like a real clipboard paste in Chromium: `files` and `items` describe the same image but hand out
 * a new `File` object each time.
 */
function createPasteTransfer({inFiles}: Readonly<{inFiles: boolean}>): DataTransfer {
    return {
        files: inFiles ? [createScreenshot()] : [],
        items: [
            {
                kind: 'file',
                getAsFile: createScreenshot,
            },
            {
                kind: 'string',
                getAsFile() {
                    return null;
                },
            },
        ],
    } as unknown as DataTransfer;
}

describe(collectDroppedFiles.name, () => {
    it('returns a pasted image once when it is in both files and items', () => {
        assert.deepEquals(
            collectDroppedFiles(
                createPasteTransfer({
                    inFiles: true,
                }),
            ).map((file) => file.name),
            ['screenshot.png'],
        );
    });
    it('reads file items when files is empty', () => {
        assert.deepEquals(
            collectDroppedFiles(
                createPasteTransfer({
                    inFiles: false,
                }),
            ).map((file) => file.name),
            ['screenshot.png'],
        );
    });
});
