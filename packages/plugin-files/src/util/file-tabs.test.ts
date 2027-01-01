import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {closeFileTab, movePath, openFileTab, resolveFileTabs} from './file-tabs.js';

describe(resolveFileTabs.name, () => {
    it('puts an open path that is not a tab yet in the preview tab', () => {
        assert.deepEquals(
            resolveFileTabs({
                openPath: 'c.ts',
                tabPaths: [
                    'a.ts',
                    'b.ts',
                ],
                previewPath: 'a.ts',
            }),
            {
                openPath: 'c.ts',
                tabPaths: [
                    'c.ts',
                    'b.ts',
                ],
                previewPath: 'c.ts',
            },
        );
    });
    it('appends it when there is no preview tab', () => {
        assert.deepEquals(
            resolveFileTabs({
                openPath: 'c.ts',
                tabPaths: [
                    'a.ts',
                ],
                previewPath: '',
            }),
            {
                openPath: 'c.ts',
                tabPaths: [
                    'a.ts',
                    'c.ts',
                ],
                previewPath: 'c.ts',
            },
        );
    });
});

describe(openFileTab.name, () => {
    const tabs = {
        openPath: 'a.ts',
        tabPaths: [
            'a.ts',
            'b.ts',
        ],
        previewPath: 'b.ts',
    };
    it('keeps the preview tab when a pinned open lands in another tab', () => {
        assert.deepEquals(
            openFileTab({
                tabs,
                path: 'a.ts',
                isPinned: true,
            }),
            {
                openPath: 'a.ts',
                tabPaths: [
                    'a.ts',
                    'b.ts',
                ],
                previewPath: 'b.ts',
            },
        );
    });
    it('pins the preview tab when a pinned open lands in it', () => {
        assert.deepEquals(
            openFileTab({
                tabs,
                path: 'c.ts',
                isPinned: true,
            }),
            {
                openPath: 'c.ts',
                tabPaths: [
                    'a.ts',
                    'c.ts',
                ],
                previewPath: '',
            },
        );
    });
});

describe(closeFileTab.name, () => {
    it('shows the left neighbor after closing the last tab', () => {
        assert.deepEquals(
            closeFileTab({
                tabs: {
                    openPath: 'b.ts',
                    tabPaths: [
                        'a.ts',
                        'b.ts',
                    ],
                    previewPath: 'b.ts',
                },
                path: 'b.ts',
            }),
            {
                openPath: 'a.ts',
                tabPaths: [
                    'a.ts',
                ],
                previewPath: '',
            },
        );
    });
});

describe(movePath.name, () => {
    it('moves paths inside a renamed folder but not a sibling sharing its prefix', () => {
        assert.deepEquals(
            [
                'src',
                'src/a.ts',
                'src-old/a.ts',
            ].map((path) => {
                return movePath({
                    path,
                    fromPath: 'src',
                    toPath: 'lib',
                });
            }),
            [
                'lib',
                'lib/a.ts',
                'src-old/a.ts',
            ],
        );
    });
});
