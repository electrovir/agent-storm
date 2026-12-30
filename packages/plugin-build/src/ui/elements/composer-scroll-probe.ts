import {isDebugLogEnabled, logDebug} from '@agent-storm/core/frontend';

/**
 * TEMPORARY diagnostic for the composer's scroll jumping back on iOS after the phone rotates.
 * Remove once the cause is found. While the `enableDebugLogs` setting is on, logs the composer's
 * scroll position next to the page's viewport state on every composer scroll, touch, and viewport
 * change, so the debug log shows what moved when the scroll jumps.
 */

const probed: {
    textarea: WeakRef<HTMLTextAreaElement> | undefined;
    areListenersAdded: boolean;
} = {
    textarea: undefined,
    areListenersAdded: false,
};

function snapshot(textarea: Readonly<HTMLTextAreaElement>) {
    const viewport = globalThis.visualViewport;
    const textareaRect = textarea.getBoundingClientRect();
    return {
        textarea: {
            scrollTop: Math.round(textarea.scrollTop),
            scrollHeight: textarea.scrollHeight,
            clientHeight: textarea.clientHeight,
            rectTop: Math.round(textareaRect.top),
            selection: [
                textarea.selectionStart,
                textarea.selectionEnd,
            ],
            length: textarea.value.length,
            isFocused: textarea.matches(':focus'),
        },
        viewport: viewport && {
            scale: viewport.scale,
            offsetTop: Math.round(viewport.offsetTop),
            offsetLeft: Math.round(viewport.offsetLeft),
            pageTop: Math.round(viewport.pageTop),
            width: Math.round(viewport.width),
            height: Math.round(viewport.height),
        },
        window: {
            scrollX: globalThis.scrollX,
            scrollY: globalThis.scrollY,
            innerWidth: globalThis.innerWidth,
            innerHeight: globalThis.innerHeight,
            clientWidth: document.documentElement.clientWidth,
            clientHeight: document.documentElement.clientHeight,
            orientation: globalThis.screen.orientation.type,
        },
    };
}

function logProbe(event: string, textarea: Readonly<HTMLTextAreaElement>) {
    logDebug(`composer-scroll-probe ${event}`, snapshot(textarea));
}

function logFromGlobalEvent(event: Event) {
    const textarea = probed.textarea?.deref();
    if (
        !textarea?.isConnected ||
        (event.type.startsWith('touch') && event.composedPath()[0] !== textarea) ||
        (event.type === 'scroll' && event.target !== document)
    ) {
        return;
    }
    logProbe(
        `${event.currentTarget === globalThis.visualViewport ? 'viewport ' : ''}${event.type}`,
        textarea,
    );
}

/**
 * Call from the composer textarea's own `scroll` and `focus` listeners: those events don't leave
 * shadow roots.
 */
export function probeComposerScroll(textarea: HTMLTextAreaElement, eventName: string) {
    if (!isDebugLogEnabled()) {
        return;
    }
    probed.textarea = new WeakRef(textarea);
    if (!probed.areListenersAdded) {
        probed.areListenersAdded = true;
        const options = {
            capture: true,
            passive: true,
        };
        [
            'touchstart',
            'touchmove',
            'touchend',
            'touchcancel',
            'resize',
            'orientationchange',
            'scroll',
        ].forEach((globalEventName) => {
            globalThis.addEventListener(globalEventName, logFromGlobalEvent, options);
        });
        globalThis.visualViewport?.addEventListener('resize', logFromGlobalEvent);
        globalThis.visualViewport?.addEventListener('scroll', logFromGlobalEvent);
    }
    logProbe(eventName, textarea);
}
