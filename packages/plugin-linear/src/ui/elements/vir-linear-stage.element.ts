import {type AppContext, defineAppElement} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {asyncProp, css, html, listen, nothing} from 'element-vir';
import {
    LucideArrowLeftIcon,
    LucideRefreshCwIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {linearClient} from '../../util/linear-client.js';
import {linearMemory} from '../../util/linear-memory.js';
import {isLinearConnected, type LinearState} from '../../util/linear-state.js';
import {VirLinearConnectPrompt} from './vir-linear-connect-prompt.element.js';
import {VirLinearIssueList} from './vir-linear-issue-list.element.js';
import {VirLinearIssue} from './vir-linear-issue.element.js';

/** The Linear tab's content: the selected view's issues, or one issue opened from them. */
export const VirLinearStage = defineAppElement<{
    context: AppContext;
    linearState: LinearState;
    /** Empty, a view id, or a view id and an issue identifier. */
    subPaths: ReadonlyArray<string>;
    navigate(subPaths: ReadonlyArray<string>): void;
}>()({
    tagName: 'vir-linear-stage',
    state() {
        return {
            issues: asyncProp({
                async updateCallback(viewId: string) {
                    return (
                        await linearClient.call('readViewIssues', {
                            viewId,
                        })
                    ).issues;
                },
            }),
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            height: 100%;
            min-width: 0;
            overflow-y: auto;
        }

        .header {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 8px;
            padding: 8px 12px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        .title {
            flex-grow: 1;
            font-weight: 600;
        }

        .empty,
        .error {
            padding: 32px 16px;
            text-align: center;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            white-space: pre-wrap;
        }
    `,
    render({inputs, state}) {
        const connection = inputs.linearState.connection.value;
        if (!connection) {
            return html`
                <span class="empty">Loading…</span>
            `;
        } else if (!isLinearConnected(connection)) {
            return html`
                <${VirLinearConnectPrompt.assign({
                    context: inputs.context,
                    errorMessage: connection.errorMessage,
                })}></${VirLinearConnectPrompt}>
            `;
        }
        const [
            viewId,
            identifier,
        ] = inputs.subPaths;
        if (!viewId) {
            return html`
                <span class="empty">Pick a view.</span>
            `;
        }

        if (!inputs.context.isInActivityTab && viewId !== linearMemory.selectedView.window.read()) {
            inputs.context.uiLayout.rememberSelection({
                memory: linearMemory.selectedView,
                value: viewId,
            });
        }
        state.issues.update(viewId);
        const viewName =
            inputs.linearState.views.value?.find((view) => view.id === viewId)?.name || 'View';

        if (identifier) {
            return html`
                <div class="header">
                    <${ViraButton.assign({
                        icon: LucideArrowLeftIcon,
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: ViraColorVariant.Neutral,
                    })}
                        ${tooltip(`Back to ${viewName}`)}
                        ${listen('click', () => {
                            inputs.navigate([
                                viewId,
                            ]);
                        })}
                    ></${ViraButton}>
                    <span class="title">${viewName}</span>
                </div>
                <${VirLinearIssue.assign({
                    context: inputs.context,
                    identifier,
                })}
                    ${listen(VirLinearIssue.events.issueSelected, (event) => {
                        inputs.navigate([
                            viewId,
                            event.detail,
                        ]);
                    })}
                ></${VirLinearIssue}>
            `;
        }

        return html`
            <div class="header">
                <span class="title">${viewName}</span>
                <${ViraButton.assign({
                    icon: LucideRefreshCwIcon,
                    buttonSize: ViraSize.Small,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    color: ViraColorVariant.Neutral,
                })}
                    ${tooltip('Reload')}
                    ${listen('click', () => {
                        state.issues.forceUpdate(viewId);
                    })}
                ></${ViraButton}>
            </div>
            ${state.issues.isError()
                ? html`
                      <span class="error">${extractErrorMessage(state.issues.value)}</span>
                  `
                : state.issues.isResolved()
                  ? state.issues.value.length
                      ? html`
                            <${VirLinearIssueList.assign({
                                issues: state.issues.value,
                            })}
                                ${listen(VirLinearIssueList.events.issueSelected, (event) => {
                                    inputs.navigate([
                                        viewId,
                                        event.detail,
                                    ]);
                                })}
                            ></${VirLinearIssueList}>
                        `
                      : html`
                            <span class="empty">No issues in this view.</span>
                        `
                  : nothing}
        `;
    },
});
