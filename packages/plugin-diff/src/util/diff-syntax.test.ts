import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {asyncProp} from 'element-vir';
import {loadSyntaxExtensions, loadSyntaxExtensionsForAsyncProp} from './diff-syntax.js';

describe(loadSyntaxExtensions.name, () => {
    it('shares pending and completed syntax setup between aliases', async () => {
        const loading = loadSyntaxExtensions('module.ts');
        assert.isPromise(loading);
        assert.strictEquals(loadSyntaxExtensions('test.MTS'), loading);

        const extensions = await loading;
        assert.isLengthExactly(extensions, 2);
        assert.strictEquals(loadSyntaxExtensions('example.mts'), extensions);
        assert.notStrictEquals(await loadSyntaxExtensions('view.tsx'), extensions);
    });

    it('returns plain syntax immediately for an unrecognized extension', () => {
        const extensions = loadSyntaxExtensions('README');
        assert.isArray(extensions);
        assert.isLengthExactly(extensions, 1);
        assert.strictEquals(loadSyntaxExtensions('file.unknown'), extensions);
    });
});

describe(loadSyntaxExtensionsForAsyncProp.name, () => {
    it('settles after switching away from a pending grammar and back', async () => {
        const syntax = asyncProp({
            equalityCheck: Object.is,
            updateCallback: loadSyntaxExtensionsForAsyncProp,
        });
        syntax.update('theme.css');
        syntax.update('README');
        assert.isTrue(syntax.isResolved());
        syntax.update('theme.css');
        assert.isTrue(syntax.isWaiting());

        const extensions = await syntax.value;
        assert.isLengthExactly(extensions, 2);

        syntax.update('example.scss');
        assert.strictEquals(syntax.value, extensions);
    });
});
