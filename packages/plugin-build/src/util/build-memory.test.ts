import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {buildMemory, toComposerDraftKey} from './build-memory.js';

describe(toComposerDraftKey.name, () => {
    it('keeps unsent messages in separate AI Chat tabs and the sidebar composer', () => {
        const composer = {
            threadId: undefined,
            repoPath: '/repos/draft-fixture',
        };
        const firstTab = toComposerDraftKey({
            ...composer,
            draftTabId: 'ai-chat:first',
        });
        const secondTab = toComposerDraftKey({
            ...composer,
            draftTabId: 'ai-chat:second',
        });
        const sidebar = toComposerDraftKey(composer);
        const drafts = [
            firstTab,
            secondTab,
            sidebar,
        ];
        function readDrafts() {
            return drafts.map((folder) => buildMemory.composerDrafts.readFolder(folder));
        }
        try {
            buildMemory.composerDrafts.writeFolder({
                folder: firstTab,
                value: 'First tab draft',
            });
            buildMemory.composerDrafts.writeFolder({
                folder: secondTab,
                value: 'Second tab draft',
            });
            buildMemory.composerDrafts.writeFolder({
                folder: sidebar,
                value: 'Sidebar draft',
            });
            const beforeSending = readDrafts();
            buildMemory.composerDrafts.writeFolder({
                folder: firstTab,
                value: undefined,
            });
            assert.deepEquals(
                {
                    beforeSending,
                    afterSending: readDrafts(),
                },
                {
                    beforeSending: [
                        'First tab draft',
                        'Second tab draft',
                        'Sidebar draft',
                    ],
                    afterSending: [
                        undefined,
                        'Second tab draft',
                        'Sidebar draft',
                    ],
                },
            );
        } finally {
            drafts.forEach((folder) => {
                buildMemory.composerDrafts.writeFolder({
                    folder,
                    value: undefined,
                });
            });
        }
    });
});
