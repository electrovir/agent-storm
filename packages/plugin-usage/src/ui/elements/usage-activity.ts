import {defineActivity} from '@agent-storm/core/frontend';
import {html} from 'element-vir';
import {usagePluginId} from '../../usage-api.js';
import {VirUsageView} from './vir-usage-view.element.js';

/** Plan limits and AI spending across the app's plugins. */
export const usageActivity = defineActivity({
    id: usagePluginId,
    label: 'Usage',
    isEnabledByDefault: true,
    mobileMenuTitle: 'Usage',
    sidebar: undefined,
    isKeptMounted: true,
    render({context, isShown}) {
        return html`
            <${VirUsageView.assign({
                hourCycle: context.hourCycle,
                isShown,
            })}></${VirUsageView}>
        `;
    },
});
