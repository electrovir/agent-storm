import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    LucidePencilIcon,
    LucideTrashIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraInput,
    ViraModal,
    ViraSize,
    type ViraIconSvg,
} from 'vira';
import {defineAppElement} from '../define-app-element.js';

/** What the layouts modal is open for. */
export enum TabLayoutsModalMode {
    /** Saves the current tabs under a new name or over a saved layout. */
    Save = 'save',
    /** Renames and deletes saved layouts. */
    Edit = 'edit',
}

const modalTitles: Readonly<Record<TabLayoutsModalMode, string>> = {
    [TabLayoutsModalMode.Save]: 'Save layout',
    [TabLayoutsModalMode.Edit]: 'Edit layouts',
};

/**
 * Saves, renames, and deletes named tab layouts. Both modes list the saved layouts the same way and
 * differ only in what each row offers. Confirms before replacing or deleting a layout.
 */
export const VirTabLayoutsModal = defineAppElement<{
    /** Closed while undefined. */
    mode: TabLayoutsModalMode | undefined;
    /** The saved layouts' names, in the order to list them. */
    names: ReadonlyArray<string>;
}>()({
    tagName: 'vir-tab-layouts-modal',
    events: {
        close: defineElementEvent<void>(),
        /** Saves the current tabs as this name, a new one or a saved one being replaced. */
        save: defineElementEvent<string>(),
        rename: defineElementEvent<
            Readonly<{
                name: string;
                newName: string;
            }>
        >(),
        delete: defineElementEvent<string>(),
    },
    state() {
        return {
            newName: '',
            /** The saved layout whose row shows a rename input. */
            renamingName: undefined as string | undefined,
            renameDraft: '',
        };
    },
    styles: css`
        .body {
            display: flex;
            flex-direction: column;
            gap: 12px;
            width: min(440px, calc(100dvw - 48px));
            max-width: 100%;
            box-sizing: border-box;

            /**
             * Edit rows only hold a name and two icons. Wide enough for the rename row, so the
             * dialog keeps its size while renaming.
             */
            &.edit {
                width: min(400px, calc(100dvw - 48px));
            }
        }

        .new-name {
            display: flex;
            align-items: flex-end;
            gap: 8px;

            & ${ViraInput} {
                flex-grow: 1;
                min-width: 0;
            }
        }

        .list-label {
            font-size: 12px;
            opacity: 0.7;
        }

        .rows {
            display: flex;
            flex-direction: column;
        }

        .row {
            display: flex;
            align-items: center;
            gap: 8px;
            min-height: 36px;

            & .name {
                flex-grow: 1;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            & ${ViraInput} {
                flex-grow: 1;
                min-width: 0;
            }
        }

        .empty {
            opacity: 0.7;
        }

        .footer {
            display: flex;
            justify-content: flex-end;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const mode = inputs.mode;
        const trimmedNewName = state.newName.trim();
        const trimmedRenameDraft = state.renameDraft.trim();

        function close() {
            updateState({
                newName: '',
                renamingName: undefined,
                renameDraft: '',
            });
            dispatch(
                new events.close({
                    detail: undefined,
                }),
            );
        }

        function save(name: string) {
            if (
                inputs.names.includes(name) &&
                !globalThis.confirm(`Replace the saved ${name} layout with these tabs?`)
            ) {
                return;
            }
            dispatch(
                new events.save({
                    detail: name,
                }),
            );
            close();
        }

        function finishRename() {
            const name = state.renamingName;
            if (!name || !trimmedRenameDraft) {
                return;
            }
            if (trimmedRenameDraft !== name) {
                if (inputs.names.includes(trimmedRenameDraft)) {
                    globalThis.alert(`A layout named ${trimmedRenameDraft} already exists.`);
                    return;
                }
                dispatch(
                    new events.rename({
                        detail: {
                            name,
                            newName: trimmedRenameDraft,
                        },
                    }),
                );
            }
            updateState({
                renamingName: undefined,
                renameDraft: '',
            });
        }

        /** A button showing `icon` in place of `text`, which becomes its tooltip, when given. */
        function renderButton({
            text,
            icon,
            color = ViraColorVariant.Neutral,
            isDisabled,
            onClick,
        }: Readonly<{
            text: string;
            icon?: ViraIconSvg | undefined;
            color?: ViraColorVariant | undefined;
            isDisabled?: boolean | undefined;
            onClick: () => void;
        }>) {
            return html`
                <${ViraButton.assign({
                    ...(icon
                        ? {
                              icon,
                          }
                        : {
                              text,
                          }),
                    buttonSize: ViraSize.Small,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    color,
                    isDisabled,
                })}
                    ${icon ? tooltip(text) : nothing}
                    ${listen('click', () => {
                        if (!isDisabled) {
                            onClick();
                        }
                    })}
                ></${ViraButton}>
            `;
        }

        function renderRowActions(name: string) {
            if (mode === TabLayoutsModalMode.Save) {
                return renderButton({
                    text: 'Replace',
                    onClick() {
                        save(name);
                    },
                });
            } else if (state.renamingName === name) {
                return html`
                    ${renderButton({
                        text: 'Save',
                        isDisabled: !trimmedRenameDraft,
                        onClick: finishRename,
                    })}
                    ${renderButton({
                        text: 'Cancel',
                        onClick() {
                            updateState({
                                renamingName: undefined,
                                renameDraft: '',
                            });
                        },
                    })}
                `;
            } else {
                return html`
                    ${renderButton({
                        text: 'Rename',
                        icon: LucidePencilIcon,
                        onClick() {
                            updateState({
                                renamingName: name,
                                renameDraft: name,
                            });
                        },
                    })}
                    ${renderButton({
                        text: 'Delete',
                        icon: LucideTrashIcon,
                        color: ViraColorVariant.Danger,
                        onClick() {
                            if (globalThis.confirm(`Delete the ${name} layout?`)) {
                                dispatch(
                                    new events.delete({
                                        detail: name,
                                    }),
                                );
                            }
                        },
                    })}
                `;
            }
        }

        function renderRow(name: string) {
            const nameTemplate =
                state.renamingName === name
                    ? html`
                          <${ViraInput.assign({
                              value: state.renameDraft,
                              disableBrowserHelps: true,
                          })}
                              ${listen(ViraInput.events.valueChange, (event) => {
                                  updateState({
                                      renameDraft: event.detail,
                                  });
                              })}
                              ${listen('keydown', (event) => {
                                  if (event instanceof KeyboardEvent && event.key === 'Enter') {
                                      finishRename();
                                  }
                              })}
                          ></${ViraInput}>
                      `
                    : html`
                          <span class="name">${name}</span>
                      `;
            return html`
                <div class="row">${nameTemplate} ${renderRowActions(name)}</div>
            `;
        }

        const rows = inputs.names.length
            ? html`
                  ${mode === TabLayoutsModalMode.Save
                      ? html`
                            <span class="list-label">Or replace a saved layout:</span>
                        `
                      : nothing}
                  <div class="rows">${inputs.names.map(renderRow)}</div>
              `
            : mode === TabLayoutsModalMode.Edit
              ? html`
                    <span class="empty">No saved layouts yet.</span>
                `
              : nothing;

        return html`
            <${ViraModal.assign({
                open: !!mode,
                modalTitle: mode ? modalTitles[mode] : '',
            })}
                ${listen(ViraModal.events.modalClose, close)}
            >
                <div class=${mode === TabLayoutsModalMode.Edit ? 'body edit' : 'body'}>
                    ${mode === TabLayoutsModalMode.Save
                        ? html`
                              <div class="new-name">
                                  <${ViraInput.assign({
                                      label: 'New layout name',
                                      value: state.newName,
                                      showClearButton: true,
                                      disableBrowserHelps: true,
                                  })}
                                      ${listen(ViraInput.events.valueChange, (event) => {
                                          updateState({
                                              newName: event.detail,
                                          });
                                      })}
                                      ${listen('keydown', (event) => {
                                          if (
                                              event instanceof KeyboardEvent &&
                                              event.key === 'Enter' &&
                                              trimmedNewName
                                          ) {
                                              save(trimmedNewName);
                                          }
                                      })}
                                  ></${ViraInput}>
                                  <${ViraButton.assign({
                                      text: 'Save',
                                      color: ViraColorVariant.Brand,
                                      isDisabled: !trimmedNewName,
                                  })}
                                      ${listen('click', () => {
                                          if (trimmedNewName) {
                                              save(trimmedNewName);
                                          }
                                      })}
                                  ></${ViraButton}>
                              </div>
                          `
                        : nothing}
                    ${rows}
                    <div class="footer">
                        <${ViraButton.assign({
                            text: mode === TabLayoutsModalMode.Save ? 'Cancel' : 'Done',
                            buttonEmphasis: ViraEmphasis.Subtle,
                            color: ViraColorVariant.Neutral,
                        })}
                            ${listen('click', close)}
                        ></${ViraButton}>
                    </div>
                </div>
            </${ViraModal}>
        `;
    },
});
