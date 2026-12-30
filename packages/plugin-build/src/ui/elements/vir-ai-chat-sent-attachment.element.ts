import {defineAppElement} from '@agent-storm/core/frontend';
import {asyncProp, classMap, css, defineElementEvent, html, listen, onIntersect} from 'element-vir';
import {tooltip} from 'vira';
import {buildClient} from '../../util/build-client.js';
import {toImageThumbnailUrl} from '../../util/file-drop.js';
import {
    attachmentPreviewLength,
    attachmentThumbnailSize,
    type MessageAttachment,
} from '../../util/message-attachments.js';
import {decodeBase64Text} from '../../util/viewer-document.js';
import {attachmentCardStyles, renderAttachmentCardContent} from './attachment-card.js';

const pendingImageThumbnails = new Map<
    string,
    Readonly<{dataBase64: string; thumbnail: Promise<string>}>
>();

async function loadPreview({path, name, isImage, isPastedText}: Readonly<MessageAttachment>) {
    if (!isImage && !isPastedText) {
        return {
            imageUrl: undefined,
            textPreview: undefined,
        };
    }
    const {dataBase64} = await buildClient.call('readUpload', {
        uploadPath: path,
        isTextPreview: !isImage,
    });
    if (!isImage) {
        return {
            imageUrl: undefined,
            textPreview: decodeBase64Text(dataBase64).slice(0, attachmentPreviewLength),
        };
    }
    async function createThumbnail() {
        const blob = await (
            await fetch(`data:application/octet-stream;base64,${dataBase64}`)
        ).blob();
        return await toImageThumbnailUrl({
            file: new File(
                [
                    blob,
                ],
                name,
            ),
            size: attachmentThumbnailSize,
        });
    }
    const pending = pendingImageThumbnails.get(path);
    const thumbnail =
        pending?.dataBase64 === dataBase64
            ? pending.thumbnail
            : createThumbnail().finally(() => {
                  if (pendingImageThumbnails.get(path)?.thumbnail === thumbnail) {
                      pendingImageThumbnails.delete(path);
                  }
              });
    if (pending?.thumbnail !== thumbnail) {
        pendingImageThumbnails.set(path, {
            dataBase64,
            thumbnail,
        });
    }
    return {
        imageUrl: await thumbnail,
        textPreview: undefined,
    };
}

/**
 * A file attached to a sent message, as the same card the composer showed. Shows only the name when
 * the upload can't be read back, such as after the OS clears its temp folder. Clicking it emits
 * `opened`, which bubbles out of the shadow roots it's placed in.
 */
export const VirAiChatSentAttachment = defineAppElement<{
    attachment: Readonly<MessageAttachment>;
}>()({
    tagName: 'vir-ai-chat-sent-attachment',
    events: {
        opened: defineElementEvent<Readonly<MessageAttachment>>(),
    },
    state() {
        return {
            hasEnteredViewport: false,
            preview: asyncProp({
                updateCallback: loadPreview,
            }),
        };
    },
    styles: css`
        ${attachmentCardStyles}

        :host {
            display: flex;
        }

        .attachment {
            cursor: pointer;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        if (state.hasEnteredViewport) {
            state.preview.update(inputs.attachment);
        }
        const preview = state.preview.isResolved() ? state.preview.value : undefined;

        function open() {
            dispatch(
                new events.opened({
                    detail: inputs.attachment,
                }),
            );
        }

        return html`
            <div
                class=${classMap({
                    attachment: true,
                    image: !!preview?.imageUrl,
                })}
                role="button"
                tabindex="0"
                aria-label="Open ${inputs.attachment.name}"
                ${tooltip(inputs.attachment.name)}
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
                ${renderAttachmentCardContent({
                    name: inputs.attachment.name,
                    tag: inputs.attachment.tag,
                    imageUrl: preview?.imageUrl,
                    textPreview: preview?.textPreview,
                })}
            </div>
        `;
    },
});
