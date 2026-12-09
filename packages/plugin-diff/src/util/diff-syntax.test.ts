import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {loadSyntaxExtensions} from './diff-syntax.js';

describe(loadSyntaxExtensions.name, () => {
    it('shares pending and completed syntax setup between aliases', async () => {
        const loading = loadSyntaxExtensions('module.ts');
        assert.strictEquals(loadSyntaxExtensions('test.MTS'), loading);

        const extensions = await loading;
        assert.isLengthExactly(extensions, 2);
        assert.strictEquals(await loadSyntaxExtensions('example.mts'), extensions);
        assert.notStrictEquals(await loadSyntaxExtensions('view.tsx'), extensions);
    });
});
