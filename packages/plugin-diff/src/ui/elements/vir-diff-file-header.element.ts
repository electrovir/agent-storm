// cspell:words meslo menlo

import {GitDiffSide, GitFileChange, splitFilePath} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {mapObjectValuesSync} from '@augment-vir/common';
import {css, defineElementEvent, guard, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideFileIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraIcon,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {type GitDiffFile} from '../../diff-api.js';
import {toFileIconUrl} from '../../util/file-icon.js';

const openFileIcon = ViraIcon.assign({
    icon: createSizedIcon(LucideFileIcon, 16),
});
const openFileTooltip = tooltip('Open in Files tab');

export const diffFileHeaderFields = [
    'path',
    'change',
    'insertions',
    'deletions',
] as const satisfies ReadonlyArray<keyof GitDiffFile>;

/** What a file's stage button does to a file on this side. Undefined for a side nothing can stage. */
export const stageActionLabels: Readonly<Record<GitDiffSide, string | undefined>> = {
    [GitDiffSide.Staged]: 'Unstage',
    [GitDiffSide.Unstaged]: 'Stage',
    [GitDiffSide.PullRequest]: undefined,
};

const stageButtons = mapObjectValuesSync(stageActionLabels, (_side, text) => {
    return text
        ? ViraButton.assign({
              text,
              buttonSize: ViraSize.Small,
              color: ViraColorVariant.Neutral,
          })
        : undefined;
});

/**
 * The grey bar over a file's diff: its name and line counts, and its stage button. Hovering the
 * file's icon or name turns the icon into a button that opens the file in a Files tab.
 */
export const VirDiffFileHeader = defineAppElement<
    Pick<GitDiffFile, (typeof diffFileHeaderFields)[number]> & {
        side: GitDiffSide;
    }
>()({
    tagName: 'vir-diff-file-header',
    events: {
        /** The stage button was clicked: the pane moves the whole file across the index. */
        stageFile: defineElementEvent<void>(),
        /** The file icon was clicked, with the file's path: the Diff tab opens it in a Files tab. */
        openFile: defineElementEvent<string>(),
    },
    /**
     * Sticky so the file a hunk belongs to is still named after scrolling a few hundred lines into
     * it, which is the one thing a stacked review loses over a single-file diff.
     */
    styles: css`
        :host {
            position: sticky;
            top: 0;
            z-index: 1;
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 8px;
            padding: 4px 10px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            background: ${viraThemeByKeys.grey['behind-fg'].body.background.value};
        }

        .file-name {
            display: flex;
            flex-grow: 1;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            min-width: 0;
            padding: 2px 0;
        }

        .file-label {
            display: flex;
            flex-grow: 1;
            flex-basis: 0;
            align-items: center;
            gap: 8px;
            min-width: 0;
            pointer-events: none;
        }

        .file-icon {
            flex-grow: 0;
            flex-shrink: 0;
            width: 16px;
            height: 16px;
        }

        .open-file {
            display: flex;
            flex-shrink: 0;
            padding: 0;
            border: none;
            background: none;
            cursor: pointer;
            color: inherit;
            pointer-events: auto;

            & .open-file-icon {
                display: none;
            }

            &:hover {
                color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
            }
        }

        .file-label:hover .open-file {
            & .file-icon {
                display: none;
            }

            & .open-file-icon {
                display: flex;
            }
        }

        .file-path {
            display: flex;
            flex-grow: 1;
            flex-basis: 0;
            min-width: 0;
            font-family: 'MesloLGS NF', Menlo, monospace;
            font-size: 11px;

            &[data-deleted] {
                & .file-dirname,
                & .file-separator,
                & .file-basename {
                    text-decoration: line-through;
                }
            }
        }

        /*
         * Zero basis with max-content cap gives the folder only the width left over after the
         * basename, so the folder truncates and vanishes before the basename loses a pixel.
         */
        .file-dirname-wrap {
            display: flex;
            flex-grow: 1;
            flex-basis: 0;
            min-width: 0;
            max-width: max-content;
            overflow: hidden;
            pointer-events: auto;
        }

        .file-dirname {
            min-width: 0;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
        }

        .file-separator {
            flex-shrink: 0;
        }

        .file-basename {
            min-width: 0;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
            pointer-events: auto;
        }

        .file-stats {
            flex-grow: 0;
            flex-shrink: 0;
            font-size: 11px;
            font-family: 'MesloLGS NF', Menlo, monospace;
        }

        .insertions {
            color: ${viraThemeByKeys.green.foreground.body.foreground.value};
        }

        .deletions {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }
    `,
    render({inputs, dispatch, events}) {
        const stageButton = stageButtons[inputs.side];
        const isDeleted = inputs.change === GitFileChange.Deleted;
        const fileLabelTemplate = guard(
            [
                inputs.path,
                isDeleted,
            ],
            () => {
                const pathParts = splitFilePath(inputs.path);
                const fileIconTemplate = html`
                    <img class="file-icon" src=${toFileIconUrl(inputs.path)} alt="" />
                `;
                return html`
                    <span class="file-label">
                        ${isDeleted
                            ? fileIconTemplate
                            : html`
                                  <button
                                      type="button"
                                      class="open-file"
                                      ${openFileTooltip}
                                      ${listen('click', () => {
                                          dispatch(
                                              new events.openFile({
                                                  detail: inputs.path,
                                              }),
                                          );
                                      })}
                                  >
                                      ${fileIconTemplate}
                                      <${openFileIcon} class="open-file-icon"></${ViraIcon}>
                                  </button>
                              `}
                        <span
                            class="file-path"
                            ?data-deleted=${isDeleted}
                            ${tooltip(inputs.path)}
                            ${listen('copy', (event) => {
                                /**
                                 * The folder, separator, and name are separate flex items, which a selection copies
                                 * on separate lines.
                                 */
                                event.preventDefault();
                                event.clipboardData?.setData(
                                    'text/plain',
                                    (globalThis.getSelection()?.toString() || '').replaceAll(
                                        '\n',
                                        '',
                                    ),
                                );
                            })}
                        >
                            ${pathParts.folder
                                ? html`
                                      <span class="file-dirname-wrap">
                                          <span class="file-dirname">${pathParts.folder}</span>
                                          <span class="file-separator">/</span>
                                      </span>
                                  `
                                : nothing}
                            <span class="file-basename">${pathParts.name}</span>
                        </span>
                    </span>
                `;
            },
        );

        return html`
            <div class="file-name">
                ${fileLabelTemplate}
                <span class="file-stats">
                    <span class="insertions">+${inputs.insertions}</span>
                    <span class="deletions">−${inputs.deletions}</span>
                </span>
            </div>
            ${stageButton
                ? guard([stageButton], () => {
                      return html`
                          <${stageButton}
                              ${listen('click', () => {
                                  dispatch(
                                      new events.stageFile({
                                          detail: undefined,
                                      }),
                                  );
                              })}
                          ></${ViraButton}>
                      `;
                  })
                : nothing}
        `;
    },
});
