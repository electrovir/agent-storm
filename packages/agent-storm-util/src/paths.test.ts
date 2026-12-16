import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {isPathInside} from './paths.js';

describe(isPathInside.name, () => {
    it('accepts the folder and paths beneath it', () => {
        assert.deepEquals(
            [
                '/a/b',
                '/a/b/c.txt',
                '/a/b/..c/d.txt',
            ].map((path) => {
                return isPathInside({
                    folder: '/a/b',
                    path,
                });
            }),
            [
                true,
                true,
                true,
            ],
        );
    });
    it('rejects paths that lead above or beside the folder', () => {
        assert.deepEquals(
            [
                '/a',
                '/a/bc',
                '/a/b/../c.txt',
                '/x/y',
            ].map((path) => {
                return isPathInside({
                    folder: '/a/b',
                    path,
                });
            }),
            [
                false,
                false,
                false,
                false,
            ],
        );
    });
});
