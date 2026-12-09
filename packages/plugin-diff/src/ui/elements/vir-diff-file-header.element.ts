// cspell:words meslo menlo

import {GitDiffSide, GitFileChange} from '@agent-storm/common';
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

const openFileIcon = createSizedIcon(LucideFileIcon, 16);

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
            align-items: center;
            gap: 8px;
            min-width: 0;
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
            min-width: 0;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
            font-family: 'MesloLGS NF', Menlo, monospace;
            font-size: 11px;

            &[data-deleted] {
                text-decoration: line-through;
            }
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
                                      ${tooltip('Open in Files tab')}
                                      ${listen('click', () => {
                                          dispatch(
                                              new events.openFile({
                                                  detail: inputs.path,
                                              }),
                                          );
                                      })}
                                  >
                                      ${fileIconTemplate}
                                      <${ViraIcon.assign({
                                          icon: openFileIcon,
                                      })}
                                          class="open-file-icon"
                                      ></${ViraIcon}>
                                  </button>
                              `}
                        <span class="file-path" ?data-deleted=${isDeleted} ${tooltip(inputs.path)}>
                            ${inputs.path}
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
