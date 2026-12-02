import {definePlugin} from '@agent-storm/core/frontend';
import {linearPluginId} from './linear-api.js';
import {linearActivity} from './ui/elements/linear-activity.js';
import {linearPane} from './ui/elements/linear-pane.js';
import {linearSettingsSection} from './ui/elements/linear-settings-section.js';
import {linearPriorityReasons} from './util/priority-reasons.js';

export const linearPlugin = definePlugin({
    id: linearPluginId,
    name: 'Linear',
    description: 'A Linear tab with your views, Linear tabs for tickets, and priority flags.',
    activities: [
        linearActivity,
    ],
    panes: [
        linearPane,
    ],
    settingsSections: [
        linearSettingsSection,
    ],
    priorityReasonSources: [
        linearPriorityReasons,
    ],
});
