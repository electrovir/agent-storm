import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {splitFilePath, toAncestorPaths} from './folder-paths.js';

describe(toAncestorPaths.name, () => {
    it('lists every parent folder, outermost first', () => {
        assert.deepEquals(toAncestorPaths('a/b/c.ts'), [
            'a',
            'a/b',
        ]);
    });
    it('has none for a top-level entry', () => {
        assert.isLengthExactly(toAncestorPaths('c.ts'), 0);
    });
});

describe(splitFilePath.name, () => {
    it('keeps punctuation in both the folder and filename', () => {
        assert.deepEquals(splitFilePath('src/#draft/notes?today.ts'), {
            name: 'notes?today.ts',
            folder: 'src/#draft',
        });
    });

    it('uses an empty folder for a file at the repo root', () => {
        assert.deepEquals(splitFilePath('notes#draft.txt'), {
            name: 'notes#draft.txt',
            folder: '',
        });
    });
});
