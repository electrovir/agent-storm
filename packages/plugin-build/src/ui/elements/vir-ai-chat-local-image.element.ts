import {createKeyedSingleFlight} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {type AnyDuration} from 'date-vir';
import {asyncProp, css, defineElementEvent, html, listen, onIntersect} from 'element-vir';
import {viraThemeByKeys} from 'vira';
import {buildClient} from '../../util/build-client.js';
import {type MessageAttachment} from '../../util/message-attachments.js';

/**
 * A streaming message's HTML is rebuilt on every delta, which makes a new element for each of its
 * images, so a load this recent is shown right away instead of read again.
 */
const imageReuseDuration = {
    milliseconds: 30_000,
} as const satisfies AnyDuration;

const recentImages = new Map<string, Readonly<{imageUrl: string; expiresAt: number}>>();
const imageLoads = createKeyedSingleFlight<string, string>();
let imagePruneTimer: ReturnType<typeof globalThis.setTimeout> | undefined;

function isRecentImage({expiresAt}: Readonly<{expiresAt: number}>, now: number) {
    return now < expiresAt && expiresAt <= now + imageReuseDuration.milliseconds;
}

function pruneRecentImages() {
    const now = Date.now();
    let earliestExpiry = Infinity;
    recentImages.forEach((recent, path) => {
        if (isRecentImage(recent, now)) {
            earliestExpiry = Math.min(earliestExpiry, recent.expiresAt);
        } else {
            recentImages.delete(path);
        }
    });
    imagePruneTimer = recentImages.size
        ? globalThis.setTimeout(pruneRecentImages, earliestExpiry - now)
        : undefined;
}

function loadImageUrl(path: string) {
    return imageLoads.run(path, async () => {
        const {mimeType, dataBase64} = await buildClient.call('readImage', {
            imagePath: path,
        });
        const imageUrl = `data:${mimeType};base64,${dataBase64}`;
        recentImages.set(path, {
            imageUrl,
            expiresAt: Date.now() + imageReuseDuration.milliseconds,
        });
        imagePruneTimer ||= globalThis.setTimeout(
            pruneRecentImages,
            imageReuseDuration.milliseconds,
        );
        return imageUrl;
    });
}

/** The attachment a `VirAiChatLocalImage` shows, read from its attributes. */
export function toLocalImageAttachment(element: Readonly<Element>) {
    const path = element.getAttribute('path') || '';
    return {
        path,
        name: element.getAttribute('alt') || path.slice(path.lastIndexOf('/') + 1),
        tag: '',
        isImage: true,
        isPastedText: false,
    };
}

/**
 * An image file on the server's machine, by the absolute path in its `path` attribute, which the
 * browser can't load from a URL. Placed by tag name inside the HTML string that
 * `renderChatMarkdown` produces, so it takes no inputs. `alt` defaults to the path. Clicking it
 * emits `opened`, which bubbles out of the shadow roots it's placed in.
 */
export const VirAiChatLocalImage = defineAppElement()({
    tagName: 'vir-ai-chat-local-image',
    events: {
        opened: defineElementEvent<Readonly<MessageAttachment>>(),
    },
    styles: css`
        :host {
            display: inline-flex;
            max-width: 100%;
            vertical-align: top;
        }

        .image-control {
            max-width: 100%;
            cursor: zoom-in;
        }

        img {
            display: block;
            max-width: 100%;
            max-height: min(32rem, 70dvh);
            border-radius: 8px;
        }

        .message {
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            font-size: 0.875em;
            overflow-wrap: anywhere;
        }
    `,
    state() {
        return {
            hasEnteredViewport: false,
            image: asyncProp({
                updateCallback: loadImageUrl,
            }),
        };
    },
    render({host, state, updateState, dispatch, events}) {
        const path = host.getAttribute('path') || '';
        const alt = host.getAttribute('alt') || '';
        const recent = recentImages.get(path);
        const recentUrl = recent && isRecentImage(recent, Date.now()) ? recent.imageUrl : undefined;
        if (!recentUrl && state.hasEnteredViewport) {
            state.image.update(path);
        }

        const imageUrl = recentUrl || (state.image.isResolved() ? state.image.value : undefined);

        function open() {
            dispatch(
                new events.opened({
                    detail: {
                        ...toLocalImageAttachment(host),
                        fullImageUrl: imageUrl,
                    },
                }),
            );
        }

        return html`
            <span
                class="image-control"
                role="button"
                tabindex="0"
                aria-label=${alt || path}
                ${onIntersect({}, ({allEntries}) => {
                    if (
                        !state.hasEnteredViewport &&
                        allEntries.some(({isIntersecting}) => isIntersecting)
                    ) {
                        updateState({
                            hasEnteredViewport: true,
                        });
                    }
                })}
                ${listen('click', open)}
                ${listen('keydown', (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        open();
                    }
                })}
            >
                ${imageUrl
                    ? html`
                          <img src=${imageUrl} alt=${alt || path} />
                      `
                    : state.image.isError()
                      ? html`
                            <span class="message">Couldn't show the image at ${path}.</span>
                        `
                      : html`
                            <span class="message">Loading image…</span>
                        `}
            </span>
        `;
    },
});
