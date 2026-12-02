import {
    defineNumberSetting,
    defineRememberedSelection,
    sidebarWidth,
} from '@agent-storm/core/frontend';
import {defineShape} from 'object-shape-tester';

/** The Linear tab's memory, restored whenever the tab opens with nothing selected. */
export const linearMemory = {
    /** Same as the main sidebar's width setting, for the Linear tab's sidebar. */
    sidebarWidth: defineNumberSetting({
        key: 'agent-storm:linear-sidebar-width',
        bounds: sidebarWidth,
    }),
    /** The id of the last selected view. */
    selectedView: defineRememberedSelection('agent-storm:linear:selected-view'),
};

/** A Linear tab's own state: the tickets it opened, which its back and forward buttons walk. */
export const linearTabStateShape = defineShape({
    /** Ticket identifiers, oldest first. `''` stands for the folder's own ticket. */
    history: [
        '',
    ],
    historyIndex: 0,
});

export type LinearTabState = typeof linearTabStateShape.runtimeType;
