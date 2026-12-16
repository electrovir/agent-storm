import {defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {ViraForm, ViraFormFieldType, viraThemeByKeys} from 'vira';
import {type CloudWatchPanel, type MetricsSource} from '../../metrics-api.js';
import {parseCloudWatchGraph} from '../../util/cloudwatch-dashboard.js';

/** The metrics of a CloudWatch chart being edited, taken from a CloudWatch graph's pasted source. */
export const VirMetricsCloudWatchFields = defineAppElement<{
    draft: Readonly<CloudWatchPanel>;
    sources: ReadonlyArray<Readonly<MetricsSource>>;
}>()({
    tagName: 'vir-metrics-cloudwatch-fields',
    events: {
        draftChange: defineElementEvent<CloudWatchPanel>(),
    },
    state() {
        return {
            graphSource: '',
            /** Why the pasted source was rejected, or what was left out of it. */
            message: undefined as string | undefined,
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }

        .muted {
            margin: 0;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        function changeGraphSource(graphSource: string) {
            if (!graphSource.trim()) {
                updateState({
                    graphSource,
                    message: undefined,
                });
                return;
            }
            try {
                const graph = parseCloudWatchGraph({
                    json: graphSource,
                    layout: inputs.draft.layout,
                    sourceId: inputs.draft.sourceId,
                    sourceRegion:
                        inputs.sources.find((source) => source.id === inputs.draft.sourceId)
                            ?.region || '',
                });
                updateState({
                    graphSource,
                    message: graph.skippedMetricCount
                        ? `${graph.skippedMetricCount} of the graph's metrics come from another region or account, so they were left out.`
                        : undefined,
                });
                dispatch(
                    new events.draftChange({
                        detail: {
                            ...graph.panel,
                            id: inputs.draft.id,
                        },
                    }),
                );
            } catch (error) {
                updateState({
                    graphSource,
                    message: extractErrorMessage(error),
                });
            }
        }

        return html`
            <p class="muted">
                In CloudWatch, open a graph's editor (Edit in its menu on a dashboard) and copy
                everything on its Source tab.
            </p>
            <${ViraForm.assign({
                fields: {
                    graphSource: {
                        type: ViraFormFieldType.TextArea,
                        label: 'Graph source',
                        value: state.graphSource,
                        placeholder: inputs.draft.queries.length
                            ? 'Paste to replace this chart’s metrics'
                            : '{"metrics": [...]}',
                        rows: 10,
                        isRequired: !inputs.draft.queries.length,
                    },
                },
            })}
                ${listen(ViraForm.events.valueChange, (event) => {
                    if (check.isString(event.detail.value)) {
                        changeGraphSource(event.detail.value);
                    }
                })}
            ></${ViraForm}>
            ${state.message
                ? html`
                      <p class="muted">${state.message}</p>
                  `
                : nothing}
        `;
    },
});
