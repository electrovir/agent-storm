import {type AnyDuration} from 'date-vir';

/**
 * How far from the screen's left edge a swipe has to start to pull the closed drawer out. Touches
 * in this strip never reach the browser's own edge-swipe handling.
 */
const edgeWidth = 30;
/** How far a finger moves before its swipe counts as horizontal or vertical. */
const directionSlop = 10;
/** A release at least this fast, in pixels per millisecond, finishes the swipe in its direction. */
const flingVelocity = 0.4;
/** A finger held still this long before release has no fling left in it. */
const staleVelocityAge = {
    milliseconds: 100,
} as const satisfies AnyDuration;

/**
 * Whether a full-width drawer ends a drag open. A fast flick goes the way it was flicked, otherwise
 * the drawer settles on whichever side of halfway it was let go.
 *
 * @param velocity Pixels per millisecond, positive toward open.
 */
export function isDrawerReleasedOpen({
    visibleWidth,
    fullWidth,
    velocity,
}: Readonly<{
    visibleWidth: number;
    fullWidth: number;
    velocity: number;
}>) {
    return Math.abs(velocity) >= flingVelocity ? velocity > 0 : visibleWidth >= fullWidth / 2;
}

type Drag = Readonly<{
    touchId: Touch['identifier'];
    startX: number;
    startY: number;
    wasOpen: boolean;
    isDragging: boolean;
    lastX: number;
    lastTime: number;
    /** Pixels per millisecond, positive toward open. */
    velocity: number;
}>;

function findVisibleWidth(drag: Drag, x: number) {
    const fullWidth = globalThis.innerWidth;
    return Math.min(fullWidth, Math.max(0, (drag.wasOpen ? fullWidth : 0) + x - drag.startX));
}

/**
 * Lets a swipe in from the screen's left edge pull a full-width drawer open, and a leftward swipe
 * anywhere push it closed, with the drawer following the finger. Swipes that start inside another
 * open dialog are left alone. Returns a function that removes the listeners.
 */
export function listenToDrawerSwipes({
    isOpen,
    onDragMove,
    onDragEnd,
}: Readonly<{
    isOpen: () => boolean;
    /** How many pixels of the drawer should be on screen. */
    onDragMove: (visibleWidth: number) => void;
    onDragEnd: (isOpen: boolean) => void;
}>) {
    let drag: Drag | undefined;
    /** A touch in the edge strip whose click was cancelled, replayed if it ends up a tap. */
    let heldTap:
        | Readonly<{
              touchId: Touch['identifier'];
              target: EventTarget | undefined;
              startX: number;
              startY: number;
          }>
        | undefined;

    function findTouch(event: Readonly<TouchEvent>, touchId: Touch['identifier'] | undefined) {
        return [
            ...event.changedTouches,
        ].find((touch) => touch.identifier === touchId);
    }

    function handleStart(event: TouchEvent) {
        if (drag?.isDragging) {
            onDragEnd(drag.wasOpen);
        }
        drag = undefined;
        heldTap = undefined;
        const [touch] = event.touches;
        if (event.touches.length !== 1 || !touch) {
            return;
        }
        if (touch.clientX <= edgeWidth) {
            /**
             * Without this, iOS takes a swipe from the screen edge as its Back gesture. It also
             * cancels the touch's click, so `handleEnd` replays taps.
             */
            event.preventDefault();
            heldTap = {
                touchId: touch.identifier,
                target: event.composedPath()[0],
                startX: touch.clientX,
                startY: touch.clientY,
            };
        }
        const wasOpen = isOpen();
        if (
            !wasOpen &&
            (touch.clientX > edgeWidth ||
                event.composedPath().some((target) => {
                    return target instanceof HTMLDialogElement && target.open;
                }))
        ) {
            return;
        }
        drag = {
            touchId: touch.identifier,
            startX: touch.clientX,
            startY: touch.clientY,
            wasOpen,
            isDragging: false,
            lastX: touch.clientX,
            lastTime: event.timeStamp,
            velocity: 0,
        };
    }

    function handleMove(event: TouchEvent) {
        const heldTouch = findTouch(event, heldTap?.touchId);
        if (
            heldTap &&
            heldTouch &&
            (Math.abs(heldTouch.clientX - heldTap.startX) >= directionSlop ||
                Math.abs(heldTouch.clientY - heldTap.startY) >= directionSlop)
        ) {
            heldTap = undefined;
        }
        const touch = findTouch(event, drag?.touchId);
        if (!drag || !touch) {
            return;
        }
        const deltaX = touch.clientX - drag.startX;
        const deltaY = touch.clientY - drag.startY;
        if (!drag.isDragging) {
            if (Math.abs(deltaX) < directionSlop && Math.abs(deltaY) < directionSlop) {
                return;
            }
            const isTowardToggle = drag.wasOpen ? deltaX < 0 : deltaX > 0;
            if (Math.abs(deltaX) <= Math.abs(deltaY) || !isTowardToggle) {
                drag = undefined;
                return;
            }
        }
        if (event.cancelable) {
            event.preventDefault();
        }
        const elapsed = event.timeStamp - drag.lastTime;
        drag = {
            ...drag,
            isDragging: true,
            lastX: touch.clientX,
            lastTime: event.timeStamp,
            velocity: elapsed > 0 ? (touch.clientX - drag.lastX) / elapsed : drag.velocity,
        };
        onDragMove(findVisibleWidth(drag, touch.clientX));
    }

    function handleEnd(event: TouchEvent) {
        const heldTouch = findTouch(event, heldTap?.touchId);
        if (heldTap && heldTouch) {
            if (event.type === 'touchend' && heldTap.target instanceof Element) {
                if (heldTap.target instanceof HTMLElement) {
                    heldTap.target.focus();
                }
                heldTap.target.dispatchEvent(
                    new MouseEvent('click', {
                        bubbles: true,
                        cancelable: true,
                        composed: true,
                        clientX: heldTouch.clientX,
                        clientY: heldTouch.clientY,
                    }),
                );
            }
            heldTap = undefined;
        }
        const touch = findTouch(event, drag?.touchId);
        if (!drag || !touch) {
            return;
        }
        if (drag.isDragging) {
            const isVelocityStale = event.timeStamp - drag.lastTime > staleVelocityAge.milliseconds;
            onDragEnd(
                event.type === 'touchcancel'
                    ? drag.wasOpen
                    : isDrawerReleasedOpen({
                          visibleWidth: findVisibleWidth(drag, touch.clientX),
                          fullWidth: globalThis.innerWidth,
                          velocity: isVelocityStale ? 0 : drag.velocity,
                      }),
            );
        }
        drag = undefined;
    }

    const passiveOptions = {
        capture: true,
        passive: true,
    };
    /** Not passive, so edge touches and recognized swipes can cancel the browser's own handling. */
    const activeOptions = {
        capture: true,
        passive: false,
    };
    globalThis.addEventListener('touchstart', handleStart, activeOptions);
    globalThis.addEventListener('touchmove', handleMove, activeOptions);
    globalThis.addEventListener('touchend', handleEnd, passiveOptions);
    globalThis.addEventListener('touchcancel', handleEnd, passiveOptions);

    return () => {
        globalThis.removeEventListener('touchstart', handleStart, activeOptions);
        globalThis.removeEventListener('touchmove', handleMove, activeOptions);
        globalThis.removeEventListener('touchend', handleEnd, passiveOptions);
        globalThis.removeEventListener('touchcancel', handleEnd, passiveOptions);
    };
}
