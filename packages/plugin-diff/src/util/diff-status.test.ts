import {GitDiffSide, GitFileChange} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {type GitDiffFile} from '../diff-api.js';
import {
    allSelectValues,
    filterStatusByPath,
    findFileIndexBySelectValue,
    findFileValueAtOffset,
    findSelected,
    findSelectedFiles,
    findSelectValueForPath,
    findSelectValueRange,
    hasCompleteCommittedDiff,
    nextSideValue,
    reselectValue,
    retainAvailableMarks,
    toSelectValue,
    withFilesMoved,
} from './diff-status.js';

function createFile(path: string): GitDiffFile {
    return {
        path,
        change: GitFileChange.Modified,
        oldPath: null,
        insertions: 1,
        deletions: 0,
    };
}

describe(hasCompleteCommittedDiff.name, () => {
    it('reuses final placeholders for pinned pull requests', () => {
        const request = {
            side: GitDiffSide.PullRequest,
            baseCommit: '1234',
            headCommit: '5678',
        };
        const file = createFile('asset.pdf');
        const placeholder = {
            oldContent: '',
            newContent: '',
            isImage: false,
            tooLargeOrBinary: true,
            canShowAnyway: false,
        };

        assert.deepEquals(
            {
                pinned: hasCompleteCommittedDiff(request, file, placeholder),
                unpinned: hasCompleteCommittedDiff(
                    {
                        ...request,
                        headCommit: undefined,
                    },
                    file,
                    placeholder,
                ),
                workingTree: hasCompleteCommittedDiff(
                    {
                        ...request,
                        side: GitDiffSide.Unstaged,
                    },
                    file,
                    placeholder,
                ),
                expandable: hasCompleteCommittedDiff(request, file, {
                    ...placeholder,
                    canShowAnyway: true,
                }),
                missing: hasCompleteCommittedDiff(request, file, {
                    ...placeholder,
                    tooLargeOrBinary: false,
                }),
            },
            {
                pinned: true,
                unpinned: false,
                workingTree: false,
                expandable: false,
                missing: false,
            },
        );
    });
});

const status = {
    staged: [
        createFile('staged.ts'),
    ],
    unstaged: [
        createFile('first.ts'),
        createFile('second.ts'),
        createFile('third.ts'),
    ],
    pullRequest: [],
};

describe(withFilesMoved.name, () => {
    it('preserves the destination entry when staging a partly staged file', () => {
        const partlyStaged = {
            ...status,
            staged: [
                {
                    ...createFile('first.ts'),
                    deletions: 3,
                },
            ],
        };
        const file = status.unstaged[0];
        assert.isDefined(file);
        const moved = withFilesMoved(partlyStaged, [
            {
                side: GitDiffSide.Unstaged,
                file,
            },
        ]);

        assert.strictEquals(moved.staged, partlyStaged.staged);
        assert.deepEquals(moved.unstaged, status.unstaged.slice(1));
    });
});

describe(filterStatusByPath.name, () => {
    it('keeps only files whose path contains the query, ignoring case', () => {
        assert.deepEquals(
            filterStatusByPath({
                status,
                query: 'IRD',
            }),
            {
                staged: [],
                unstaged: [
                    createFile('third.ts'),
                ],
                pullRequest: [],
            },
        );
    });
    it('restores matches when the query is broadened or replaced', () => {
        const searchStatus = {
            ...status,
        };
        const matches = [
            'IR',
            'hIR',
            'ir',
            'SECOND',
        ].map((query) => {
            return filterStatusByPath({
                status: searchStatus,
                query,
            })?.unstaged.map(({path}) => path);
        });

        assert.deepEquals(matches, [
            [
                'first.ts',
                'third.ts',
            ],
            ['third.ts'],
            [
                'first.ts',
                'third.ts',
            ],
            ['second.ts'],
        ]);
    });
    it('returns the status untouched for an empty query', () => {
        assert.strictEquals(
            filterStatusByPath({
                status,
                query: '',
            }),
            status,
        );
    });
    it('keeps the same lists while their matches stay the same', () => {
        const broad = filterStatusByPath({
            status,
            query: 'i',
        });
        const narrower = filterStatusByPath({
            status,
            query: 'first',
        });
        assert.strictEquals(narrower?.staged, broad?.staged);
        assert.deepEquals(
            narrower?.unstaged.map(({path}) => path),
            ['first.ts'],
        );
        assert.strictEquals(
            filterStatusByPath({
                status,
                query: 'first.ts',
            }),
            narrower,
        );
    });
});

describe(findFileIndexBySelectValue.name, () => {
    it('skips other sides and reuses the first index of a repeated path', () => {
        const reads = {
            path: 0,
        };
        const files = [
            {
                ...createFile('first.ts'),
                get path() {
                    reads.path++;
                    return 'first.ts';
                },
            },
            createFile('second.ts'),
            createFile('first.ts'),
        ];
        function lookup(value: string | undefined) {
            return findFileIndexBySelectValue({
                files,
                side: GitDiffSide.Unstaged,
                value,
            });
        }

        assert.deepEquals(
            [
                lookup(undefined),
                lookup(toSelectValue(GitDiffSide.Staged, 'first.ts')),
                reads.path,
                lookup(toSelectValue(GitDiffSide.Unstaged, 'second.ts')),
                lookup(toSelectValue(GitDiffSide.Unstaged, 'first.ts')),
                lookup(toSelectValue(GitDiffSide.Unstaged, 'first.ts\0other')),
                reads.path,
            ],
            [
                undefined,
                undefined,
                0,
                1,
                0,
                undefined,
                1,
            ],
        );
    });
});

describe(findSelected.name, () => {
    it('reads later files only when a lookup reaches them', () => {
        const accesses = {
            laterPathReads: 0,
        };
        const first = createFile('first.ts');
        const later = {
            ...createFile('later.ts'),
            get path() {
                accesses.laterPathReads++;
                return 'later.ts';
            },
        };
        const indexedStatus = {
            ...status,
            unstaged: [
                first,
                later,
            ],
        };
        const firstValue = toSelectValue(GitDiffSide.Unstaged, 'first.ts');
        const laterValue = toSelectValue(GitDiffSide.Unstaged, 'later.ts');
        assert.strictEquals(findSelected(indexedStatus, firstValue)?.file, first);
        const firstLookupReads = accesses.laterPathReads;
        assert.strictEquals(findSelected(indexedStatus, laterValue)?.file, later);
        assert.strictEquals(findSelected(indexedStatus, firstValue)?.file, first);
        assert.strictEquals(findSelected(indexedStatus, laterValue)?.file, later);
        assert.deepEquals(
            {
                firstLookupReads,
                totalReads: accesses.laterPathReads,
            },
            {
                firstLookupReads: 0,
                totalReads: 1,
            },
        );
    });

    it('reads the file from the list its side names', () => {
        assert.deepEquals(
            [
                findSelected(status, toSelectValue(GitDiffSide.Staged, 'staged.ts')),
                findSelected(status, toSelectValue(GitDiffSide.Unstaged, 'staged.ts')),
                findSelected(status, toSelectValue(GitDiffSide.Unstaged, 'second.ts')),
            ],
            [
                {
                    side: GitDiffSide.Staged,
                    file: createFile('staged.ts'),
                },
                undefined,
                {
                    side: GitDiffSide.Unstaged,
                    file: createFile('second.ts'),
                },
            ],
        );
    });
    it('rejects a value whose side is not a known side', () => {
        assert.isUndefined(
            findSelected(
                status,
                [
                    'bogus',
                    'first.ts',
                ].join('\0'),
            ),
        );
    });
});

describe(findSelectedFiles.name, () => {
    it('reuses marked targets until either the marks or the Git status changes', () => {
        const markedValues = [
            toSelectValue(GitDiffSide.Unstaged, 'first.ts'),
        ];
        const originalTargets = findSelectedFiles(status, markedValues);
        assert.strictEquals(findSelectedFiles(status, markedValues), originalTargets);

        const movedFile = createFile('first.ts');
        const updatedStatus = {
            ...status,
            staged: [movedFile],
            unstaged: status.unstaged.slice(1),
        };
        assert.deepEquals(
            [
                findSelectedFiles(updatedStatus, markedValues),
                findSelectedFiles(updatedStatus, [toSelectValue(GitDiffSide.Staged, 'first.ts')]),
            ],
            [
                [],
                [
                    {
                        side: GitDiffSide.Staged,
                        file: movedFile,
                    },
                ],
            ],
        );
    });

    it('returns marks in order and chooses the first file when paths repeat on a side', () => {
        const sharedPath = 'first.ts';
        const stagedFile = createFile(sharedPath);
        const unstagedFile = {
            ...createFile(sharedPath),
            insertions: 4,
        };
        const markedStatus = {
            ...status,
            staged: [
                stagedFile,
                {
                    ...stagedFile,
                    insertions: 2,
                },
            ],
            unstaged: [
                unstagedFile,
            ],
        };
        assert.deepEquals(
            findSelectedFiles(markedStatus, [
                toSelectValue(GitDiffSide.Unstaged, sharedPath),
                toSelectValue(GitDiffSide.Staged, 'missing.ts'),
                toSelectValue(GitDiffSide.Staged, sharedPath),
                toSelectValue(GitDiffSide.Unstaged, sharedPath),
            ]),
            [
                {
                    side: GitDiffSide.Unstaged,
                    file: unstagedFile,
                },
                {
                    side: GitDiffSide.Staged,
                    file: stagedFile,
                },
                {
                    side: GitDiffSide.Unstaged,
                    file: unstagedFile,
                },
            ],
        );
    });
});

describe(findFileValueAtOffset.name, () => {
    it('steps to a neighbor without indexing the other sides', () => {
        const staged = createFile('untouched.ts');
        const reads = {
            stagedPath: 0,
        };
        const freshStatus = {
            ...status,
            staged: [
                {
                    ...staged,
                    get path() {
                        reads.stagedPath++;
                        return staged.path;
                    },
                },
            ],
        };
        const next = findFileValueAtOffset({
            status: freshStatus,
            currentValue: toSelectValue(GitDiffSide.Unstaged, 'first.ts'),
            offset: 1,
        });
        assert.deepEquals(
            {
                next,
                stagedPathReads: reads.stagedPath,
            },
            {
                next: toSelectValue(GitDiffSide.Unstaged, 'second.ts'),
                stagedPathReads: 0,
            },
        );
    });

    it('crosses a side boundary without indexing later files', () => {
        const unrelatedFile = createFile('unrelated.ts');
        const reads = {
            unrelatedPath: 0,
        };
        const freshStatus = {
            ...status,
            pullRequest: [
                {
                    ...unrelatedFile,
                    get path() {
                        reads.unrelatedPath++;
                        return unrelatedFile.path;
                    },
                },
            ],
        };
        const next = findFileValueAtOffset({
            status: freshStatus,
            currentValue: toSelectValue(GitDiffSide.Staged, 'staged.ts'),
            offset: 1,
        });
        assert.deepEquals(
            {
                next,
                unrelatedPathReads: reads.unrelatedPath,
            },
            {
                next: toSelectValue(GitDiffSide.Unstaged, 'first.ts'),
                unrelatedPathReads: 0,
            },
        );
    });

    it('uses the first occurrence of a repeated path for navigation and ranges', () => {
        const repeatedStatus = {
            ...status,
            unstaged: [
                ...status.unstaged,
                createFile('first.ts'),
            ],
        };
        const first = toSelectValue(GitDiffSide.Unstaged, 'first.ts');
        const second = toSelectValue(GitDiffSide.Unstaged, 'second.ts');
        assert.deepEquals(
            {
                next: findFileValueAtOffset({
                    status: repeatedStatus,
                    currentValue: first,
                    offset: 1,
                }),
                range: findSelectValueRange({
                    status: repeatedStatus,
                    anchorValue: first,
                    value: second,
                }),
            },
            {
                next: second,
                range: [
                    first,
                    second,
                ],
            },
        );
    });

    it('walks across sides and stops at the ends after a caller edits their own list', () => {
        const stagedValue = toSelectValue(GitDiffSide.Staged, 'staged.ts');
        const lastValue = toSelectValue(GitDiffSide.Unstaged, 'third.ts');
        allSelectValues(status).reverse();

        assert.deepEquals(
            [
                findFileValueAtOffset({
                    status,
                    currentValue: stagedValue,
                    offset: -1,
                }),
                findFileValueAtOffset({
                    status,
                    currentValue: stagedValue,
                    offset: 1,
                }),
                findFileValueAtOffset({
                    status,
                    currentValue: lastValue,
                    offset: 1,
                }),
            ],
            [
                stagedValue,
                toSelectValue(GitDiffSide.Unstaged, 'first.ts'),
                lastValue,
            ],
        );
    });
});

describe(findSelectValueForPath.name, () => {
    it('keeps the open side and falls back to file menu order', () => {
        const path = 'first.ts';
        const stagedStatus = {
            ...status,
            staged: [
                ...status.staged,
                createFile(path),
            ],
        };
        const preferredValue = toSelectValue(GitDiffSide.Unstaged, path);
        assert.deepEquals(
            [
                findSelectValueForPath({
                    status: stagedStatus,
                    path,
                    preferredValue,
                }),
                findSelectValueForPath({
                    status: stagedStatus,
                    path,
                    preferredValue: undefined,
                }),
                findSelectValueForPath({
                    status: stagedStatus,
                    path: 'missing.ts',
                    preferredValue,
                }),
            ],
            [
                preferredValue,
                toSelectValue(GitDiffSide.Staged, path),
                undefined,
            ],
        );
    });
});

describe(reselectValue.name, () => {
    it('follows a file to the other side before falling back to the first file', () => {
        const movedStatus = {
            ...status,
            staged: [
                createFile('other.ts'),
                createFile('first.ts'),
            ],
            unstaged: [
                createFile('second.ts'),
            ],
        };
        assert.deepEquals(
            [
                reselectValue(toSelectValue(GitDiffSide.Unstaged, 'second.ts'), movedStatus),
                reselectValue(toSelectValue(GitDiffSide.Unstaged, 'first.ts'), movedStatus),
                reselectValue(toSelectValue(GitDiffSide.Unstaged, 'first.ts'), {
                    ...movedStatus,
                    unstaged: [],
                }),
                reselectValue(toSelectValue(GitDiffSide.Unstaged, 'gone.ts'), movedStatus),
                reselectValue(undefined, movedStatus),
            ],
            [
                toSelectValue(GitDiffSide.Unstaged, 'second.ts'),
                toSelectValue(GitDiffSide.Staged, 'first.ts'),
                toSelectValue(GitDiffSide.Staged, 'first.ts'),
                toSelectValue(GitDiffSide.Staged, 'other.ts'),
                toSelectValue(GitDiffSide.Staged, 'other.ts'),
            ],
        );
    });
});

describe(retainAvailableMarks.name, () => {
    it('drops keys with extra separators even when their file path exists', () => {
        const file = createFile('first.ts');
        const markedValue = toSelectValue(GitDiffSide.Unstaged, file.path);
        assert.deepEquals(
            retainAvailableMarks({
                status: {
                    staged: [],
                    unstaged: [file],
                    pullRequest: [],
                },
                markedValues: [
                    `${markedValue}\0`,
                    markedValue,
                    `${markedValue}\0extra`,
                ],
            }),
            [markedValue],
        );
    });

    it('checks multiple marks without reading unmarked sides or later files', () => {
        const accesses = {
            unrelatedPathReads: 0,
        };
        const unrelated = {
            ...createFile('unrelated.ts'),
            get path() {
                accesses.unrelatedPathReads++;
                return 'unrelated.ts';
            },
        };
        const markedValues = [
            toSelectValue(GitDiffSide.Unstaged, 'first.ts'),
            toSelectValue(GitDiffSide.Unstaged, 'second.ts'),
        ];
        assert.strictEquals(
            retainAvailableMarks({
                status: {
                    staged: [unrelated],
                    unstaged: [
                        createFile('first.ts'),
                        createFile('second.ts'),
                        unrelated,
                    ],
                    pullRequest: [unrelated],
                },
                markedValues,
            }),
            markedValues,
        );
        assert.strictEquals(accesses.unrelatedPathReads, 0);
    });

    it('checks new marks and drops a file removed by a later status read', () => {
        const staged = toSelectValue(GitDiffSide.Staged, 'staged.ts');
        const markedValues = [
            staged,
            toSelectValue(GitDiffSide.Unstaged, 'first.ts'),
        ];
        assert.strictEquals(
            retainAvailableMarks({
                status,
                markedValues,
            }),
            markedValues,
        );
        assert.deepEquals(
            [
                retainAvailableMarks({
                    status,
                    markedValues: [
                        ...markedValues,
                        toSelectValue(GitDiffSide.Unstaged, 'staged.ts'),
                    ],
                }),
                retainAvailableMarks({
                    status: {
                        ...status,
                        unstaged: status.unstaged.slice(1),
                    },
                    markedValues,
                }),
            ],
            [
                markedValues,
                [staged],
            ],
        );
    });
});

describe(nextSideValue.name, () => {
    it('uses the file position already found when resolving the selection', () => {
        const accesses = {
            earlierPathReads: 0,
        };
        const selectedPath = 'selected.ts';
        const nextPath = 'next.ts';
        const nextStatus = {
            ...status,
            unstaged: [
                {
                    ...createFile('earlier.ts'),
                    get path() {
                        accesses.earlierPathReads++;
                        return 'earlier.ts';
                    },
                },
                createFile(selectedPath),
                createFile(nextPath),
            ],
        };
        const selected = findSelected(
            nextStatus,
            toSelectValue(GitDiffSide.Unstaged, selectedPath),
        );
        assert.isDefined(selected);
        const readsAfterSelection = accesses.earlierPathReads;
        assert.deepEquals(
            {
                nextValue: nextSideValue(nextStatus, selected),
                extraReads: accesses.earlierPathReads - readsAfterSelection,
            },
            {
                nextValue: toSelectValue(GitDiffSide.Unstaged, nextPath),
                extraReads: 0,
            },
        );
    });

    it('opens the neighbor that slides into the moved file’s place', () => {
        assert.deepEquals(
            [
                nextSideValue(status, {
                    side: GitDiffSide.Unstaged,
                    file: createFile('second.ts'),
                }),
                nextSideValue(status, {
                    side: GitDiffSide.Unstaged,
                    file: createFile('third.ts'),
                }),
                nextSideValue(status, {
                    side: GitDiffSide.Staged,
                    file: createFile('staged.ts'),
                }),
            ],
            [
                toSelectValue(GitDiffSide.Unstaged, 'third.ts'),
                toSelectValue(GitDiffSide.Unstaged, 'second.ts'),
                undefined,
            ],
        );
    });
});
