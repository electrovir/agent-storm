import {definePluginSettings, PluginSettingKind} from '@agent-storm/core/frontend';

/** The Build plugin's own settings, shown on its page in the Settings modal's Plugins section. */
export const buildSettings = definePluginSettings({
    isReviewTabsAutomatic: {
        kind: PluginSettingKind.Boolean,
        label: 'Add review tabs automatically',
        description:
            "When a thread's PR starts waiting on your review, add Diff and Review tabs to its tabs. New threads for such a PR start with them too.",
        default: true,
    },
});
