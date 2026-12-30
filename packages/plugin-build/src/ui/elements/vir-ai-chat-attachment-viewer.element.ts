import {defineAppElement, VirImageZoom} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {asyncProp, css, defineElementEvent, html, listen, nothing, onDomCreated} from 'element-vir';
import {createSizedIcon, LucideXIcon, ViraButton, ViraColorVariant, viraThemeByKeys} from 'vira';
import {buildClient} from '../../util/build-client.js';
import {type AttachmentGallery, type MessageAttachment} from '../../util/message-attachments.js';

const closeIcon = createSizedIcon(LucideXIcon, 16);

function loadContent({path, isImage, fullImageUrl}: Readonly<MessageAttachment>) {
    if (fullImageUrl) {
        return {
            imageUrl: fullImageUrl,
            text: undefined,
        };
    } else if (isImage) {
        /** `readUpload` only reads uploads, and an image can also be one a chat message shows. */
        return buildClient
            .call('readImage', {
                imagePath: path,
            })
            .then(({mimeType, dataBase64}) => {
                return {
                    imageUrl: `data:${mimeType};base64,${dataBase64}`,
                    text: undefined,
                };
            });
    } else {
        return buildClient
            .call('readUpload', {
                uploadPath: path,
            })
            .then(async ({dataBase64}) => {
                const text = await (await fetch(`data:text/plain;base64,${dataBase64}`)).text();
                return {
                    imageUrl: undefined,
                    /** A NUL character marks a binary file, which has no readable text. */
                    text: text.includes('\0') ? undefined : text,
                };
            });
    }
}

/**
 * One of a gallery's attachments at full size, or its full text, filling its nearest positioned
 * ancestor. The left and right arrow keys emit `navigated` with the previous or next index. Escape
 * or the close button (or a click outside an image) emits `closed`.
 */
export const VirAiChatAttachmentViewer = defineAppElement<{
    gallery: Readonly<AttachmentGallery>;
}>()({
    tagName: 'vir-ai-chat-attachment-viewer',
    events: {
        closed: defineElementEvent<void>(),
        navigated: defineElementEvent<number>(),
    },
    state() {
        return {
            content: asyncProp<
                Awaited<ReturnType<typeof loadContent>>,
                Readonly<MessageAttachment>
            >({
                updateCallback: loadContent,
            }),
        };
    },
    styles: css`
        :host {
            position: absolute;
            inset: 0;
            z-index: 50;
            display: flex;
        }

        .viewer {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-width: 0;
            min-height: 0;
            background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
            outline: none;
        }

        header {
            display: flex;
            align-items: center;
            flex-shrink: 0;
            gap: 12px;
            height: 52px;
            box-sizing: border-box;
            padding: 0 12px;
            border-bottom: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};

            & h2 {
                flex-grow: 1;
                min-width: 0;
                margin: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                font-size: 14px;
            }
        }

        .body {
            position: relative;
            display: flex;
            flex-grow: 1;
            min-height: 0;
            box-sizing: border-box;
            padding: 16px;
            overflow: auto;
        }

        ${VirImageZoom} {
            position: absolute;
            inset: 0;
        }

        pre {
            margin: 0;
            white-space: pre-wrap;
            overflow-wrap: anywhere;
            font-size: 12px;
        }

        .message {
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }
    `,
    render({inputs, state, dispatch, events}) {
        const attachment = assertWrap.isDefined(inputs.gallery.attachments[inputs.gallery.index]);
        state.content.update(attachment);

        function close() {
            dispatch(
                new events.closed({
                    detail: undefined,
                }),
            );
        }

        function navigate(index: number) {
            if (index >= 0 && index < inputs.gallery.attachments.length) {
                dispatch(
                    new events.navigated({
                        detail: index,
                    }),
                );
            }
        }

        function renderBody() {
            if (state.content.isError()) {
                return html`
                    <span class="message">Couldn't read this file.</span>
                `;
            } else if (!state.content.isResolved()) {
                return html`
                    <span class="message">Loading…</span>
                `;
            } else if (state.content.value.imageUrl) {
                return html`
                    <${VirImageZoom.assign({})}
                        ${listen(VirImageZoom.events.outsideClicked, close)}
                    >
                        <img src=${state.content.value.imageUrl} alt=${attachment.name} />
                    </${VirImageZoom}>
                `;
            } else if (state.content.value.text == undefined) {
                return html`
                    <span class="message">No preview for this file.</span>
                `;
            } else {
                return html`
                    <pre>${state.content.value.text}</pre>
                `;
            }
        }

        return html`
            <div
                class="viewer"
                tabindex="-1"
                ${onDomCreated((element) => {
                    if (element instanceof HTMLElement) {
                        element.focus();
                    }
                })}
                ${listen('keydown', (event) => {
                    if (event.key === 'Escape') {
                        event.preventDefault();
                        close();
                    } else if (event.key === 'ArrowLeft') {
                        event.preventDefault();
                        navigate(inputs.gallery.index - 1);
                    } else if (event.key === 'ArrowRight') {
                        event.preventDefault();
                        navigate(inputs.gallery.index + 1);
                    }
                })}
            >
                <header>
                    <h2>${attachment.name}</h2>
                    ${inputs.gallery.attachments.length > 1
                        ? html`
                              <span class="message">
                                  ${inputs.gallery.index + 1} / ${inputs.gallery.attachments.length}
                              </span>
                          `
                        : nothing}
                    <${ViraButton.assign({
                        icon: closeIcon,
                        color: ViraColorVariant.Neutral,
                    })}
                        aria-label="Close"
                        ${listen('click', close)}
                    ></${ViraButton}>
                </header>
                <div class="body">${renderBody()}</div>
            </div>
        `;
    },
});
