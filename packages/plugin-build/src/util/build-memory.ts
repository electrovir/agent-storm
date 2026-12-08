import {
    defineFolderSetting,
    defineNumberSetting,
    defineSetting,
    sidebarWidth,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {defineShape, enumShape, nullableShape} from 'object-shape-tester';
import {AiProvider, ReasoningEffort, RuntimeMode} from '../build-api.js';

/** A composer attachment once its upload has landed. */
export const savedAttachmentShape = defineShape({
    id: '',
    name: '',
    tag: '',
    path: '',
    imageUrl: nullableShape(''),
    textPreview: nullableShape(''),
});

/** Moves values kept under the plugin's legacy id, `build-v2`, to the keys below. */
function migrateLegacyKeys() {
    const legacyKeyPattern = /^agent-storm:build-v2(?=[:-])/;
    try {
        createArray(localStorage.length, (index) => localStorage.key(index))
            .filter(check.isString)
            .filter((key) => legacyKeyPattern.test(key))
            .forEach((key) => {
                const value = localStorage.getItem(key);
                if (value != undefined) {
                    localStorage.setItem(key.replace(legacyKeyPattern, 'agent-storm:build'), value);
                }
                localStorage.removeItem(key);
            });
    } catch {
        /** Storage can be unavailable, as in a private window, and then there's nothing to move. */
    }
}

migrateLegacyKeys();

/** The Build tab's memory, restored whenever the tab opens with nothing selected. */
export const buildMemory = {
    /** Same as the main sidebar's width setting, for the Build tab's sidebar. */
    sidebarWidth: defineNumberSetting({
        key: 'agent-storm:build-sidebar-width',
        bounds: sidebarWidth,
    }),
    /** Id of the last selected thread. */
    selectedThread: defineSetting<string | undefined>({
        key: 'agent-storm:build:selected-thread',
        defaultValue: undefined,
        parse(raw) {
            return raw || undefined;
        },
        serialize(value) {
            return value || undefined;
        },
    }),
    /** The project of the new-thread composer that was open, so a reload reopens it. */
    draftRepoPath: defineSetting<string | undefined>({
        key: 'agent-storm:build:draft-repo-path',
        defaultValue: undefined,
        parse(raw) {
            return raw || undefined;
        },
        serialize(value) {
            return value || undefined;
        },
    }),
    /** Each chat's unsent message, keyed by `toComposerDraftKey`. */
    composerDrafts: defineFolderSetting({
        key: 'agent-storm:build:composer-drafts',
        valueShape: '',
    }),
    /**
     * Each new chat's unsent title, model, runtime mode, and priority, keyed by
     * `toComposerDraftKey`.
     */
    newThreadSettings: defineFolderSetting({
        key: 'agent-storm:build:new-thread-settings',
        valueShape: defineShape({
            title: '',
            modelSelection: nullableShape(
                defineShape({
                    provider: enumShape(AiProvider),
                    model: '',
                    effort: nullableShape(enumShape(ReasoningEffort)),
                    speedTier: nullableShape(''),
                }),
            ),
            /** Unset to use the folder's or global default. */
            runtimeMode: nullableShape(enumShape(RuntimeMode)),
            isPriority: false,
            /**
             * Never read or written, so a new chat always starts on the folder's default auth.
             * Still in the shape because removing it would fail the shape check on maps saved with
             * it and discard every folder's saved settings.
             */
            authMethodId: nullableShape(''),
        }),
    }),
    /**
     * Each chat's unsent answers to its pending question, keyed by `toComposerDraftKey`. Once a
     * different request is pending, they seed its draft.
     */
    questionDrafts: defineFolderSetting({
        key: 'agent-storm:build:question-drafts',
        valueShape: defineShape({
            requestId: '',
            questionIndex: 0,
            answers: [
                defineShape({
                    selectedLabels: [
                        '',
                    ],
                    customAnswer: '',
                    /** Optional so drafts saved without it still pass the shape check. */
                    attachments: nullableShape([
                        savedAttachmentShape,
                    ]),
                }),
            ],
        }),
    }),
    /** The PR each thread last opened its Diff and Review tabs for, keyed by thread id. */
    reviewTabsPrUrl: defineFolderSetting({
        key: 'agent-storm:build:review-tabs-pr-url',
        valueShape: '',
    }),
    /** Each chat's uploaded attachments, keyed by `toComposerDraftKey`. */
    composerAttachments: defineFolderSetting({
        key: 'agent-storm:build:composer-attachments',
        valueShape: [
            savedAttachmentShape,
        ],
    }),
};

/**
 * The sidebar's new-thread composer keeps one draft per project. Other blank tabs use their tab
 * IDs.
 */
export function toComposerDraftKey({
    threadId,
    repoPath,
    draftTabId,
}: Readonly<{
    threadId: string | undefined;
    repoPath: string;
    draftTabId?: string | undefined;
}>) {
    return threadId || (draftTabId ? `tab:${draftTabId}` : `new:${repoPath}`);
}
