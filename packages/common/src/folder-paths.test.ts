import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findContainingRepoPath, splitFilePath, toAncestorPaths} from './folder-paths.js';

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
    it('keeps folder punctuation and repeated separators in the prefixes', () => {
        assert.deepEquals(toAncestorPaths('src/#draft//notes?today.ts'), [
            'src',
            'src/#draft',
            'src/#draft/',
        ]);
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

describe(findContainingRepoPath.name, () => {
    function find(path: string) {
        return findContainingRepoPath({
            path,
            findFolderRepoPath(folder) {
                return folder === '/repo/worktree'
                    ? '/repo'
                    : folder === '/repo'
                      ? folder
                      : undefined;
            },
        });
    }
    it('finds the nearest known folder above a path', () => {
        assert.deepEquals(
            [
                find('/repo/worktree/src/a.ts'),
                find('/repo/src/a.ts'),
                find('/repo'),
            ],
            [
                '/repo',
                '/repo',
                '/repo',
            ],
        );
    });
    it('walks up a Windows path to its drive root', () => {
        function findWindows(path: string) {
            return findContainingRepoPath({
                path,
                findFolderRepoPath(folder) {
                    return folder === 'C:\\repo' ? folder : undefined;
                },
            });
        }
        assert.deepEquals(
            [
                findWindows('C:\\repo\\src\\a.ts'),
                findWindows('C:\\other\\a.ts'),
                findWindows('C:\\'),
            ],
            [
                'C:\\repo',
                undefined,
                undefined,
            ],
        );
    });
    it('finds nothing when no folder above the path is known', () => {
        assert.deepEquals(
            [
                find('/other/src/a.ts'),
                find('/'),
            ],
            [
                undefined,
                undefined,
            ],
        );
    });
});
