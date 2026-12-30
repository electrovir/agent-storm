import {tabSelectionShape} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {defineFolderSetting, localStorageClient, scrollbackLimit} from './local-storage-client.js';

describe('localStorageClient', () => {
    const fileByFolder = defineFolderSetting({
        key: 'agent-storm:test:file-by-folder',
        valueShape: '',
    });

    it('writes and removes one folder’s entry without touching the others', () => {
        fileByFolder.clear();
        fileByFolder.writeFolder({
            folder: '/repo-a',
            value: 'a.ts',
        });
        fileByFolder.writeFolder({
            folder: '/repo-b',
            value: 'b.ts',
        });
        fileByFolder.writeFolder({
            folder: '/repo-a',
            value: undefined,
        });
        assert.deepEquals(fileByFolder.read(), {
            '/repo-b': 'b.ts',
        });
        fileByFolder.clear();
    });
    it('discards a stored map that does not match its shape', () => {
        globalThis.localStorage.setItem(
            fileByFolder.key,
            JSON.stringify({
                '/repo': 5,
            }),
        );
        assert.deepEquals(fileByFolder.read(), {});
        fileByFolder.clear();
    });
    it('reuses validated string entries across edits and reads changes from other windows', () => {
        const folder = '/repo';
        const originalParse = JSON.parse;
        let parseCount = 0;
        fileByFolder.clear();
        globalThis.localStorage.setItem(
            fileByFolder.key,
            JSON.stringify({
                [folder]: 'initial draft',
                '/other': 'other draft',
            }),
        );
        const unsubscribe = fileByFolder.subscribe((folders) => {
            folders[folder] = 'subscriber edit';
        });
        JSON.parse = (...args) => {
            parseCount++;
            const parsed: unknown = originalParse(...args);
            return parsed;
        };
        try {
            [
                'first edit',
                'second edit',
                'third edit',
            ].forEach((value) => {
                fileByFolder.writeFolder({
                    folder,
                    value,
                });
                assert.strictEquals(fileByFolder.readFolder(folder), value);
            });
            const parsesAfterEdits = parseCount;

            globalThis.localStorage.setItem(
                fileByFolder.key,
                JSON.stringify({
                    [folder]: 'other window',
                }),
            );
            assert.deepEquals(fileByFolder.read(), {
                [folder]: 'other window',
            });
            assert.deepEquals(
                {
                    parsesAfterEdits,
                    parsesAfterOtherWindow: parseCount,
                },
                {
                    parsesAfterEdits: 1,
                    parsesAfterOtherWindow: 2,
                },
            );
        } finally {
            JSON.parse = originalParse;
            unsubscribe();
            fileByFolder.clear();
        }
    });
    it('reads later browser writes and keeps returned selections independent', () => {
        const selections = defineFolderSetting({
            key: 'agent-storm:test:selections',
            valueShape: tabSelectionShape,
        });
        const folder = '/repo';
        const saved = {
            activeGroupId: 'group',
            activeTabIdByGroup: {
                group: 'tab',
            },
        };
        const latest = {
            ...saved,
            activeTabIdByGroup: {
                group: 'new-tab',
            },
        };
        selections.writeFolder({
            folder,
            value: saved,
        });
        try {
            assertWrap.isDefined(selections.readFolder(folder)).activeTabIdByGroup.group =
                'local-tab';
            assertWrap.isDefined(selections.read()[folder]).activeTabIdByGroup.group =
                'another-local-tab';
            assert.deepEquals(selections.readFolder(folder), saved);

            globalThis.localStorage.setItem(
                selections.key,
                JSON.stringify({
                    [folder]: latest,
                }),
            );
            assert.deepEquals(selections.readFolder(folder), latest);
            selections.clear();
            assert.isUndefined(selections.readFolder(folder));
        } finally {
            selections.clear();
        }
    });
    it('clamps a stored number into its bounds and rounds integer settings', () => {
        globalThis.localStorage.setItem(localStorageClient.scrollbackLimit.key, '12.6');
        const belowMin = localStorageClient.scrollbackLimit.read();
        globalThis.localStorage.setItem(localStorageClient.scrollbackLimit.key, '1234.4');
        const rounded = localStorageClient.scrollbackLimit.read();
        globalThis.localStorage.setItem(localStorageClient.scrollbackLimit.key, 'junk');
        const fallback = localStorageClient.scrollbackLimit.read();
        localStorageClient.scrollbackLimit.clear();
        assert.deepEquals(
            [
                belowMin,
                rounded,
                fallback,
            ],
            [
                scrollbackLimit.min,
                1234,
                scrollbackLimit.default,
            ],
        );
    });
});
