import {defineAppElement} from '@agent-storm/core/frontend';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {ViraButton, ViraColorVariant, ViraEmphasis, ViraInput, ViraModal} from 'vira';
import {type MetricsDashboard} from '../../metrics-api.js';

/** Names a new dashboard, or renames or deletes an existing one. */
export const VirMetricsDashboardModal = defineAppElement<{
    /** Undefined to name a new dashboard. */
    dashboard: Readonly<MetricsDashboard> | undefined;
}>()({
    tagName: 'vir-metrics-dashboard-modal',
    events: {
        close: defineElementEvent<void>(),
        /** The dashboard's trimmed name. */
        save: defineElementEvent<string>(),
        remove: defineElementEvent<void>(),
    },
    state() {
        return {
            name: '',
        };
    },
    init({inputs, updateState}) {
        updateState({
            name: inputs.dashboard?.name || '',
        });
    },
    styles: css`
        .body {
            display: flex;
            flex-direction: column;
            gap: 12px;
            width: min(420px, calc(100dvw - 48px));
            max-width: 100%;
            box-sizing: border-box;

            & ${ViraInput} {
                min-width: 0;
                width: 100%;
            }
        }

        .footer {
            display: flex;
            gap: 8px;

            & .spacer {
                flex-grow: 1;
            }
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        function close() {
            dispatch(
                new events.close({
                    detail: undefined,
                }),
            );
        }

        function save() {
            if (state.name.trim()) {
                dispatch(
                    new events.save({
                        detail: state.name.trim(),
                    }),
                );
            }
        }

        return html`
            <${ViraModal.assign({
                open: true,
                modalTitle: inputs.dashboard ? 'Edit dashboard' : 'New dashboard',
            })}
                ${listen(ViraModal.events.modalClose, close)}
            >
                <div class="body">
                    <${ViraInput.assign({
                        label: 'Name',
                        value: state.name,
                        placeholder: 'Production',
                        disableBrowserHelps: true,
                    })}
                        ${listen(ViraInput.events.valueChange, (event) => {
                            updateState({
                                name: event.detail,
                            });
                        })}
                        ${listen('keydown', (event) => {
                            if (event instanceof KeyboardEvent && event.key === 'Enter') {
                                save();
                            }
                        })}
                    ></${ViraInput}>
                    <div class="footer">
                        ${inputs.dashboard
                            ? html`
                                  <${ViraButton.assign({
                                      text: 'Delete',
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      color: ViraColorVariant.Danger,
                                  })}
                                      ${listen('click', () => {
                                          if (
                                              globalThis.confirm(
                                                  `Delete the dashboard "${inputs.dashboard?.name || ''}" and its panels?`,
                                              )
                                          ) {
                                              dispatch(
                                                  new events.remove({
                                                      detail: undefined,
                                                  }),
                                              );
                                          }
                                      })}
                                  ></${ViraButton}>
                              `
                            : nothing}
                        <span class="spacer"></span>
                        <${ViraButton.assign({
                            text: 'Cancel',
                            buttonEmphasis: ViraEmphasis.Subtle,
                            color: ViraColorVariant.Neutral,
                        })}
                            ${listen('click', close)}
                        ></${ViraButton}>
                        <${ViraButton.assign({
                            text: 'Save',
                            color: ViraColorVariant.Brand,
                            isDisabled: !state.name.trim(),
                        })}
                            ${listen('click', save)}
                        ></${ViraButton}>
                    </div>
                </div>
            </${ViraModal}>
        `;
    },
});
