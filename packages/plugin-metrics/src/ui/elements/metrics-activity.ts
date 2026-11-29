import {defineActivity} from '@agent-storm/core/frontend';
import {html} from 'element-vir';
import {metricsPluginId} from '../../metrics-api.js';
import {VirMetricsView} from './vir-metrics-view.element.js';

/** Dashboards of CloudWatch metrics and API key usage. */
export const metricsActivity = defineActivity({
    id: metricsPluginId,
    label: 'Metrics',
    isEnabledByDefault: true,
    mobileMenuTitle: 'Metrics',
    sidebar: undefined,
    isKeptMounted: false,
    render({context}) {
        return html`
            <${VirMetricsView.assign({
                hourCycle: context.hourCycle,
            })}></${VirMetricsView}>
        `;
    },
});
