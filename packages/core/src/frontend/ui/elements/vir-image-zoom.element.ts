import {check} from '@augment-vir/assert';
import {getObjectTypedValues, omitObjectKeys, type PartialWithUndefined} from '@augment-vir/common';
import {extractEventTarget} from '@augment-vir/web';
import {classMap, css, defineElementEvent, html, listen} from 'element-vir';
import {
    fittedImageView,
    panImageView,
    zoomImageView,
    type ImageView,
    type Point,
} from '../../util/image-zoom.js';
import {defineAppElement} from '../define-app-element.js';

/** Pointer travel, in pixels, past which a press is a drag instead of a click. */
const dragThreshold = 4;

function readViewport(event: Event) {
    const viewport = extractEventTarget(event, HTMLElement);
    const rect = viewport.getBoundingClientRect();
    const content = viewport
        .querySelector('slot')
        ?.assignedElements()
        .find((element) => check.instanceOf(element, HTMLElement));
    const images = content
        ? [
              content,
              ...content.querySelectorAll('img'),
          ].filter((element) => check.instanceOf(element, HTMLImageElement))
        : [];

    return {
        viewport,
        content,
        center: {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
        },
        naturalWidth: Math.max(0, ...images.map((image) => image.naturalWidth)),
        bounds: {
            /** `offsetWidth` ignores the zoom transform, so this is the fitted size. */
            imageSize: {
                width: content?.offsetWidth || 0,
                height: content?.offsetHeight || 0,
            },
            viewportSize: {
                width: rect.width,
                height: rect.height,
            },
        },
    };
}

function subtractPoints({
    point,
    origin,
}: Readonly<{point: Readonly<Point>; origin: Readonly<Point>}>) {
    return {
        x: point.x - origin.x,
        y: point.y - origin.y,
    };
}

function findMidpoint([
    first,
    second,
]: Readonly<
    [
        Readonly<Point>,
        Readonly<Point>,
    ]
>) {
    return {
        x: (first.x + second.x) / 2,
        y: (first.y + second.y) / 2,
    };
}

/**
 * Zooms and pans its one slotted element, an image or a stack of them, like a chat app's image
 * viewer: click to zoom in, option/alt-click to zoom out, scroll or pinch to zoom, drag to pan. The
 * image is shrunk to fit but never stretched past its natural size. A click outside it emits
 * `outsideClicked` instead of zooming.
 */
export const VirImageZoom = defineAppElement<
    PartialWithUndefined<{
        /**
         * For an image inside a scrolling page: a plain scroll or a one-finger swipe scrolls the page,
         * or pans the image once it's zoomed in. A plain scroll that reaches the zoomed image's edge
         * goes back to scrolling the page. Pinching and ctrl/cmd+scroll still zoom.
         */
        isInScrollingPage: boolean;
    }>
>()({
    tagName: 'vir-image-zoom',
    events: {
        outsideClicked: defineElementEvent<void>(),
    },
    state() {
        return {
            view: fittedImageView as Readonly<ImageView>,
            /** Pointers pressed on the image, by pointer id, at their latest position. */
            pointers: {} as Readonly<Record<string, Readonly<Point>>>,
            /** Where the current press started. Unset once it moves far enough to be a drag. */
            pressStart: undefined as Readonly<Point> | undefined,
            /** Turns clicks into zooming out. */
            isAltPressed: false,
            removeKeyListeners: undefined as (() => void) | undefined,
        };
    },
    init({updateState}) {
        function trackAlt(event: KeyboardEvent) {
            updateState({
                isAltPressed: event.altKey,
            });
        }
        globalThis.addEventListener('keydown', trackAlt);
        globalThis.addEventListener('keyup', trackAlt);
        updateState({
            removeKeyListeners() {
                globalThis.removeEventListener('keydown', trackAlt);
                globalThis.removeEventListener('keyup', trackAlt);
            },
        });
    },
    cleanup({state}) {
        state.removeKeyListeners?.();
    },
    cssVars: {
        /** The current zoom, for slotted content that must keep its size on screen. */
        'vir-image-zoom-scale': '1',
        'vir-image-zoom-translate': '0 0',
    },
    styles({cssVars}) {
        return css`
            :host {
                display: flex;
            }

            .viewport {
                display: flex;
                flex-grow: 1;
                align-items: center;
                justify-content: center;
                min-width: 0;
                min-height: 0;
                box-sizing: border-box;
                padding: 16px;
                overflow: hidden;
                touch-action: none;
                user-select: none;
                /*
                 * WebKit gives a scaled image that overlaps a composited element its own layer,
                 * painted at the unscaled size and then stretched, so it blurs. With a layer here,
                 * the image is painted into it at screen resolution instead.
                 */
                will-change: transform;

                &.page-scrolls {
                    touch-action: pan-x pan-y;
                }

                &.dragging {
                    cursor: grabbing;
                }
            }

            ::slotted(*) {
                max-width: 100%;
                max-height: 100%;
                object-fit: contain;
                cursor: zoom-in;
                translate: ${cssVars['vir-image-zoom-translate'].value};
                scale: ${cssVars['vir-image-zoom-scale'].value};
            }

            .zoom-out ::slotted(*) {
                cursor: zoom-out;
            }

            .dragging ::slotted(*) {
                cursor: grabbing;
            }
        `;
    },
    render({inputs, state, updateState, host, dispatch, events, cssVars}) {
        const isPageScrolledByTouch =
            !!inputs.isInScrollingPage && state.view.zoom === fittedImageView.zoom;

        function endPress(event: PointerEvent) {
            if (!host.instanceState.pointers[event.pointerId]) {
                return;
            }
            const {center, bounds, naturalWidth, content} = readViewport(event);
            const isClick = event.type === 'pointerup' && !!host.instanceState.pressStart;
            const imageRect = content?.getBoundingClientRect();
            const isOutsideClick =
                isClick &&
                (!imageRect ||
                    event.clientX < imageRect.left ||
                    event.clientX > imageRect.right ||
                    event.clientY < imageRect.top ||
                    event.clientY > imageRect.bottom);
            const clickedView = zoomImageView({
                ...bounds,
                view: host.instanceState.view,
                zoom: event.altKey
                    ? host.instanceState.view.zoom / 2
                    : host.instanceState.view.zoom > 1
                      ? host.instanceState.view.zoom * 2
                      : /** At least the natural size, so the first click shows every pixel. */
                        Math.max(2, naturalWidth / (bounds.imageSize.width || 1)),
                anchor: subtractPoints({
                    point: {
                        x: event.clientX,
                        y: event.clientY,
                    },
                    origin: center,
                }),
            });

            updateState({
                /** Object keys are strings, so a numeric id would never match. */
                pointers: omitObjectKeys(host.instanceState.pointers, [
                    `${event.pointerId}`,
                ]),
                pressStart: undefined,
                view: isClick && !isOutsideClick ? clickedView : host.instanceState.view,
            });

            if (isOutsideClick) {
                dispatch(
                    new events.outsideClicked({
                        detail: undefined,
                    }),
                );
            }
        }

        return html`
            <div
                class=${classMap({
                    viewport: true,
                    'zoom-out': state.isAltPressed,
                    'page-scrolls': isPageScrolledByTouch,
                    dragging: !!getObjectTypedValues(state.pointers).length && !state.pressStart,
                })}
                style=${css`
                    ${cssVars['vir-image-zoom-translate'].name}: ${state.view.x}px ${state.view
                        .y}px;
                    ${cssVars['vir-image-zoom-scale'].name}: ${state.view.zoom};
                `}
                ${listen('touchstart', (event) => {
                    /** Otherwise the browser can take a pinch as a scroll and cancel its pointers. */
                    if (event.touches.length > 1) {
                        event.preventDefault();
                    }
                })}
                ${listen('dragstart', (event) => {
                    /** The browser's own image drag would cancel the pan after its first move. */
                    event.preventDefault();
                })}
                ${listen('pointerdown', (event) => {
                    if (event.pointerType === 'mouse' && event.button !== 0) {
                        return;
                    }
                    readViewport(event).viewport.setPointerCapture(event.pointerId);
                    const point = {
                        x: event.clientX,
                        y: event.clientY,
                    };
                    updateState({
                        pointers: {
                            ...host.instanceState.pointers,
                            [`${event.pointerId}`]: point,
                        },
                        /** A second finger turns the press into a pinch, never a click. */
                        pressStart: getObjectTypedValues(host.instanceState.pointers).length
                            ? undefined
                            : point,
                    });
                })}
                ${listen('pointermove', (event) => {
                    const previous = host.instanceState.pointers[event.pointerId];
                    if (!previous) {
                        return;
                    } else if (event.pointerType === 'mouse' && !event.buttons) {
                        /** No button is held, so this press already ended. */
                        endPress(event);
                        return;
                    }
                    const point = {
                        x: event.clientX,
                        y: event.clientY,
                    };
                    const pointers = {
                        ...host.instanceState.pointers,
                        [`${event.pointerId}`]: point,
                    };
                    const pressStart =
                        host.instanceState.pressStart &&
                        Math.hypot(
                            point.x - host.instanceState.pressStart.x,
                            point.y - host.instanceState.pressStart.y,
                        ) < dragThreshold
                            ? host.instanceState.pressStart
                            : undefined;
                    const {center, bounds} = readViewport(event);
                    const [
                        previousFirst,
                        previousSecond,
                    ] = getObjectTypedValues(host.instanceState.pointers);
                    const [
                        first,
                        second,
                    ] = getObjectTypedValues(pointers);

                    const view =
                        previousFirst && previousSecond && first && second
                            ? panImageView({
                                  ...bounds,
                                  view: zoomImageView({
                                      ...bounds,
                                      view: host.instanceState.view,
                                      zoom:
                                          (host.instanceState.view.zoom *
                                              Math.hypot(first.x - second.x, first.y - second.y)) /
                                          Math.hypot(
                                              previousFirst.x - previousSecond.x,
                                              previousFirst.y - previousSecond.y,
                                          ),
                                      anchor: subtractPoints({
                                          point: findMidpoint([
                                              previousFirst,
                                              previousSecond,
                                          ]),
                                          origin: center,
                                      }),
                                  }),
                                  delta: subtractPoints({
                                      point: findMidpoint([
                                          first,
                                          second,
                                      ]),
                                      origin: findMidpoint([
                                          previousFirst,
                                          previousSecond,
                                      ]),
                                  }),
                              })
                            : pressStart || (event.pointerType === 'touch' && isPageScrolledByTouch)
                              ? host.instanceState.view
                              : panImageView({
                                    ...bounds,
                                    view: host.instanceState.view,
                                    delta: subtractPoints({
                                        point,
                                        origin: previous,
                                    }),
                                });

                    updateState({
                        pointers,
                        pressStart,
                        view,
                    });
                })}
                ${listen('pointerup', endPress)}
                ${listen('pointercancel', endPress)}
                ${listen('wheel', (event) => {
                    const previousView = host.instanceState.view;
                    const isPlainScroll =
                        inputs.isInScrollingPage && !event.ctrlKey && !event.metaKey;
                    if (isPlainScroll && previousView.zoom === fittedImageView.zoom) {
                        return;
                    }
                    const {center, bounds} = readViewport(event);
                    if (isPlainScroll) {
                        const view = panImageView({
                            ...bounds,
                            view: previousView,
                            delta: {
                                x: -event.deltaX,
                                y: -event.deltaY,
                            },
                        });
                        /**
                         * Laptop pad scrolls are rarely perfectly straight, so sideways drift alone must
                         * not keep a vertical scroll from reaching the page.
                         */
                        const mainAxis =
                            Math.abs(event.deltaX) > Math.abs(event.deltaY) ? 'x' : 'y';
                        if (view[mainAxis] !== previousView[mainAxis]) {
                            event.preventDefault();
                            updateState({
                                view,
                            });
                        }
                        return;
                    }
                    event.preventDefault();
                    updateState({
                        view: zoomImageView({
                            ...bounds,
                            view: previousView,
                            /** Pinches on a laptop pad arrive as ctrl+wheel with much smaller deltas. */
                            zoom:
                                previousView.zoom *
                                Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002)),
                            anchor: subtractPoints({
                                point: {
                                    x: event.clientX,
                                    y: event.clientY,
                                },
                                origin: center,
                            }),
                        }),
                    });
                })}
            >
                <slot></slot>
            </div>
        `;
    },
});
