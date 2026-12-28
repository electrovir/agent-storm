import {defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {clamp, getOrSetFromMap} from '@augment-vir/common';
import {extractEventTarget} from '@augment-vir/web';
import {
    css,
    guard,
    html,
    listen,
    nothing,
    onDomCreated,
    type HTMLTemplateResult,
} from 'element-vir';
import {micromark} from 'micromark';
import {
    createSizedIcon,
    LucideChevronDownIcon,
    LucideChevronUpIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    viraShadows,
    viraThemeByKeys,
} from 'vira';
import {getMinimapViewport, type MinimapTurn} from '../../util/chat-minimap.js';
import {markdownOptions} from '../../util/markdown-options.js';
import {VirAiChatTimeline} from './vir-ai-chat-timeline.element.js';

const previousIcon = createSizedIcon(LucideChevronUpIcon, 16);
const nextIcon = createSizedIcon(LucideChevronDownIcon, 16);
const minimumRailTurns = 2;
const inViewSetsByIds = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();
type TickTemplate = Readonly<{
    isInView: boolean;
    isActive: boolean;
    scale: number;
    template: HTMLTemplateResult;
}>;
const tickLayoutsByMinimap = new WeakMap<
    HTMLElement,
    Readonly<{
        turns: ReadonlyArray<Readonly<MinimapTurn>>;
        inViewIds: ReadonlyArray<string>;
        activeIndex: number | undefined;
        currentId: string | undefined;
        templates: Map<number, TickTemplate>;
        ticks: ReadonlyArray<HTMLTemplateResult>;
        currentIndex: number;
    }>
>();
const previewsByTurn = new WeakMap<
    Readonly<MinimapTurn>,
    Readonly<{userText: string; replyText: string | undefined}>
>();
const previewTurnsByMinimap = new WeakMap<HTMLElement, Readonly<MinimapTurn>>();

function haveSameTurnIds({
    previous,
    next,
}: Readonly<{
    previous: ReadonlyArray<Readonly<MinimapTurn>>;
    next: ReadonlyArray<Readonly<MinimapTurn>>;
}>) {
    if (previous.length !== next.length) {
        return false;
    }
    let index = 0;
    for (const nextTurn of next) {
        const previousTurn = previous[index];
        if (previousTurn !== nextTurn && previousTurn?.id !== nextTurn.id) {
            return false;
        }
        index++;
    }
    return true;
}

/** Pixels between neighboring ticks while the rail has room for them. */
const tickSpacing = 8;
/** Pixels a jumped-to message lands below the top of the scroller. */
const jumpOffset = 24;
/** How wide each nearby tick is drawn, by its distance from the hovered tick. */
const tickScales = [
    1,
    0.667,
    0.417,
] as const;
const distantTickScale = 0.333;

/** Markdown as one line of the text it renders. */
function toPlainText(markdown: string) {
    const rendered = new DOMParser().parseFromString(
        micromark(markdown, markdownOptions),
        'text/html',
    );
    return (rendered.body.textContent || '').replace(/\s+/g, ' ').trim();
}

function readTurnPreview(host: HTMLElement, turn: Readonly<MinimapTurn>) {
    const previousTurn = previewTurnsByMinimap.get(host);
    if (previousTurn !== turn) {
        previewTurnsByMinimap.set(host, turn);
    }
    const cached = previewsByTurn.get(turn);
    if (cached) {
        return cached;
    }
    const previous = previousTurn && previewsByTurn.get(previousTurn);
    const preview = {
        userText:
            previous && previousTurn.userText === turn.userText
                ? previous.userText
                : toPlainText(turn.userText),
        replyText:
            previous && previousTurn.replyText === turn.replyText
                ? previous.replyText
                : turn.replyText
                  ? toPlainText(turn.replyText)
                  : undefined,
    };
    previewsByTurn.set(turn, preview);
    return preview;
}

/**
 * Wraps a chat's scroller and draws a tick on its left edge for each user message, like T3 Code's
 * timeline minimap. Ticks for messages on screen are highlighted. Hovering a tick previews its
 * message and reply, and clicking it scrolls there. The scroller must be the only slotted child and
 * contain a {@link VirAiChatTimeline}.
 */
export const VirAiChatMinimap = defineAppElement<{
    turns: ReadonlyArray<Readonly<MinimapTurn>>;
}>()({
    tagName: 'vir-ai-chat-minimap',
    state() {
        return {
            /** The tick under the pointer or keyboard focus. */
            activeIndex: undefined as number | undefined,
            /** Ids of the turns with any part on screen. */
            inViewIds: [] as ReadonlyArray<string>,
            /** The first turn still on screen below the jump offset. */
            currentId: undefined as string | undefined,
            isAtEnd: true,
            isRailVisible: false,
            scroller: undefined as HTMLElement | undefined,
            detachScroller: (() => {}) as () => void,
        };
    },
    cleanup({state}) {
        state.detachScroller();
    },
    styles: css`
        :host {
            position: relative;
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
        }

        .rail {
            position: absolute;
            top: 50%;
            left: 12px;
            z-index: 20;
            width: 32px;
            transform: translateY(-50%);
            user-select: none;
        }

        .ticks {
            position: absolute;
            inset: 0;
            padding: 0;
            border: none;
            background: none;
            cursor: pointer;

            &::before {
                content: '';
                position: absolute;
                inset: -4px 0;
            }

            &:focus-visible {
                outline: 2px solid ${viraThemeByKeys.blue.foreground.body.foreground.value};
                outline-offset: 4px;
            }
        }

        .tick {
            position: absolute;
            left: 0;
            width: 24px;
            height: 2px;
            border-radius: 1px;
            transform-origin: left;
            transition:
                transform 150ms,
                background-color 150ms;
            pointer-events: none;
            background-color: ${viraThemeByKeys.grey.foreground.decoration.foreground.value};

            &.in-view {
                background-color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            }

            &.active {
                background-color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
            }
        }

        .step {
            position: absolute;
            left: 4px;
            width: 24px;
            height: 24px;
            opacity: 0;
            transform: translateX(-50%);
            transition: opacity 150ms;
            ${ViraButton.cssVars['vira-button-border-radius'].name}: 50%;

            &.previous {
                bottom: calc(100% + 6px);
            }

            &.next {
                top: calc(100% + 6px);
            }

            &:hover,
            &:focus-within {
                opacity: 1;
            }
        }

        .preview {
            position: absolute;
            left: 32px;
            display: flex;
            flex-direction: column;
            gap: 4px;
            box-sizing: border-box;
            width: 320px;
            max-width: calc(100vw - 96px);
            padding: 12px;
            border-radius: 12px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
            ${viraShadows.menuShadow}
            transform: translateY(-50%);
            pointer-events: none;
            font-size: 14px;

            & .user-text {
                overflow: hidden;
                white-space: nowrap;
                text-overflow: ellipsis;
                font-weight: 500;
                color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
            }

            & .reply-text {
                display: -webkit-box;
                overflow: hidden;
                -webkit-box-orient: vertical;
                -webkit-line-clamp: 3;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }
        }
    `,
    render({inputs, state, updateState, host}) {
        function findTurnEntries(selector = '[data-turn-id]') {
            return (
                host.instanceState.scroller
                    ?.querySelector(VirAiChatTimeline.tagName)
                    ?.shadowRoot?.querySelectorAll<HTMLElement>(selector) || []
            );
        }

        function isRailShown() {
            return (
                host.instanceState.isRailVisible &&
                host.instanceInputs.turns.length >= minimumRailTurns
            );
        }

        /** Re-reads which turns are on screen from the layout. */
        function refresh() {
            const scroller = host.instanceState.scroller;
            if (!scroller || !isRailShown()) {
                return;
            }
            const previous = host.instanceState;
            const next = getMinimapViewport({
                entries: findTurnEntries(),
                view: scroller.getBoundingClientRect(),
                contentBottom: scroller.firstElementChild?.getBoundingClientRect().bottom ?? 0,
                jumpOffset,
                previousInViewIds: previous.inViewIds,
            });
            if (next.inViewIds !== previous.inViewIds) {
                updateState(next);
            } else if (next.currentId !== previous.currentId || next.isAtEnd !== previous.isAtEnd) {
                updateState({
                    currentId: next.currentId,
                    isAtEnd: next.isAtEnd,
                });
            }
        }

        function attachScroller(scroller: HTMLElement | undefined) {
            state.detachScroller();
            if (!scroller) {
                updateState({
                    isRailVisible: false,
                    scroller: undefined,
                    detachScroller() {},
                });
                return;
            }
            const railMedia = globalThis.matchMedia('(min-width: 640px) and (pointer: fine)');
            function updateRailVisibility() {
                updateState({
                    isRailVisible: railMedia.matches,
                    activeIndex: undefined,
                });
            }
            let refreshFrame: number | undefined;
            function queueRefresh() {
                if (refreshFrame == undefined && isRailShown()) {
                    refreshFrame = requestAnimationFrame(() => {
                        refreshFrame = undefined;
                        refresh();
                    });
                }
            }
            const resizeObserver = new ResizeObserver(queueRefresh);
            resizeObserver.observe(scroller);
            if (scroller.firstElementChild) {
                resizeObserver.observe(scroller.firstElementChild);
            }
            scroller.addEventListener('scroll', queueRefresh, {
                passive: true,
            });
            railMedia.addEventListener('change', updateRailVisibility);
            updateState({
                scroller,
                isRailVisible: railMedia.matches,
                detachScroller() {
                    if (refreshFrame != undefined) {
                        cancelAnimationFrame(refreshFrame);
                    }
                    resizeObserver.disconnect();
                    scroller.removeEventListener('scroll', queueRefresh);
                    railMedia.removeEventListener('change', updateRailVisibility);
                },
            });
            refresh();
        }

        function jumpTo(turnId: string | undefined) {
            const scroller = host.instanceState.scroller;
            if (!scroller || turnId == undefined) {
                return;
            }
            const entries = findTurnEntries(`[data-turn-id="${CSS.escape(turnId)}"]`);
            for (const entry of entries) {
                if (entry.dataset.turnId === turnId) {
                    scroller.scrollBy({
                        top:
                            entry.getBoundingClientRect().top -
                            scroller.getBoundingClientRect().top -
                            jumpOffset,
                        behavior: 'smooth',
                    });
                    return;
                }
            }
        }

        function toTopPercent(index: number) {
            return inputs.turns.length > 1 ? (index / (inputs.turns.length - 1)) * 100 : 50;
        }

        function findPointerIndex(event: Readonly<MouseEvent>) {
            const rail = extractEventTarget(event, HTMLButtonElement).getBoundingClientRect();
            const ratio = rail.height ? (event.clientY - rail.top) / rail.height : 0;
            return Math.round(
                clamp(ratio, {
                    min: 0,
                    max: 1,
                }) *
                    (inputs.turns.length - 1),
            );
        }

        function moveActiveIndex(delta: number) {
            updateState({
                activeIndex: clamp((state.activeIndex ?? 0) + delta, {
                    min: 0,
                    max: inputs.turns.length - 1,
                }),
            });
        }

        const slot = html`
            <slot
                ${listen('slotchange', (event) => {
                    const assigned = extractEventTarget(
                        event,
                        HTMLSlotElement,
                    ).assignedElements()[0];
                    if (assigned !== state.scroller) {
                        attachScroller(assigned instanceof HTMLElement ? assigned : undefined);
                    }
                })}
            ></slot>
        `;

        const turnCount = inputs.turns.length;
        if (!state.isRailVisible || turnCount < minimumRailTurns) {
            tickLayoutsByMinimap.delete(host);
            return slot;
        }

        function readTickLayout() {
            const cachedLayout = tickLayoutsByMinimap.get(host);
            const canReuseTicks =
                cachedLayout?.inViewIds === state.inViewIds &&
                (cachedLayout.turns === inputs.turns ||
                    haveSameTurnIds({
                        previous: cachedLayout.turns,
                        next: inputs.turns,
                    }));
            const currentId = state.currentId;
            const isSameCurrentId = cachedLayout?.currentId === currentId;
            let currentIndex = canReuseTicks && isSameCurrentId ? cachedLayout.currentIndex : -1;
            if (canReuseTicks && !isSameCurrentId && currentId != undefined) {
                currentIndex = inputs.turns.findIndex((turn) => turn.id === currentId);
            }
            if (canReuseTicks && cachedLayout.activeIndex === state.activeIndex) {
                if (cachedLayout.turns === inputs.turns && isSameCurrentId) {
                    return cachedLayout;
                }
                const layout = {
                    ...cachedLayout,
                    turns: inputs.turns,
                    currentId,
                    currentIndex,
                };
                tickLayoutsByMinimap.set(host, layout);
                return layout;
            }
            const inViewIdSet = getOrSetFromMap(
                inViewSetsByIds,
                state.inViewIds,
                () => new Set(state.inViewIds),
            );
            const tickTemplates =
                cachedLayout?.turns.length === turnCount
                    ? cachedLayout.templates
                    : new Map<number, TickTemplate>();
            function renderTick(id: string, index: number) {
                const distance =
                    state.activeIndex == undefined
                        ? tickScales.length
                        : Math.abs(index - state.activeIndex);
                const isInView = inViewIdSet.has(id);
                const isActive = distance === 0;
                const scale = tickScales[distance] || distantTickScale;
                const cached = tickTemplates.get(index);
                if (
                    cached?.isInView === isInView &&
                    cached.isActive === isActive &&
                    cached.scale === scale
                ) {
                    return cached.template;
                }
                const template = html`
                    <span
                        class=${`tick${isInView ? ' in-view' : ''}${isActive ? ' active' : ''}`}
                        style=${css`
                            top: ${toTopPercent(index)}%;
                            transform: translateY(-50%) scaleX(${scale});
                        `}
                    ></span>
                `;
                tickTemplates.set(index, {
                    isInView,
                    isActive,
                    scale,
                    template,
                });
                return template;
            }

            const ticks = canReuseTicks
                ? cachedLayout.ticks.slice()
                : inputs.turns.map(({id}, index) => {
                      if (currentIndex < 0 && id === currentId) {
                          currentIndex = index;
                      }
                      return renderTick(id, index);
                  });
            if (canReuseTicks) {
                const radius = tickScales.length - 1;
                [
                    cachedLayout.activeIndex,
                    state.activeIndex,
                ].forEach((activeIndex) => {
                    if (activeIndex == undefined) {
                        return;
                    }
                    const start = Math.max(0, activeIndex - radius);
                    const end = Math.min(turnCount - 1, activeIndex + radius);
                    for (let index = start; index <= end; index++) {
                        const turn = inputs.turns[index];
                        if (turn) {
                            ticks[index] = renderTick(turn.id, index);
                        }
                    }
                });
            }
            const layout = {
                turns: inputs.turns,
                inViewIds: state.inViewIds,
                activeIndex: state.activeIndex,
                currentId,
                templates: tickTemplates,
                ticks,
                currentIndex,
            };
            tickLayoutsByMinimap.set(host, layout);
            return layout;
        }

        const {ticks, currentIndex} = readTickLayout();
        const previousTurn = currentIndex > 0 ? inputs.turns[currentIndex - 1] : undefined;
        const nextTurn =
            currentIndex >= 0 && !state.isAtEnd ? inputs.turns[currentIndex + 1] : undefined;
        const activeTurn =
            state.activeIndex == undefined ? undefined : inputs.turns[state.activeIndex];
        const preview = activeTurn && readTurnPreview(host, activeTurn);
        const activeUserText = preview?.userText || 'User message';

        return html`
            ${slot}
            <div
                class="rail"
                ${onDomCreated((rail) => {
                    if (rail.isConnected) {
                        refresh();
                    }
                })}
                style=${css`
                    height: min(
                        ${Math.max(1, (inputs.turns.length - 1) * tickSpacing)}px,
                        calc(100% - 240px)
                    );
                `}
                ${listen('wheel', (event) => {
                    if (!state.scroller || event.ctrlKey) {
                        return;
                    }
                    event.preventDefault();
                    state.scroller.scrollBy({
                        top:
                            event.deltaMode === WheelEvent.DOM_DELTA_LINE
                                ? event.deltaY * 16
                                : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
                                  ? event.deltaY * state.scroller.clientHeight
                                  : event.deltaY,
                    });
                })}
            >
                <${ViraButton.assign({
                    icon: previousIcon,
                    color: ViraColorVariant.Neutral,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    isDisabled: !previousTurn,
                })}
                    class="step previous"
                    ${tooltip('Previous turn')}
                    aria-label="Previous turn"
                    ${listen('click', () => {
                        if (previousTurn) {
                            jumpTo(previousTurn.id);
                        }
                    })}
                ></${ViraButton}>
                <button
                    class="ticks"
                    type="button"
                    aria-label=${`Jump to message: ${activeUserText}`}
                    ${listen('mousedown', (event) => {
                        /** Keeps focus, and its keyboard highlight, off the rail on a click. */
                        event.preventDefault();
                    })}
                    ${listen('mousemove', (event) => {
                        const activeIndex = findPointerIndex(event);
                        if (activeIndex !== state.activeIndex) {
                            updateState({
                                activeIndex,
                            });
                        }
                    })}
                    ${listen('mouseleave', () => {
                        updateState({
                            activeIndex: undefined,
                        });
                    })}
                    ${listen('click', (event) => {
                        jumpTo(inputs.turns[findPointerIndex(event)]?.id);
                    })}
                    ${listen('focus', () => {
                        updateState({
                            activeIndex: Math.max(0, currentIndex),
                        });
                    })}
                    ${listen('blur', () => {
                        updateState({
                            activeIndex: undefined,
                        });
                    })}
                    ${listen('keydown', (event) => {
                        const handlers: Readonly<Record<string, () => void>> = {
                            ArrowUp() {
                                moveActiveIndex(-1);
                            },
                            ArrowDown() {
                                moveActiveIndex(1);
                            },
                            Home() {
                                updateState({
                                    activeIndex: 0,
                                });
                            },
                            End() {
                                updateState({
                                    activeIndex: inputs.turns.length - 1,
                                });
                            },
                            Enter() {
                                jumpTo(activeTurn?.id);
                            },
                            ' '() {
                                jumpTo(activeTurn?.id);
                            },
                        };
                        const handler = handlers[event.key];
                        if (handler) {
                            event.preventDefault();
                            handler();
                        }
                    })}
                >
                    ${guard([ticks], () => ticks)}
                </button>
                ${preview && state.activeIndex != undefined
                    ? html`
                          <div
                              class="preview"
                              style=${css`
                                  top: ${toTopPercent(state.activeIndex)}%;
                              `}
                          >
                              <span class="user-text">${activeUserText}</span>
                              ${check.isDefined(preview.replyText)
                                  ? html`
                                        <span class="reply-text">${preview.replyText}</span>
                                    `
                                  : nothing}
                          </div>
                      `
                    : nothing}
                <${ViraButton.assign({
                    icon: nextIcon,
                    color: ViraColorVariant.Neutral,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    isDisabled: !nextTurn,
                })}
                    class="step next"
                    ${tooltip('Next turn')}
                    aria-label="Next turn"
                    ${listen('click', () => {
                        if (nextTurn) {
                            jumpTo(nextTurn.id);
                        }
                    })}
                ></${ViraButton}>
            </div>
        `;
    },
});
