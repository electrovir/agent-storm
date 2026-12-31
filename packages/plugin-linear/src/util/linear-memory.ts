import {
    defineNumberSetting,
    defineRememberedSelection,
    sidebarWidth,
} from '@agent-storm/core/frontend';

/** The Linear tab's memory, restored whenever the tab opens with nothing selected. */
export const linearMemory = {
    /** Same as the main sidebar's width setting, for the Linear tab's sidebar. */
    sidebarWidth: defineNumberSetting({
        key: 'agent-storm:linear-sidebar-width',
        bounds: sidebarWidth,
    }),
    /** The first route segment of the last selected list or inbox. */
    selectedPage: defineRememberedSelection('agent-storm:linear:selected-page'),
    /** The organization id of the last selected Linear workspace. */
    selectedAccount: defineRememberedSelection('agent-storm:linear:selected-account'),
};
