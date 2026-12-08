import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {toAncestorPaths} from './folder-paths.js';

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
