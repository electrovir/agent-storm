import {GitFileChange} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {buildFileTreeRows, toVisibleFolderPaths} from './file-tree-rows.js';

describe(toVisibleFolderPaths.name, () => {
    it('drops expanded folders inside a collapsed one', () => {
        assert.deepEquals(
            toVisibleFolderPaths([
                'a',
                'a/b',
                'c/d',
            ]),
            [
                '',
                'a',
                'a/b',
            ],
        );
    });
});

describe(buildFileTreeRows.name, () => {
    it('nests expanded folders and shows the last change for each file', () => {
        assert.deepEquals(
            buildFileTreeRows({
                tree: {
                    folders: [
                        {
                            path: '',
                            isMissing: false,
                            entries: [
                                {
                                    name: 'src',
                                    isFolder: true,
                                    isIgnored: false,
                                },
                                {
                                    name: 'dist',
                                    isFolder: true,
                                    isIgnored: true,
                                },
                                {
                                    name: 'a.md',
                                    isFolder: false,
                                    isIgnored: false,
                                },
                            ],
                        },
                        {
                            path: 'src',
                            isMissing: false,
                            entries: [
                                {
                                    name: 'b.ts',
                                    isFolder: false,
                                    isIgnored: false,
                                },
                            ],
                        },
                    ],
                    changes: [
                        {
                            path: 'src/b.ts',
                            change: GitFileChange.Added,
                        },
                        {
                            path: 'src/b.ts',
                            change: GitFileChange.Modified,
                        },
                    ],
                },
                expandedPaths: [
                    'src',
                ],
            }),
            [
                {
                    path: 'src',
                    name: 'src',
                    depth: 0,
                    isFolder: true,
                    isExpanded: true,
                    isIgnored: false,
                    change: undefined,
                    hasChanges: true,
                },
                {
                    path: 'src/b.ts',
                    name: 'b.ts',
                    depth: 1,
                    isFolder: false,
                    isExpanded: false,
                    isIgnored: false,
                    change: GitFileChange.Modified,
                    hasChanges: false,
                },
                {
                    path: 'dist',
                    name: 'dist',
                    depth: 0,
                    isFolder: true,
                    isExpanded: false,
                    isIgnored: true,
                    change: undefined,
                    hasChanges: false,
                },
                {
                    path: 'a.md',
                    name: 'a.md',
                    depth: 0,
                    isFolder: false,
                    isExpanded: false,
                    isIgnored: false,
                    change: undefined,
                    hasChanges: false,
                },
            ],
        );
    });
});
