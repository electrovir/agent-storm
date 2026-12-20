import {defineAppElement} from '@agent-storm/core/frontend';
import {type AnyDuration} from 'date-vir';
import {asyncProp, css, defineElementEvent, html, listen} from 'element-vir';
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
const pendingImageLoads = new Map<string, Promise<string>>();
let earliestImageExpiry = Infinity;

function loadImageUrl(path: string) {
    const pending = pendingImageLoads.get(path);
    if (pending) {
        return pending;
    }
    const loading = buildClient
        .call('readImage', {
            imagePath: path,
        })
        .then(({mimeType, dataBase64}) => {
            const imageUrl = `data:${mimeType};base64,${dataBase64}`;
            const now = Date.now();
            if (now >= earliestImageExpiry) {
                earliestImageExpiry = Infinity;
                recentImages.forEach(({expiresAt}, recentPath) => {
                    if (now >= expiresAt) {
                        recentImages.delete(recentPath);
                    } else {
                        earliestImageExpiry = Math.min(earliestImageExpiry, expiresAt);
                    }
                });
            }
            const expiresAt = now + imageReuseDuration.milliseconds;
            recentImages.set(path, {
                imageUrl,
                expiresAt,
            });
            earliestImageExpiry = Math.min(earliestImageExpiry, expiresAt);
            return imageUrl;
        })
        .finally(() => {
            pendingImageLoads.delete(path);
        });
    pendingImageLoads.set(path, loading);
    return loading;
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

        img {
            display: block;
            max-width: 100%;
            max-height: min(32rem, 70dvh);
            border-radius: 8px;
            cursor: zoom-in;
        }

        .message {
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            font-size: 0.875em;
            overflow-wrap: anywhere;
        }
    `,
    state() {
        return {
            image: asyncProp({
                updateCallback: loadImageUrl,
            }),
        };
    },
    render({host, state, dispatch, events}) {
        const path = host.getAttribute('path') || '';
        const alt = host.getAttribute('alt') || '';
        const recent = recentImages.get(path);
        const recentUrl = recent && Date.now() < recent.expiresAt ? recent.imageUrl : undefined;
        if (!recentUrl) {
            state.image.update(path);
        }

        const imageUrl = recentUrl || (state.image.isResolved() ? state.image.value : undefined);

        function open() {
            dispatch(
                new events.opened({
                    detail: toLocalImageAttachment(host),
                }),
            );
        }

        if (imageUrl) {
            return html`
                <img
                    src=${imageUrl}
                    alt=${alt || path}
                    role="button"
                    tabindex="0"
                    ${listen('click', open)}
                    ${listen('keydown', (event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            open();
                        }
                    })}
                />
            `;
        } else if (state.image.isError()) {
            return html`
                <span class="message">Couldn't show the image at ${path}.</span>
            `;
        } else {
            return html`
                <span class="message">Loading image…</span>
            `;
        }
    },
});
