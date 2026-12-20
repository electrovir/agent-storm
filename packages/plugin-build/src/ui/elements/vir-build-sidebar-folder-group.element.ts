// cspell:word ungroup

import {
    defineAppElement,
    sidebarContextMenuOffset,
    sidebarFolderMenuStyles,
} from '@agent-storm/core/frontend';
import {extractEventTarget} from '@augment-vir/web';
import {colorCss} from '@electrovir/color';
import {css, defineElementEvent, html, listen, nothing, onDomCreated} from 'element-vir';
import {
    createSizedIcon,
    LucideChevronRightIcon,
    PopoverAnchor,
    PopoverTrigger,
    renderMenuItemEntries,
    ViraCollapsibleWrapper,
    ViraIcon,
    ViraMenuTrigger,
    viraThemeByKeys,
} from 'vira';

const caretIcon = ViraIcon.assign({
    icon: createSizedIcon(LucideChevronRightIcon, 14),
});
const groupMenuTrigger = ViraMenuTrigger.assign({
    trigger: PopoverTrigger.ContextMenu,
    popoverAnchor: PopoverAnchor.Mouse,
    popoverOffset: sidebarContextMenuOffset,
});

/**
 * A collapsible group header in the Build sidebar, styled like the Diff pane's Changed and Staged
 * headers, with the group's folder rows slotted under it. Only a manual group has a context menu.
 */
export const VirBuildSidebarFolderGroup = defineAppElement<{
    name: string;
    isCollapsed: boolean;
    isManual: boolean;
    /** Opens the name for editing as soon as the group shows, as it does for a new group. */
    startsRenaming: boolean;
    mobileModal: boolean;
}>()({
    tagName: 'vir-build-sidebar-folder-group',
    events: {
        collapseChange: defineElementEvent<boolean>(),
        renamed: defineElementEvent<string>(),
        ungrouped: defineElementEvent<void>(),
    },
    state() {
        return {
            /** The name being typed while renaming. Undefined when not renaming. */
            renameText: undefined as string | undefined,
            isMenuOpen: false,
        };
    },
    init({inputs, updateState}) {
        if (inputs.startsRenaming) {
            updateState({
                renameText: inputs.name,
            });
        }
    },
    hostClasses: {
        'vir-build-sidebar-folder-group-mobile'({inputs}) {
            return inputs.mobileModal;
        },
    },
    styles({hostClasses}) {
        return css`
            ${sidebarFolderMenuStyles}

            :host {
                display: flex;
                flex-direction: column;
            }

            ${ViraMenuTrigger} {
                display: flex;
                width: 100%;
            }

            .group-header {
                ${colorCss(viraThemeByKeys.grey['behind-fg']['small-body'])}
                display: flex;
                box-sizing: border-box;
                flex-grow: 1;
                align-items: center;
                gap: 4px;
                padding: 6px 8px 2px;
                font-size: 13px;
                text-align: left;
            }

            .group-name {
                flex-grow: 1;
                min-width: 0;
                overflow: hidden;
                white-space: nowrap;
                text-overflow: ellipsis;
            }

            .caret {
                display: flex;
                flex-shrink: 0;
                transition: transform 200ms;

                &.expanded {
                    transform: rotate(90deg);
                }
            }

            .rename-input {
                flex-grow: 1;
                min-width: 0;
                box-sizing: border-box;
                padding: 0 4px;
                border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
                border-radius: 4px;
                outline: none;
                font: inherit;
                /** The sidebar turns off text selection, which Safari also applies to typing. */
                user-select: text;
                -webkit-user-select: text;
                background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
                color: ${viraThemeByKeys.grey.foreground.body.foreground.value};

                &:focus {
                    border-color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
                }
            }

            ${hostClasses['vir-build-sidebar-folder-group-mobile'].selector} {
                & .group-header {
                    padding: 12px 16px 4px;
                    font-size: 15px;
                }

                /* 16px also keeps iOS from zooming in when the input is focused. */
                & .rename-input {
                    font-size: 16px;
                }
            }
        `;
    },
    render({inputs, state, updateState, dispatch, events}) {
        function commitRename() {
            const name = state.renameText?.trim();
            updateState({
                renameText: undefined,
            });
            if (name && name !== inputs.name) {
                dispatch(
                    new events.renamed({
                        detail: name,
                    }),
                );
            }
        }

        const caret = html`
            <span class=${inputs.isCollapsed ? 'caret' : 'caret expanded'}>
                <${caretIcon}></${ViraIcon}>
            </span>
        `;
        const header = html`
            ${caret}
            <span class="group-name">${inputs.name}</span>
        `;

        return html`
            ${state.renameText == undefined
                ? nothing
                : html`
                      <div class="group-header">
                          ${caret}
                          <input
                              class="rename-input"
                              .value=${state.renameText}
                              aria-label="Group name"
                              ${onDomCreated((element) => {
                                  if (element instanceof HTMLInputElement) {
                                      element.focus();
                                      element.select();
                                  }
                              })}
                              ${listen('input', (event) => {
                                  updateState({
                                      renameText: extractEventTarget(event, HTMLInputElement).value,
                                  });
                              })}
                              ${listen('keydown', (event) => {
                                  event.stopPropagation();
                                  if (event.key === 'Enter') {
                                      commitRename();
                                  } else if (event.key === 'Escape') {
                                      updateState({
                                          renameText: undefined,
                                      });
                                  }
                              })}
                              ${listen('blur', () => {
                                  if (state.renameText != undefined) {
                                      commitRename();
                                  }
                              })}
                          />
                      </div>
                  `}
            <${ViraCollapsibleWrapper.assign({
                expanded: !inputs.isCollapsed,
            })}
                ${listen(ViraCollapsibleWrapper.events.expandChange, (event) => {
                    /** A slotted folder's own collapsible fires this too, and it bubbles here. */
                    if (event.target !== event.currentTarget) {
                        return;
                    }
                    dispatch(
                        new events.collapseChange({
                            detail: !event.detail,
                        }),
                    );
                })}
            >
                ${state.renameText == undefined
                    ? inputs.isManual
                        ? html`
                              <${groupMenuTrigger}
                                  slot=${ViraCollapsibleWrapper.slotNames[
                                      'vira-collapsible-wrapper-header'
                                  ]}
                                  ${listen('click', (event) => {
                                      /**
                                       * The menu sits inside the collapsible's header button, which
                                       * toggles on any click that reaches it, so only a click on
                                       * the header itself may.
                                       */
                                      if (
                                          !event.composedPath().some((target) => {
                                              return (
                                                  target instanceof HTMLElement &&
                                                  target.classList.contains('group-header')
                                              );
                                          })
                                      ) {
                                          event.stopPropagation();
                                      }
                                  })}
                                  ${listen(ViraMenuTrigger.events.openChange, (event) => {
                                      if (event.target === event.currentTarget) {
                                          updateState({
                                              isMenuOpen: event.detail,
                                          });
                                      }
                                  })}
                              >
                                  <div
                                      class="group-header"
                                      slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                                  >
                                      ${header}
                                  </div>
                                  ${state.isMenuOpen
                                      ? renderMenuItemEntries([
                                            {
                                                content: 'Rename',
                                                onClick() {
                                                    updateState({
                                                        renameText: inputs.name,
                                                    });
                                                },
                                            },
                                            {
                                                content: 'Ungroup',
                                                onClick() {
                                                    dispatch(
                                                        new events.ungrouped({
                                                            detail: undefined,
                                                        }),
                                                    );
                                                },
                                            },
                                        ])
                                      : nothing}
                              </${ViraMenuTrigger}>
                          `
                        : html`
                              <div
                                  class="group-header"
                                  slot=${ViraCollapsibleWrapper.slotNames[
                                      'vira-collapsible-wrapper-header'
                                  ]}
                              >
                                  ${header}
                              </div>
                          `
                    : html`
                          <!-- Keeps the collapsible's fallback header text from showing. -->
                          <span
                              hidden
                              slot=${ViraCollapsibleWrapper.slotNames[
                                  'vira-collapsible-wrapper-header'
                              ]}
                          ></span>
                      `}
                <slot></slot>
            </${ViraCollapsibleWrapper}>
        `;
    },
});
