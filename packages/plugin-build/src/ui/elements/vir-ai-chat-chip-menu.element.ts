import {defineAppElement} from '@agent-storm/core/frontend';
import {type PartialWithUndefined, type SelectFrom} from '@augment-vir/common';
import {css, defineElementEvent, html, listen} from 'element-vir';
import {
    noNativeFormStyles,
    PopoverAnchor,
    PopoverTrigger,
    ViraModal,
    ViraPopoverTrigger,
    type PopoverManager,
} from 'vira';

/** Opens and closes a {@link VirAiChatChipMenu}, whether it shows as a popover or a modal. */
export type ChipMenuControls = SelectFrom<
    PopoverManager,
    {isOpen: true; show: true; hide: true; close: true}
>;

/**
 * The menu a composer chip opens: a popover below the chip, or a modal on a phone, where a popover
 * has no room. Put the chip in its trigger slot and the menu in its menu slot.
 */
export const VirAiChatChipMenu = defineAppElement<
    {
        isMobile: boolean;
        /** Heads the modal. The popover shows no title. */
        menuTitle: string;
    } & PartialWithUndefined<{
        isDisabled: boolean;
        /**
         * Keeps the menu open through a click outside it, Escape, or the page losing focus, so a
         * half-done form isn't thrown away. The modal's close button, and `close`, still close it.
         */
        isForcedOpen: boolean;
        /** As on `ViraPopoverTrigger`. */
        useInsideFocus: boolean;
    }>
>()({
    tagName: 'vir-ai-chat-chip-menu',
    slotNames: [
        'vir-ai-chat-chip-menu-trigger',
        'vir-ai-chat-chip-menu-menu',
    ],
    events: {
        init: defineElementEvent<ChipMenuControls>(),
        /** `true` when the menu just opened, `false` when it just closed. */
        openChange: defineElementEvent<boolean>(),
    },
    state() {
        return {
            isModalOpen: false,
            popoverManager: undefined as PopoverManager | undefined,
            controls: undefined as ChipMenuControls | undefined,
        };
    },
    init({inputs, state, updateState, dispatch, events}) {
        function setModalOpen(isOpen: boolean) {
            if (isOpen === state.isModalOpen) {
                return;
            }
            updateState({
                isModalOpen: isOpen,
            });
            dispatch(
                new events.openChange({
                    detail: isOpen,
                }),
            );
        }

        const controls: ChipMenuControls = {
            isOpen() {
                return inputs.isMobile ? state.isModalOpen : !!state.popoverManager?.isOpen();
            },
            show() {
                if (inputs.isMobile) {
                    setModalOpen(true);
                } else {
                    state.popoverManager?.show();
                }
            },
            hide() {
                if (!inputs.isMobile) {
                    state.popoverManager?.hide();
                } else if (!inputs.isForcedOpen) {
                    setModalOpen(false);
                }
            },
            close() {
                if (inputs.isMobile) {
                    setModalOpen(false);
                } else {
                    state.popoverManager?.close();
                }
            },
        };
        updateState({
            controls,
        });
        dispatch(
            new events.init({
                detail: controls,
            }),
        );
    },
    styles: css`
        :host {
            display: inline-flex;
            vertical-align: middle;
            max-width: 100%;
        }

        .trigger {
            ${noNativeFormStyles};
            display: flex;
            max-width: 100%;
            cursor: pointer;
        }

        /**
         * Each menu styles its own popover box from outside this shadow root, which only
         * !important overrides from in here. The modal is the box instead.
         */
        .modal-menu::slotted(*) {
            width: auto !important;
            max-width: none !important;
            max-height: none !important;
            border: none !important;
            border-radius: 0 !important;
            background: none !important;
            box-shadow: none !important;
        }
    `,
    render({inputs, state, updateState, dispatch, events, slotNames}) {
        if (inputs.isMobile) {
            return html`
                <button
                    type="button"
                    class="trigger"
                    ?disabled=${!!inputs.isDisabled}
                    ${listen('click', () => {
                        if (state.controls?.isOpen()) {
                            state.controls.hide();
                        } else {
                            state.controls?.show();
                        }
                    })}
                >
                    <slot name=${slotNames['vir-ai-chat-chip-menu-trigger']}></slot>
                </button>
                <${ViraModal.assign({
                    open: state.isModalOpen,
                    modalTitle: inputs.menuTitle,
                    isMobileSize: true,
                    noContentPadding: true,
                    blockLightDismissal: inputs.isForcedOpen,
                })}
                    ${listen(ViraModal.events.modalClose, () => {
                        state.controls?.close();
                    })}
                >
                    <slot class="modal-menu" name=${slotNames['vir-ai-chat-chip-menu-menu']}></slot>
                </${ViraModal}>
            `;
        }

        return html`
            <${ViraPopoverTrigger.assign({
                trigger: inputs.isForcedOpen ? true : PopoverTrigger.Click,
                popoverAnchor: PopoverAnchor.Left,
                keepOpenAfterInteraction: true,
                useInsideFocus: inputs.useInsideFocus,
                isDisabled: inputs.isDisabled,
                popoverOffset: {
                    vertical: 4,
                },
            })}
                ${listen(ViraPopoverTrigger.events.init, (event) => {
                    updateState({
                        popoverManager: event.detail.popoverManager,
                    });
                })}
                ${listen(ViraPopoverTrigger.events.openChange, (event) => {
                    /** Dropdowns in the menu open their own popovers, which fire this too. */
                    if (event.target !== event.currentTarget) {
                        return;
                    }
                    dispatch(
                        new events.openChange({
                            detail: event.detail,
                        }),
                    );
                })}
            >
                <slot
                    name=${slotNames['vir-ai-chat-chip-menu-trigger']}
                    slot=${ViraPopoverTrigger.slotNames['vira-popover-trigger-trigger']}
                ></slot>
                <slot
                    name=${slotNames['vir-ai-chat-chip-menu-menu']}
                    slot=${ViraPopoverTrigger.slotNames['vira-popover-trigger-popover']}
                ></slot>
            </${ViraPopoverTrigger}>
        `;
    },
});
