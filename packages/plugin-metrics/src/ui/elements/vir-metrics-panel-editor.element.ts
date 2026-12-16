import {defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {createCuid2, getEnumValues} from '@augment-vir/common';
import {css, defineElementEvent, html, type HtmlInterpolation, listen, repeat} from 'element-vir';
import {
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraForm,
    type ViraFormField,
    ViraFormFieldType,
    ViraModal,
} from 'vira';
import {
    type ApiKey,
    type DataPanel,
    KeyUsageMeasure,
    LegendPosition,
    MetricsPanelKind,
    type MetricsSource,
    metricsSourceKinds,
    type PanelDisplay,
    type PanelLayout,
    PanelView,
    SeriesSummary,
} from '../../metrics-api.js';
import {VirMetricsCloudWatchFields} from './vir-metrics-cloudwatch-fields.element.js';
import {VirMetricsKeyUsageFields} from './vir-metrics-key-usage-fields.element.js';

enum PanelField {
    Title = 'title',
    Source = 'source',
}

type PanelKindEditor<Panel extends DataPanel> = Readonly<{
    createDraft: (
        params: Readonly<{
            layout: Readonly<PanelLayout>;
            sourceId: string;
        }>,
    ) => Panel;
    isReady: (draft: Readonly<Panel>) => boolean;
    render: (
        params: Readonly<{
            draft: Readonly<Panel>;
            /** The sources this kind of panel charts. */
            sources: ReadonlyArray<Readonly<MetricsSource>>;
            apiKeys: ReadonlyArray<Readonly<ApiKey>>;
            onChange: (draft: Panel) => void;
        }>,
    ) => HtmlInterpolation;
}>;

const defaultDisplay: PanelDisplay = {
    view: PanelView.TimeSeries,
    isStacked: false,
    legendPosition: LegendPosition.Bottom,
    leftAxis: {},
    rightAxis: {},
    thresholds: [],
    timeMarkers: [],
    summaries: getEnumValues(SeriesSummary),
};

const panelKindEditors = {
    [MetricsPanelKind.KeyUsage]: {
        createDraft({layout}) {
            return {
                kind: MetricsPanelKind.KeyUsage,
                id: '',
                title: '',
                layout,
                display: defaultDisplay,
                keys: [],
                measure: KeyUsageMeasure.Tokens,
            };
        },
        isReady(draft) {
            return draft.keys.length > 0;
        },
        render({draft, sources, apiKeys, onChange}) {
            return html`
                <${VirMetricsKeyUsageFields.assign({
                    draft,
                    sources,
                    apiKeys,
                })}
                    ${listen(VirMetricsKeyUsageFields.events.draftChange, (event) => {
                        onChange(event.detail);
                    })}
                ></${VirMetricsKeyUsageFields}>
            `;
        },
    },
    [MetricsPanelKind.CloudWatch]: {
        createDraft({layout, sourceId}) {
            return {
                kind: MetricsPanelKind.CloudWatch,
                id: '',
                title: '',
                layout,
                display: defaultDisplay,
                sourceId,
                region: undefined,
                isPeriodWholeRange: false,
                queries: [],
            };
        },
        isReady(draft) {
            return draft.queries.length > 0;
        },
        render({draft, sources, onChange}) {
            /**
             * Keyed by source so a source change remounts the element, dropping its pasted graph
             * text.
             */
            return repeat(
                [
                    draft.sourceId,
                ],
                (sourceId) => sourceId,
                () => {
                    return html`
                        <${VirMetricsCloudWatchFields.assign({
                            draft,
                            sources,
                        })}
                            ${listen(VirMetricsCloudWatchFields.events.draftChange, (event) => {
                                onChange(event.detail);
                            })}
                        ></${VirMetricsCloudWatchFields}>
                    `;
                },
            );
        },
    },
} satisfies {
    [Kind in DataPanel['kind']]: PanelKindEditor<
        Extract<
            DataPanel,
            {
                kind: Kind;
            }
        >
    >;
};

function getPanelKindEditor(kind: DataPanel['kind']) {
    /** Each kind's editor is only ever handed a draft of that kind. */
    return panelKindEditors[kind] satisfies PanelKindEditor<any> as PanelKindEditor<DataPanel>;
}

function createDraft({
    source,
    layout,
}: Readonly<{
    /** Undefined while there are no sources. */
    source: Readonly<MetricsSource> | undefined;
    layout: Readonly<PanelLayout>;
}>) {
    return getPanelKindEditor(
        source ? metricsSourceKinds[source.kind].panelKind : MetricsPanelKind.KeyUsage,
    ).createDraft({
        layout,
        sourceId: source?.id || '',
    });
}

/** Adds a chart of one source to a dashboard, or edits a chart. */
export const VirMetricsPanelEditor = defineAppElement<{
    /** Undefined to add a chart. */
    panel: Readonly<DataPanel> | undefined;
    /** Where an added panel goes. */
    newPanelLayout: Readonly<PanelLayout>;
    sources: ReadonlyArray<Readonly<MetricsSource>>;
    apiKeys: ReadonlyArray<Readonly<ApiKey>>;
}>()({
    tagName: 'vir-metrics-panel-editor',
    events: {
        close: defineElementEvent<void>(),
        save: defineElementEvent<DataPanel>(),
    },
    state({inputs}) {
        return {
            panelTitle: inputs.panel?.title || '',
            /** The source a chart being added charts. Empty while editing. */
            sourceId: inputs.panel ? '' : inputs.sources[0]?.id || '',
            draft:
                inputs.panel ||
                createDraft({
                    source: inputs.sources[0],
                    layout: inputs.newPanelLayout,
                }),
        };
    },
    styles: css`
        .body {
            display: flex;
            flex-direction: column;
            gap: 16px;
            width: min(560px, calc(100dvw - 48px));
            max-width: 100%;
            box-sizing: border-box;
        }

        .footer {
            display: flex;
            justify-content: flex-end;
            gap: 8px;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const editor = getPanelKindEditor(state.draft.kind);
        const isReady = state.panelTitle.trim() !== '' && editor.isReady(state.draft);

        function close() {
            dispatch(
                new events.close({
                    detail: undefined,
                }),
            );
        }

        function save() {
            if (isReady) {
                dispatch(
                    new events.save({
                        detail: {
                            ...state.draft,
                            id: inputs.panel?.id || createCuid2(),
                            title: state.panelTitle.trim(),
                        },
                    }),
                );
            }
        }

        const fields: Readonly<Record<PanelField, ViraFormField>> = {
            [PanelField.Title]: {
                type: ViraFormFieldType.Text,
                label: 'Title',
                value: state.panelTitle,
                isRequired: true,
            },
            [PanelField.Source]: {
                type: ViraFormFieldType.Select,
                label: 'Source',
                value: state.sourceId,
                options: inputs.sources.map((source) => {
                    return {
                        value: source.id,
                        label: source.label,
                    };
                }),
                placeholder: 'Add a source under Sources first',
                isRequired: true,
                isHidden: !!inputs.panel,
            },
        };
        const fieldHandlers: Readonly<Record<PanelField, (value: string) => void>> = {
            [PanelField.Title](value) {
                updateState({
                    panelTitle: value,
                });
            },
            [PanelField.Source](value) {
                updateState({
                    sourceId: value,
                    draft: createDraft({
                        source: inputs.sources.find((source) => source.id === value),
                        layout: inputs.newPanelLayout,
                    }),
                });
            },
        };

        return html`
            <${ViraModal.assign({
                open: true,
                modalTitle: inputs.panel ? 'Edit chart' : 'Add chart',
            })}
                ${listen(ViraModal.events.modalClose, close)}
            >
                <div class="body">
                    <${ViraForm.assign({
                        fields,
                    })}
                        ${listen(ViraForm.events.valueChange, (event) => {
                            if (
                                check.isEnumValue(event.detail.key, PanelField) &&
                                check.isString(event.detail.value)
                            ) {
                                fieldHandlers[event.detail.key](event.detail.value);
                            }
                        })}
                    ></${ViraForm}>
                    ${editor.render({
                        draft: state.draft,
                        sources: inputs.sources.filter((source) => {
                            return metricsSourceKinds[source.kind].panelKind === state.draft.kind;
                        }),
                        apiKeys: inputs.apiKeys.filter((apiKey) => {
                            return !state.sourceId || apiKey.sourceId === state.sourceId;
                        }),
                        onChange(draft) {
                            updateState({
                                draft,
                                /** A pasted CloudWatch graph brings its own title. */
                                panelTitle: state.panelTitle || draft.title,
                            });
                        },
                    })}
                    <div class="footer">
                        <${ViraButton.assign({
                            text: 'Cancel',
                            buttonEmphasis: ViraEmphasis.Subtle,
                            color: ViraColorVariant.Neutral,
                        })}
                            ${listen('click', close)}
                        ></${ViraButton}>
                        <${ViraButton.assign({
                            text: inputs.panel ? 'Save' : 'Add',
                            color: ViraColorVariant.Brand,
                            isDisabled: !isReady,
                        })}
                            ${listen('click', save)}
                        ></${ViraButton}>
                    </div>
                </div>
            </${ViraModal}>
        `;
    },
});
