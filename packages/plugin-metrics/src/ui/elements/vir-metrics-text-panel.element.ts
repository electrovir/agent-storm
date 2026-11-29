import {defineAppElement} from '@agent-storm/core/frontend';
import {css, defineElementEvent, html, listen, unsafeHTML} from 'element-vir';
import {
    LucideTrashIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {type TextPanel} from '../../metrics-api.js';
import {toMarkdownHtml} from '../../util/markdown-html.js';

/** A dashboard's Markdown text, such as headings and runbook links between its charts. */
export const VirMetricsTextPanel = defineAppElement<{
    panel: Readonly<TextPanel>;
}>()({
    tagName: 'vir-metrics-text-panel',
    events: {
        removeClick: defineElementEvent<void>(),
    },
    styles: css`
        :host {
            display: block;
            position: relative;
            min-width: 0;
            min-height: 0;
        }

        .body {
            box-sizing: border-box;
            height: 100%;
            overflow: auto;
            padding: 12px 16px;
            border-radius: 8px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            font-size: 14px;

            &.transparent {
                border-color: transparent;
            }

            & > :first-child {
                margin-top: 0;
            }

            & > :last-child {
                margin-bottom: 0;
            }

            & h1 {
                font-size: 20px;
            }

            & h2 {
                font-size: 17px;
            }

            & h3,
            & h4,
            & h5,
            & h6 {
                font-size: 15px;
            }

            & a {
                color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
            }

            & table {
                border-collapse: collapse;
            }

            & th,
            & td {
                padding: 4px 8px;
                border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            }

            & pre {
                overflow-x: auto;
            }

            & code {
                font-size: 0.9em;
            }
        }

        ${ViraButton} {
            position: absolute;
            top: 4px;
            right: 4px;
        }

        @media (hover: hover) {
            ${ViraButton} {
                opacity: 0;
            }

            :host(:hover) ${ViraButton}, ${ViraButton}:focus-within {
                opacity: 1;
            }
        }
    `,
    render({inputs, dispatch, events}) {
        return html`
            <div class=${inputs.panel.isTransparent ? 'body transparent' : 'body'}>
                ${unsafeHTML(toMarkdownHtml(inputs.panel.markdown))}
            </div>
            <${ViraButton.assign({
                icon: LucideTrashIcon,
                buttonSize: ViraSize.Small,
                buttonEmphasis: ViraEmphasis.Subtle,
                color: ViraColorVariant.Neutral,
            })}
                ${tooltip('Remove panel')}
                ${listen('click', () => {
                    dispatch(
                        new events.removeClick({
                            detail: undefined,
                        }),
                    );
                })}
            ></${ViraButton}>
        `;
    },
});
