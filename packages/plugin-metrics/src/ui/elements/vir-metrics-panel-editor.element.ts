import {defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {createCuid2, getEnumValues} from '@augment-vir/common';
import {css, defineElementEvent, html, type HtmlInterpolation, listen} from 'element-vir';
import {
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraForm,
    type ViraFormField,
    ViraFormFieldType,
    ViraModal,
    viraThemeByKeys,
} from 'vira';
import {
    type ApiKey,
    type DataPanel,
    KeyUsageMeasure,
    LegendPosition,
    MetricsPanelKind,
    type MetricsSource,
    metricsSourceKinds,
    type PanelLayout,
    PanelView,
    SeriesSummary,
} from '../../metrics-api.js';
import {VirMetricsKeyUsageFields} from './vir-metrics-key-usage-fields.element.js';

enum PanelField {
    Title = 'title',
}

type PanelKindEditor<Panel extends DataPanel> = Readonly<{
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

const panelKindEditors = {
    [MetricsPanelKind.KeyUsage]: {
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
        isReady() {
            return true;
        },
        render() {
            return html`
                <p class="muted">
                    Its metrics come from the CloudWatch dashboard it was imported from.
                </p>
            `;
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

function createKeyUsageDraft(layout: Readonly<PanelLayout>): DataPanel {
    return {
        kind: MetricsPanelKind.KeyUsage,
        id: '',
        title: '',
        layout,
        display: {
            view: PanelView.TimeSeries,
            isStacked: false,
            legendPosition: LegendPosition.Bottom,
            leftAxis: {},
            rightAxis: {},
            thresholds: [],
            timeMarkers: [],
            summaries: getEnumValues(SeriesSummary),
        },
        keys: [],
        measure: KeyUsageMeasure.Tokens,
    };
}

/** Adds a key-usage panel to a dashboard, or edits a panel. */
export const VirMetricsPanelEditor = defineAppElement<{
    /** Undefined to add a key-usage panel. */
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
            draft: inputs.panel || createKeyUsageDraft(inputs.newPanelLayout),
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

        .muted {
            margin: 0;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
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
        };

        return html`
            <${ViraModal.assign({
                open: true,
                modalTitle: inputs.panel ? 'Edit panel' : 'Add panel',
            })}
                ${listen(ViraModal.events.modalClose, close)}
            >
                <div class="body">
                    <${ViraForm.assign({
                        fields,
                    })}
                        ${listen(ViraForm.events.valueChange, (event) => {
                            if (check.isString(event.detail.value)) {
                                updateState({
                                    panelTitle: event.detail.value,
                                });
                            }
                        })}
                    ></${ViraForm}>
                    ${editor.render({
                        draft: state.draft,
                        sources: inputs.sources.filter((source) => {
                            return metricsSourceKinds[source.kind].panelKind === state.draft.kind;
                        }),
                        apiKeys: inputs.apiKeys,
                        onChange(draft) {
                            updateState({
                                draft,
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
