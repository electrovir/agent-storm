import {splitFilePath} from '@agent-storm/common';

/**
 * The open paths holding unsaved edits, for each Files tab that has any, by tab id. The edits live
 * in the tab's element, which the pane's close hook can't reach.
 */
export const unsavedPathsByTabId = new Map<string, ReadonlyArray<string>>();

/** Asks before unsaved edits to `paths` are thrown away. */
export function confirmDiscard(paths: ReadonlyArray<string>) {
    return globalThis.confirm(
        `Discard unsaved changes to ${paths.map((path) => splitFilePath(path).name).join(', ')}?`,
    );
}
