import {type AnyDuration} from 'date-vir';
import {css, html, listen} from 'element-vir';
import {createSizedIcon, LucideQuoteIcon, ViraButton, ViraColorVariant, ViraSize} from 'vira';

const quoteIcon = createSizedIcon(LucideQuoteIcon, 14);

const quotePopoverDelay = {
    milliseconds: 300,
} as const satisfies AnyDuration;

/** How close the quote button's center may get to the host's sides, so it stays in view. */
const quotePopoverEdgeInset = 48;

/** Where the quote button sits, relative to its host, and the text it quotes. */
export type QuoteSelection = Readonly<{
    text: string;
    top: number;
    left: number;
}>;

type QuoteHost = Readonly<HTMLElement> & {
    shadowRoot: ShadowRoot;
};

function isInQuotable({
    node,
    shadowRoot,
    quotableSelector,
}: Readonly<{
    node: Node;
    shadowRoot: ShadowRoot;
    quotableSelector: string;
}>) {
    const element = node instanceof Element ? node : node.parentElement;
    return !!element && shadowRoot.contains(element) && !!element.closest(quotableSelector);
}

/** Annotated because the recursion keeps TypeScript from inferring it. */
function findPreviousText(walker: Readonly<TreeWalker>): Node | undefined {
    const previous = walker.previousNode();
    if (!previous) {
        return undefined;
    }
    return previous.textContent?.trim() ? previous : findPreviousText(walker);
}

/**
 * Triple-clicking a paragraph ends the range at offset 0 of the next block, which is often outside
 * the quotable text, so that end is pulled back to the last text the selection covers.
 */
function readSelectionEnd({
    range,
    shadowRoot,
    quotableSelector,
}: Readonly<{
    range: StaticRange;
    shadowRoot: ShadowRoot;
    quotableSelector: string;
}>) {
    if (
        range.endOffset ||
        isInQuotable({
            node: range.endContainer,
            shadowRoot,
            quotableSelector,
        })
    ) {
        return {
            node: range.endContainer,
            offset: range.endOffset,
        };
    }
    const walker = document.createTreeWalker(shadowRoot, NodeFilter.SHOW_TEXT);
    walker.currentNode = range.endContainer;
    const previousText = findPreviousText(walker);
    return previousText
        ? {
              node: previousText,
              offset: previousText.textContent?.length ?? 0,
          }
        : {
              node: range.endContainer,
              offset: range.endOffset,
          };
}

/**
 * Same as `Selection.getComposedRanges`, but also works in Safari 17 through 18.1, which only takes
 * the shadow roots as separate arguments and throws a `TypeError` on the options object.
 */
function readComposedRanges(selection: Readonly<Selection>, shadowRoot: ShadowRoot) {
    try {
        return selection.getComposedRanges({
            shadowRoots: [
                shadowRoot,
            ],
        });
    } catch {
        return (
            selection.getComposedRanges satisfies (...args: never[]) => StaticRange[] as (
                ...shadowRoots: ShadowRoot[]
            ) => StaticRange[]
        ).call(selection, shadowRoot);
    }
}

/** The page's selection when both of its ends are inside `quotableSelector` in `host`'s shadow root. */
function readQuoteSelection({
    host,
    quotableSelector,
}: Readonly<{
    host: QuoteHost;
    quotableSelector: string;
}>) {
    const selection = getSelection();
    /**
     * `getRangeAt` and `isCollapsed` don't see into shadow roots (WebKit reports a selection made
     * inside one as collapsed), so only the composed range knows where the selection is.
     */
    const composedRange = selection?.rangeCount
        ? readComposedRanges(selection, host.shadowRoot)[0]
        : undefined;
    if (
        !selection ||
        !composedRange ||
        composedRange.collapsed ||
        !isInQuotable({
            node: composedRange.startContainer,
            shadowRoot: host.shadowRoot,
            quotableSelector,
        })
    ) {
        return undefined;
    }
    const end = readSelectionEnd({
        range: composedRange,
        shadowRoot: host.shadowRoot,
        quotableSelector,
    });
    if (
        !isInQuotable({
            node: end.node,
            shadowRoot: host.shadowRoot,
            quotableSelector,
        })
    ) {
        return undefined;
    }
    const text = selection.toString().trim();
    if (!text) {
        return undefined;
    }
    const range = document.createRange();
    range.setStart(composedRange.startContainer, composedRange.startOffset);
    range.setEnd(end.node, end.offset);
    const rangeRect = range.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    return {
        text,
        /** Below the selection, where it doesn't cover the iOS selection menu. */
        top: rangeRect.bottom - hostRect.top,
        left: Math.min(
            Math.max(rangeRect.left + rangeRect.width / 2 - hostRect.left, quotePopoverEdgeInset),
            hostRect.width - quotePopoverEdgeInset,
        ),
    };
}

/**
 * Calls `onChange` with the selection to show a quote button for whenever the page's selection
 * settles inside `quotableSelector` in `host`'s shadow root, and with `undefined` once it leaves.
 * Returns a function that stops listening.
 */
export function listenToQuoteSelection({
    host,
    quotableSelector,
    onChange,
}: Readonly<{
    host: QuoteHost;
    quotableSelector: string;
    onChange: (quoteSelection: QuoteSelection | undefined) => void;
}>) {
    /**
     * Waits for the selection to stop changing and the pointer to come up, so the button doesn't
     * chase a drag.
     */
    let pendingShow: ReturnType<typeof setTimeout> | undefined;
    let isPointerHeld = false;
    let isShown = false;
    function scheduleShow() {
        clearTimeout(pendingShow);
        if (isPointerHeld) {
            return;
        }
        pendingShow = setTimeout(() => {
            const quoteSelection = readQuoteSelection({
                host,
                quotableSelector,
            });
            if (quoteSelection) {
                isShown = true;
                onChange(quoteSelection);
            }
        }, quotePopoverDelay.milliseconds);
    }
    function trackSelection() {
        if (isShown) {
            isShown = false;
            onChange(undefined);
        }
        scheduleShow();
    }
    function holdPointer() {
        isPointerHeld = true;
        clearTimeout(pendingShow);
    }
    function releasePointer() {
        isPointerHeld = false;
        scheduleShow();
    }
    document.addEventListener('selectionchange', trackSelection);
    document.addEventListener('pointerdown', holdPointer, true);
    document.addEventListener('pointerup', releasePointer, true);
    document.addEventListener('pointercancel', releasePointer, true);
    return () => {
        clearTimeout(pendingShow);
        document.removeEventListener('selectionchange', trackSelection);
        document.removeEventListener('pointerdown', holdPointer, true);
        document.removeEventListener('pointerup', releasePointer, true);
        document.removeEventListener('pointercancel', releasePointer, true);
    };
}

/** For the host of `renderQuotePopover`, which positions the popover against it. */
export const quotePopoverStyles = css`
    .quote-popover {
        position: absolute;
        z-index: 20;
        margin-top: 6px;
        transform: translateX(-50%);
    }
`;

/** The Quote button under `quoteSelection`. Clears the page's selection when pressed. */
export function renderQuotePopover({
    quoteSelection,
    onQuote,
}: Readonly<{
    quoteSelection: QuoteSelection;
    onQuote: (text: string) => void;
}>) {
    return html`
        <div
            class="quote-popover"
            style=${css`
                top: ${quoteSelection.top}px;
                left: ${quoteSelection.left}px;
            `}
        >
            <${ViraButton.assign({
                text: 'Quote',
                icon: quoteIcon,
                buttonSize: ViraSize.Small,
                color: ViraColorVariant.Neutral,
            })}
                ${listen('pointerdown', (event) => {
                    /**
                     * Acts on press: a tap on iOS clears the selection before `click`, which removes this
                     * button first.
                     */
                    event.preventDefault();
                    getSelection()?.removeAllRanges();
                    onQuote(quoteSelection.text);
                })}
            ></${ViraButton}>
        </div>
    `;
}
