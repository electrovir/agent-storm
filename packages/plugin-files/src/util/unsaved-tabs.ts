import {basename} from '@agent-storm/plugin-diff/src/ui/elements/diff-file-row.js';

/**
 * The open path of each Files tab whose editor holds unsaved edits, by tab id. The edits live in
 * the tab's element, which the pane's close hook can't reach.
 */
export const unsavedPathsByTabId = new Map<string, string>();

/** Asks before unsaved edits to `path` are thrown away. */
export function confirmDiscard(path: string) {
    return globalThis.confirm(`Discard unsaved changes to ${basename(path)}?`);
}
