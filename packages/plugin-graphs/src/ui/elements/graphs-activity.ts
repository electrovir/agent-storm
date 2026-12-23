import {defineActivity} from '@agent-storm/core/frontend';
import {html} from 'element-vir';
import {graphsPluginId} from '../../graphs-api.js';
import {VirGraphsStage} from './vir-graphs-stage.element.js';

/** Dashboards of CloudWatch metrics and API key usage. */
export const graphsActivity = defineActivity({
    id: graphsPluginId,
    label: 'Graphs',
    isEnabledByDefault: true,
    mobileMenuTitle: 'Graphs',
    sidebar: undefined,
    isKeptMounted: false,
    render({context}) {
        return html`
            <${VirGraphsStage.assign({
                context,
            })}></${VirGraphsStage}>
        `;
    },
});
