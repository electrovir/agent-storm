// cspell:words unstaging

import {GitDiffSide} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {getOrSetFromMap} from '@augment-vir/common';
import {colorCss} from '@electrovir/color';
import {
    css,
    defineElementEvent,
    guard,
    html,
    listen,
    nothing,
    type HtmlInterpolation,
} from 'element-vir';
import {
    LucideChevronRightIcon,
    LucideMinusIcon,
    LucidePlusIcon,
    LucideUndo2Icon,
    ViraCollapsibleWrapper,
    ViraIcon,
    createSizedIcon,
    tooltip,
    viraThemeByKeys,
} from 'vira';
import {type GitDiffFile, type GitDiffStatus} from '../../diff-api.js';
import {
    canDiscardSide,
    findFileIndexBySelectValue,
    findSelectedFiles,
    statusFilesKeys,
    toSelectValue,
    type SelectedFile,
} from '../../util/diff-status.js';
import {
    fileRowBadges,
    fileRowContents,
    fileRowStyles,
    reviewButtonTitle,
    reviewIcon,
    sideLabels,
} from './diff-file-row.js';
import {stageActionLabels} from './vir-diff-file-header.element.js';

const revertIconBinding = ViraIcon.assign({
    icon: createSizedIcon(LucideUndo2Icon, 14),
});
const caretIconBinding = ViraIcon.assign({
    icon: createSizedIcon(LucideChevronRightIcon, 14),
});
const reviewIconBinding = ViraIcon.assign({
    icon: reviewIcon,
});
const markedValueSets = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();
/**
 * Rows a section renders before asking to show more. A working tree with thousands of untracked
 * files (a freshly generated asset folder) otherwise puts around twenty elements per file into the
 * page, which stalls every render of the page around it, not just this list.
 */
const rowPageSize = 200;

/** Direction the row's stage button moves the file, matching {@link stageActionLabels}. */
const stageActionIconBindings = {
    [GitDiffSide.Staged]: ViraIcon.assign({
        icon: createSizedIcon(LucideMinusIcon, 14),
    }),
    [GitDiffSide.Unstaged]: ViraIcon.assign({
        icon: createSizedIcon(LucidePlusIcon, 14),
    }),
    [GitDiffSide.PullRequest]: undefined,
} satisfies Readonly<Record<GitDiffSide, ReturnType<typeof ViraIcon.assign> | undefined>>;

/**
 * One side's collapsible group in the diff pane's file list: the side's bulk buttons in its header,
 * then a row per file with its own discard and stage buttons. It only reports clicks; the pane does
 * the git writes.
 */
export const VirDiffFileSection = defineAppElement<{
    side: GitDiffSide;
    status: Readonly<GitDiffStatus> | undefined;
    selectedValue: string | undefined;
    markedValues: ReadonlyArray<string>;
    reviewSide: GitDiffSide | undefined;
    isBusy: boolean;
    /** The file list is filtered, so the side-wide header buttons would act on unlisted files. */
    isFileSearchActive: boolean;
    isCollapsed: boolean;
}>()({
    tagName: 'vir-diff-file-section',
    events: {
        /** A file name was clicked: `isRange` for a shift click, `isToggle` for cmd or ctrl. */
        rowClick: defineElementEvent<
            Readonly<{
                value: string;
                isRange: boolean;
                isToggle: boolean;
            }>
        >(),
        filesStage: defineElementEvent<ReadonlyArray<SelectedFile>>(),
        filesDiscard: defineElementEvent<ReadonlyArray<SelectedFile>>(),
        sideStage: defineElementEvent<GitDiffSide>(),
        unstagedDiscard: defineElementEvent<undefined>(),
        reviewToggle: defineElementEvent<GitDiffSide>(),
        collapseChange: defineElementEvent<
            Readonly<{
                side: GitDiffSide;
                isCollapsed: boolean;
            }>
        >(),
    },
    state() {
        return {
            shownRowCount: rowPageSize,
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            flex-grow: 0;
            flex-shrink: 0;
        }

        ${ViraCollapsibleWrapper} {
            flex-grow: 0;
            flex-shrink: 0;
        }

        .sidebar-header {
            display: flex;
            align-items: center;
            gap: 4px;
            flex-grow: 1;
            padding: 6px 8px 2px;
            /* The collapsible's header is a native button, which centers its text. */
            text-align: left;
        }

        .sidebar-header-label {
            flex-grow: 1;
            min-width: 0;
        }

        /*
         * Always visible, unlike the per-row actions: a section header has no row to hover, and
         * these are the buttons most worth reaching for without hunting.
         */
        .header-actions {
            display: flex;
            align-items: center;
            flex-grow: 0;
            flex-shrink: 0;
            gap: 2px;
        }

        .caret {
            display: flex;
            flex-shrink: 0;
            transition: transform 200ms;

            &.expanded {
                transform: rotate(90deg);
            }
        }

        .sidebar-row {
            display: flex;
            align-items: center;
            width: 100%;
            box-sizing: border-box;
            gap: 4px;
            padding-right: 8px;
        }

        .sidebar-row:hover {
            background-color: ${viraThemeByKeys.grey['behind-bg'].invisible.background.value};
        }

        /*
         * Marked rows read as a group without competing with the open file, which keeps its
         * stronger blue. Declared first so the open file wins when it is also marked.
         */
        .sidebar-row[data-marked] {
            background-color: ${viraThemeByKeys.blue['behind-bg'].invisible.background.value};
        }

        .sidebar-row[data-selected] {
            background-color: ${viraThemeByKeys.blue['behind-bg'].decoration.background.value};
        }

        /* Marking files is pointless if the buttons that act on them need a hover to appear. */
        .sidebar-row[data-marked] .row-actions {
            display: flex;
        }

        .sidebar-row-open {
            display: flex;
            align-items: center;
            gap: 8px;
            flex-grow: 1;
            min-width: 0;
            padding: 3px 0 3px 8px;
            appearance: none;
            border: none;
            background: none;
            cursor: pointer;
            font: inherit;
            text-align: left;
            color: inherit;
        }

        .row-actions {
            display: none;
            align-items: center;
            flex-grow: 0;
            flex-shrink: 0;
            gap: 2px;
        }

        .sidebar-row:hover .row-actions,
        .row-actions:focus-within {
            display: flex;
        }

        /*
         * A touch screen has no hover to reveal them with, so hiding them would put staging and
         * discarding out of reach entirely. Keyed on the pointer rather than on viewport width: a
         * narrow desktop window still has a mouse, and a tablet at desktop width still does not.
         */
        @media (hover: none) {
            .row-actions {
                display: flex;
            }
        }

        .row-action {
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 2px;
            appearance: none;
            border: none;
            border-radius: 3px;
            background: none;
            cursor: pointer;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .row-action:hover:not(:disabled) {
            ${colorCss(viraThemeByKeys.grey.foreground.body)};
        }

        .row-action:disabled {
            cursor: default;
            opacity: 0.4;
        }

        /* Lit up while its side's review is the thing on screen. */
        .row-action[data-active] {
            color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
        }

        /* Staged files have nothing to discard: unstaging is the only move. */
        .row-action[data-hidden] {
            display: none;
        }

        ${fileRowStyles}

        .show-more {
            padding: 3px 8px;
            appearance: none;
            border: none;
            background: none;
            cursor: pointer;
            font: inherit;
            text-align: left;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};

            &:hover {
                ${colorCss(viraThemeByKeys.grey.foreground.body)};
            }
        }

        .badge-slot {
            display: flex;
            flex-grow: 0;
            flex-shrink: 0;
            cursor: pointer;
        }
    `,
    render({inputs, state, updateState, dispatch, events, host}) {
        const files = inputs.status?.[statusFilesKeys[inputs.side]] || [];

        /**
         * Bulk buttons in the header. `stopPropagation` keeps the click from reaching the
         * collapsible's header, which would otherwise fold the section the button just emptied. The
         * staged side gets no discard-all: unstaging is the way back out of the index, and it loses
         * nothing, so the only bulk discard is the unstaged side's.
         */
        const sideHeaderActions: Readonly<Record<GitDiffSide, () => HtmlInterpolation>> = {
            [GitDiffSide.Unstaged]() {
                return html`
                    <button
                        type="button"
                        class="row-action"
                        ${tooltip('Discard all unstaged changes')}
                        ?disabled=${inputs.isBusy || inputs.isFileSearchActive}
                        ${listen('click', (event) => {
                            event.stopPropagation();
                            dispatch(
                                new events.unstagedDiscard({
                                    detail: undefined,
                                }),
                            );
                        })}
                    >
                        <${revertIconBinding}></${ViraIcon}>
                    </button>
                    <button
                        type="button"
                        class="row-action"
                        ${tooltip('Stage all changes')}
                        ?disabled=${inputs.isBusy || inputs.isFileSearchActive}
                        ${listen('click', (event) => {
                            event.stopPropagation();
                            dispatch(
                                new events.sideStage({
                                    detail: GitDiffSide.Unstaged,
                                }),
                            );
                        })}
                    >
                        <${stageActionIconBindings[GitDiffSide.Unstaged]}></${ViraIcon}>
                    </button>
                `;
            },
            [GitDiffSide.Staged]() {
                return html`
                    <button
                        type="button"
                        class="row-action"
                        ${tooltip('Unstage all changes')}
                        ?disabled=${inputs.isBusy || inputs.isFileSearchActive}
                        ${listen('click', (event) => {
                            event.stopPropagation();
                            dispatch(
                                new events.sideStage({
                                    detail: GitDiffSide.Staged,
                                }),
                            );
                        })}
                    >
                        <${stageActionIconBindings[GitDiffSide.Staged]}></${ViraIcon}>
                    </button>
                `;
            },
            [GitDiffSide.PullRequest]() {
                return nothing;
            },
        };

        const isDiscardDisabled = inputs.isBusy || !canDiscardSide[inputs.side];
        const rowsTemplate = guard(
            [
                inputs.status,
                inputs.side,
                inputs.selectedValue,
                inputs.markedValues,
                isDiscardDisabled,
                state.shownRowCount,
            ],
            () => {
                const side = inputs.side;
                const selectedIndex = findFileIndexBySelectValue({
                    files,
                    side,
                    value: inputs.selectedValue,
                });
                /** A file opened from elsewhere, such as a review comment, stays in view. */
                const shownRowCount = Math.min(
                    files.length,
                    Math.max(state.shownRowCount, (selectedIndex ?? -1) + 1),
                );
                const hiddenRowCount = files.length - shownRowCount;
                const stageIconBinding = stageActionIconBindings[side];
                const markedValues = inputs.markedValues.length
                    ? getOrSetFromMap(markedValueSets, inputs.markedValues, () => {
                          return new Set(inputs.markedValues);
                      })
                    : undefined;
                const markedTargets =
                    markedValues && stageIconBinding
                        ? findSelectedFiles(inputs.status, inputs.markedValues)
                        : undefined;
                function renderRowBinding(file: Readonly<GitDiffFile>, index: number) {
                    const value = toSelectValue(side, file.path);
                    const isMarked = markedValues?.has(value) ?? false;
                    const isSelected = value === inputs.selectedValue;
                    const markedRowTargets = isMarked ? markedTargets : undefined;

                    function renderRow() {
                        const markedTargetCount = markedRowTargets?.length ?? 0;
                        /**
                         * Files a row's action button applies to: the whole marked set when that row is
                         * part of it, and otherwise just that row. Clicking a button on an unmarked row
                         * is how the user acts on one file without having to clear the marks first.
                         */
                        function readRowTargets() {
                            if (markedRowTargets) {
                                return markedRowTargets;
                            }
                            /**
                             * The guard below keeps this row's first render while its path and change
                             * stay the same, so `file` can hold stale line counts. If the rows shifted,
                             * `index` points at another file, so `file` is kept.
                             */
                            const currentFile =
                                host.instanceInputs.status?.[statusFilesKeys[side]][index];
                            return [
                                {
                                    side,
                                    file: currentFile?.path === file.path ? currentFile : file,
                                },
                            ];
                        }
                        /**
                         * The badge sits after the row actions, outside the open button, so it opens
                         * too.
                         */
                        function onOpenClick(event: MouseEvent) {
                            dispatch(
                                new events.rowClick({
                                    detail: {
                                        value,
                                        isRange: event.shiftKey,
                                        isToggle: event.metaKey || event.ctrlKey,
                                    },
                                }),
                            );
                        }
                        return html`
                            <div
                                class="sidebar-row"
                                ?data-selected=${isSelected}
                                ?data-marked=${isMarked}
                            >
                                <button
                                    type="button"
                                    class="sidebar-row-open"
                                    ${tooltip(file.path)}
                                    ${listen('click', onOpenClick)}
                                >
                                    ${fileRowContents(file)}
                                </button>
                                ${stageIconBinding
                                    ? html`
                                          <div class="row-actions">
                                              <button
                                                  type="button"
                                                  class="row-action"
                                                  ${tooltip(
                                                      markedTargetCount > 1
                                                          ? `Discard all changes to the ${markedTargetCount} selected files`
                                                          : 'Discard all changes to this file',
                                                  )}
                                                  ?data-hidden=${!canDiscardSide[side]}
                                                  ?disabled=${isDiscardDisabled}
                                                  ${listen('click', () => {
                                                      dispatch(
                                                          new events.filesDiscard({
                                                              detail: readRowTargets(),
                                                          }),
                                                      );
                                                  })}
                                              >
                                                  <${revertIconBinding}></${ViraIcon}>
                                              </button>
                                              <button
                                                  type="button"
                                                  class="row-action"
                                                  ${tooltip(
                                                      markedTargetCount > 1
                                                          ? `${stageActionLabels[side]} the ${markedTargetCount} selected files`
                                                          : stageActionLabels[side],
                                                  )}
                                                  ${listen('click', () => {
                                                      dispatch(
                                                          new events.filesStage({
                                                              detail: readRowTargets(),
                                                          }),
                                                      );
                                                  })}
                                              >
                                                  <${stageIconBinding}></${ViraIcon}>
                                              </button>
                                          </div>
                                      `
                                    : nothing}
                                <span class="badge-slot" ${listen('click', onOpenClick)}>
                                    ${fileRowBadges[file.change]}
                                </span>
                            </div>
                        `;
                    }

                    return guard(
                        [
                            file.path,
                            file.change,
                            side,
                            isSelected,
                            isMarked,
                            markedRowTargets,
                            isDiscardDisabled,
                        ],
                        renderRow,
                    );
                }
                const rows: HtmlInterpolation[] = [];
                for (let index = 0; index < shownRowCount; index++) {
                    const file = files[index];
                    rows.push(file ? renderRowBinding(file, index) : nothing);
                }
                return html`
                    ${rows}
                    ${hiddenRowCount > 0
                        ? html`
                              <button
                                  type="button"
                                  class="show-more"
                                  ${listen('click', () => {
                                      updateState({
                                          shownRowCount: shownRowCount + rowPageSize,
                                      });
                                  })}
                              >
                                  Show more (${hiddenRowCount} hidden)
                              </button>
                          `
                        : nothing}
                `;
            },
        );

        return html`
            <${ViraCollapsibleWrapper.assign({
                expanded: !inputs.isCollapsed,
            })}
                ${listen(ViraCollapsibleWrapper.events.expandChange, (event) => {
                    dispatch(
                        new events.collapseChange({
                            detail: {
                                side: inputs.side,
                                isCollapsed: !event.detail,
                            },
                        }),
                    );
                })}
            >
                <div
                    class="sidebar-header"
                    slot=${ViraCollapsibleWrapper.slotNames['vira-collapsible-wrapper-header']}
                >
                    <span class="caret ${inputs.isCollapsed ? '' : 'expanded'}">
                        <${caretIconBinding}></${ViraIcon}>
                    </span>
                    <span class="sidebar-header-label">
                        ${sideLabels[inputs.side]} (${files.length})
                    </span>
                    <div class="header-actions">
                        <button
                            type="button"
                            class="row-action"
                            ?data-active=${inputs.reviewSide === inputs.side}
                            ?disabled=${inputs.isFileSearchActive &&
                            inputs.reviewSide !== inputs.side}
                            ${tooltip(
                                reviewButtonTitle({
                                    side: inputs.side,
                                    reviewSide: inputs.reviewSide,
                                }),
                            )}
                            ${listen('click', (event) => {
                                event.stopPropagation();
                                dispatch(
                                    new events.reviewToggle({
                                        detail: inputs.side,
                                    }),
                                );
                            })}
                        >
                            <${reviewIconBinding}></${ViraIcon}>
                        </button>
                        ${sideHeaderActions[inputs.side]()}
                    </div>
                </div>
                ${rowsTemplate}
            </${ViraCollapsibleWrapper}>
        `;
    },
});
