// cspell:words listbox
import {defineAppElement} from '@agent-storm/core/frontend';
import {type PartialWithUndefined} from '@augment-vir/common';
import {classMap, css, defineElementEvent, guard, html, listen, nothing} from 'element-vir';
import {
    ViraEmphasis,
    ViraIcon,
    ViraSize,
    ViraTag,
    ViraThemeColorName,
    viraShadows,
    viraThemeByKeys,
    type ViraIconSvg,
} from 'vira';
import {ComposerCommandSource, type ComposerCommand} from '../../build-api.js';

/** The color of a command's origin tag, also used to highlight the command in the message box. */
export const sourceTagColors: Readonly<Record<ComposerCommandSource, ViraThemeColorName>> = {
    [ComposerCommandSource.BuiltIn]: ViraThemeColorName.grey,
    [ComposerCommandSource.Repo]: ViraThemeColorName.blue,
    [ComposerCommandSource.Personal]: ViraThemeColorName.green,
    [ComposerCommandSource.Synced]: ViraThemeColorName.teal,
    [ComposerCommandSource.Plugin]: ViraThemeColorName.purple,
    [ComposerCommandSource.AgentStorm]: ViraThemeColorName.yellow,
    [ComposerCommandSource.Other]: ViraThemeColorName.tan,
};

/** The background behind a command's name where a message mentions it. */
export function findCommandMentionColor(command: Readonly<ComposerCommand>) {
    return viraThemeByKeys[sourceTagColors[command.source]]['on-self'].body.background.value;
}

/** One row of the composer's menu. */
export type ComposerMenuRow = {
    label: string;
} & PartialWithUndefined<{
    icon: ViraIconSvg;
    description: string;
    tag: Readonly<{
        text: string;
        color: ViraThemeColorName;
    }>;
}>;

const menusWithPendingScroll = new WeakSet<HTMLElement>();
const rowTemplatesByMenu = new WeakMap<
    HTMLElement,
    Readonly<{
        rows: ReadonlyArray<Readonly<ComposerMenuRow>>;
        activeIndex: number;
        templates: ReadonlyArray<ReturnType<typeof html>>;
    }>
>();

/**
 * The rows matching the word typed at the composer's caret, such as its commands and skills, shown
 * above the composer. The composer owns the keyboard, so this only shows `activeIndex` and reports
 * clicks.
 */
export const VirAiChatCommandMenu = defineAppElement<{
    /** Unset while the rows load. */
    rows: ReadonlyArray<Readonly<ComposerMenuRow>> | undefined;
    /** Shown in place of the rows while they load. */
    loadingText: string;
    /** Shown in place of the rows when none match. */
    emptyText: string;
    /** Names the list for screen readers. */
    label: string;
    activeIndex: number;
}>()({
    tagName: 'vir-ai-chat-command-menu',
    events: {
        /** The clicked row's index. */
        rowPicked: defineElementEvent<number>(),
        /** The hovered row's index. */
        rowHovered: defineElementEvent<number>(),
    },
    styles: css`
        :host {
            display: block;
            box-sizing: border-box;
            max-height: 288px;
            overflow-y: auto;
            padding: 4px;
            border-radius: 12px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
            font-size: 13px;
            ${viraShadows.menuShadow}
        }

        .command {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 8px;
            border-radius: 8px;
            cursor: pointer;

            &.active {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }

            & .name {
                flex-shrink: 0;
                font-weight: 500;
            }

            & ${ViraIcon} {
                flex-shrink: 0;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }

            & .description {
                flex-grow: 1;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }

            & ${ViraTag} {
                flex-shrink: 0;
            }
        }

        .empty {
            padding: 6px 8px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }
    `,
    render({inputs: {rows, activeIndex, emptyText, loadingText, label}, dispatch, events, host}) {
        if (!rows?.length) {
            rowTemplatesByMenu.delete(host);
            return html`
                <div class="empty">${rows ? emptyText : loadingText}</div>
            `;
        }

        return html`
            <div role="listbox" aria-label=${label}>
                ${guard(
                    [
                        rows,
                        activeIndex,
                    ],
                    () => {
                        if (!menusWithPendingScroll.has(host)) {
                            menusWithPendingScroll.add(host);
                            /**
                             * This render is what moves `.active`, so the row to scroll to exists
                             * only after it.
                             */
                            requestAnimationFrame(() => {
                                menusWithPendingScroll.delete(host);
                                host.shadowRoot.querySelector('.active')?.scrollIntoView({
                                    block: 'nearest',
                                });
                            });
                        }

                        const previous = rowTemplatesByMenu.get(host);
                        const canReuseRows = previous?.rows === rows;
                        if (canReuseRows && previous.activeIndex === activeIndex) {
                            return previous.templates;
                        }

                        function renderRow(row: Readonly<ComposerMenuRow>, index: number) {
                            return html`
                                <div
                                    class=${classMap({
                                        command: true,
                                        active: index === activeIndex,
                                    })}
                                    role="option"
                                    aria-selected=${index === activeIndex}
                                    ${listen('mousemove', () => {
                                        if (index !== host.instanceInputs.activeIndex) {
                                            dispatch(
                                                new events.rowHovered({
                                                    detail: index,
                                                }),
                                            );
                                        }
                                    })}
                                    ${listen('click', () => {
                                        dispatch(
                                            new events.rowPicked({
                                                detail: index,
                                            }),
                                        );
                                    })}
                                >
                                    ${guard([row], () => {
                                        return html`
                                            ${row.icon
                                                ? html`
                                                      <${ViraIcon.assign({
                                                          icon: row.icon,
                                                      })}></${ViraIcon}>
                                                  `
                                                : nothing}
                                            <span class="name">${row.label}</span>
                                            <span class="description">${row.description}</span>
                                            ${row.tag
                                                ? html`
                                                      <${ViraTag.assign({
                                                          text: row.tag.text,
                                                          size: ViraSize.Small,
                                                          color: row.tag.color,
                                                          emphasis: ViraEmphasis.Subtle,
                                                      })}></${ViraTag}>
                                                  `
                                                : nothing}
                                        `;
                                    })}
                                </div>
                            `;
                        }

                        const templates = canReuseRows
                            ? previous.templates.slice()
                            : rows.map((row, index) => {
                                  const cached = previous?.templates[index];
                                  return cached &&
                                      previous.rows[index] === row &&
                                      (previous.activeIndex === index) === (activeIndex === index)
                                      ? cached
                                      : renderRow(row, index);
                              });
                        if (canReuseRows) {
                            [
                                previous.activeIndex,
                                activeIndex,
                            ].forEach((index) => {
                                const row = rows[index];
                                if (row) {
                                    templates[index] = renderRow(row, index);
                                }
                            });
                        }
                        rowTemplatesByMenu.set(host, {
                            rows,
                            activeIndex,
                            templates,
                        });
                        return templates;
                    },
                )}
            </div>
        `;
    },
});
