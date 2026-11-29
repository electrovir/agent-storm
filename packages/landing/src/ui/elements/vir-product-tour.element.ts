import {assertWrap} from '@augment-vir/assert';
import {getEnumValues} from '@augment-vir/common';
import {css, html, listen, onDomCreated} from 'element-vir';
import {getStaticFileUrl} from '../../util/site-urls.js';
import {defineLandingElement} from '../define-landing-element.js';
import {siteColors} from '../styles/site-theme.js';

enum TourView {
    Workspace = 'workspace',
    Changes = 'changes',
    Compose = 'compose',
}

const tourViews: Record<
    TourView,
    {
        fileName: string;
        title: string;
        summary: string;
        caption: string;
        alt: string;
    }
> = {
    [TourView.Workspace]: {
        fileName: 'screenshots/workspace.webp',
        title: 'Switch projects',
        summary:
            'Pick a named thread from the repo sidebar. Its conversation and worktree branch come back into view.',
        caption: 'Build / Project threads',
        alt: 'The Build sidebar groups four example threads across three repositories. The selected conversation shows its worktree branch.',
    },
    [TourView.Changes]: {
        fileName: 'screenshots/changes.png',
        title: 'Inspect a change',
        summary:
            'Expand a file edit in the conversation to see exactly which lines the agent added and removed.',
        caption: 'Build / Inline file changes',
        alt: 'An expanded change to forecast.ts shows removed lines in red and new wind thresholds in green.',
    },
    [TourView.Compose]: {
        fileName: 'screenshots/compose.png',
        title: 'Start a thread',
        summary:
            'Choose a repository, set the model and permissions, and give the agent its next task.',
        caption: 'Build / New thread',
        alt: 'The forecast-api new-thread composer contains an unsent example prompt, with model and permission controls below.',
    },
};

export const VirProductTour = defineLandingElement()({
    tagName: 'vir-product-tour',
    state() {
        return {
            selectedView: TourView.Workspace,
            viewerDialog: undefined as HTMLDialogElement | undefined,
        };
    },
    styles: css`
        :host {
            display: grid;
            grid-template-columns: minmax(210px, 0.58fr) minmax(0, 1.42fr);
            gap: clamp(25px, 5vw, 80px);
            align-items: start;
        }

        button {
            font: inherit;
            color: inherit;
            cursor: pointer;

            &:focus-visible {
                outline: 3px solid ${siteColors.focus};
                outline-offset: 4px;
            }
        }

        a {
            color: inherit;
            text-underline-offset: 0.23em;

            &:focus-visible {
                outline: 3px solid ${siteColors.focus};
                outline-offset: 4px;
            }
        }

        .steps {
            display: grid;
        }

        .step {
            appearance: none;
            position: relative;
            display: grid;
            gap: 6px;
            border: 0;
            border-top: 1px solid ${siteColors.line};
            padding: 19px 10px 19px 24px;
            background: none;
            text-align: left;

            &:last-child {
                border-bottom: 1px solid ${siteColors.line};
            }

            &:hover {
                background: #edf2f2;
            }

            &[aria-pressed='true'] {
                background: #e5eff0;

                &::before {
                    content: '';
                    position: absolute;
                    top: 0;
                    bottom: 0;
                    left: 0;
                    width: 4px;
                    background: ${siteColors.teal};
                }
            }

            & b {
                font-size: 1.24rem;
                letter-spacing: -0.025em;
            }

            & span {
                color: #48616a;
            }
        }

        figure {
            margin: 0;
            min-width: 0;
        }

        .zoom {
            display: block;
            border: 0;
            padding: 0;
            background: none;
            width: 100%;
            cursor: zoom-in;
        }

        figure img {
            display: block;
            width: 100%;
            height: auto;
            box-sizing: border-box;
            border: 1px solid #273e4a;
            border-radius: 5px;
        }

        figcaption {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            margin-top: 10px;
            color: ${siteColors.mutedText};
            font-size: 0.875rem;
        }

        dialog {
            width: min(1720px, 96vw);
            max-width: 96vw;
            max-height: 96dvh;
            box-sizing: border-box;
            border: 0;
            border-radius: 6px;
            padding: 12px;
            overflow: auto;
            background: ${siteColors.terminal};
            color: white;

            &::backdrop {
                background: #071521e6;
            }

            & form {
                display: flex;
                justify-content: flex-end;
                margin: 0 0 8px;
            }

            & button {
                border: 1px solid #98adb8;
                border-radius: 4px;
                padding: 4px 12px;
                background: transparent;
                color: white;
            }

            & img {
                display: block;
                width: 100%;
                height: auto;
            }
        }

        @media (max-width: 850px) {
            :host {
                grid-template-columns: 0.68fr 1.32fr;
                gap: 25px;
            }
        }

        @media (max-width: 650px) {
            :host {
                grid-template-columns: 1fr;
                gap: 16px;
            }

            .steps {
                grid-template-columns: repeat(3, 1fr);
            }

            .step {
                display: block;
                border: 0;
                border-bottom: 1px solid ${siteColors.line};
                padding: 10px 5px;
                text-align: center;

                &:last-child {
                    border-bottom: 1px solid ${siteColors.line};
                }

                &[aria-pressed='true']::before {
                    top: auto;
                    right: 0;
                    width: auto;
                    height: 3px;
                }

                & b {
                    font-size: 0.9rem;
                }

                & span {
                    display: none;
                }
            }
        }
    `,
    render({state, updateState}) {
        const selectedView = tourViews[state.selectedView];
        const selectedImageUrl = getStaticFileUrl(selectedView.fileName);

        return html`
            <div class="steps" role="group" aria-label="Choose a screenshot">
                ${getEnumValues(TourView).map((tourView) => {
                    return html`
                        <button
                            class="step"
                            type="button"
                            aria-controls="screen"
                            aria-pressed=${tourView === state.selectedView}
                            ${listen('click', () => {
                                updateState({
                                    selectedView: tourView,
                                });
                            })}
                        >
                            <b>${tourViews[tourView].title}</b>
                            <span>${tourViews[tourView].summary}</span>
                        </button>
                    `;
                })}
            </div>
            <figure id="screen">
                <button
                    class="zoom"
                    type="button"
                    aria-label=${`Enlarge screenshot: ${selectedView.title}`}
                    ${listen('click', () => {
                        state.viewerDialog?.showModal();
                    })}
                >
                    <img
                        width="1695"
                        height="975"
                        src=${selectedImageUrl}
                        alt=${selectedView.alt}
                    />
                </button>
                <figcaption>
                    <span aria-live="polite">${selectedView.caption}</span>
                    <a href=${selectedImageUrl}>Full size</a>
                </figcaption>
            </figure>
            <dialog
                aria-label="Full-size product screenshot"
                ${onDomCreated((element) => {
                    updateState({
                        viewerDialog: assertWrap.instanceOf(element, HTMLDialogElement),
                    });
                })}
                ${listen('click', (event) => {
                    /**
                     * A click on the dialog element itself, rather than its contents, landed on the
                     * backdrop.
                     */
                    if (event.target === event.currentTarget) {
                        state.viewerDialog?.close();
                    }
                })}
            >
                <form method="dialog">
                    <button autofocus>Close</button>
                </form>
                <img src=${selectedImageUrl} alt=${selectedView.alt} />
            </dialog>
        `;
    },
});
