import {extractExtension} from '@augment-vir/common';

/** The file name a long paste is uploaded under. */
export const pastedTextFilename = 'pasted-text.txt';

/** The pixel width and height of an attachment card's image thumbnail. */
export const attachmentThumbnailSize = 224;

/** How many characters of a text attachment its card shows. */
export const attachmentPreviewLength = 1000;

/** An attachment card's short label: "Pasted" for a long paste, else the file's extension. */
export function toAttachmentTag(
    name: string,
    pathParts?: Readonly<{extension: string}> | undefined,
) {
    return name === pastedTextFilename
        ? 'Pasted'
        : (pathParts || extractExtension(name)).extension.slice(1).toUpperCase();
}

const imageExtensions: ReadonlyArray<string> = [
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.webp',
];

/**
 * An absolute path to a file named the way `saveUpload` names uploads: a timestamp, a cuid, then
 * the sanitized original name.
 */
const uploadPathRegExp = /^\/(?:\S*\/)?\d+-[a-z][a-z\d]{23}-([^/\s]+)$/;

/** Whether `path` is a file the composer uploaded, such as an attachment on a sent message. */
export function isUploadPath(path: string) {
    return uploadPathRegExp.test(path);
}

/** A file the composer attached to a sent message. */
export type MessageAttachment = {
    path: string;
    /** The sanitized name the file was uploaded under. */
    name: string;
    /** Short label for a card, such as the file's extension. */
    tag: string;
    isImage: boolean;
    isPastedText: boolean;
    /** The full-size image the user clicked in the timeline. */
    fullImageUrl?: string | undefined;
};

/** Attachments the viewer steps through with the arrow keys, and which of them it shows. */
export type AttachmentGallery = {
    attachments: ReadonlyArray<Readonly<MessageAttachment>>;
    index: number;
};

/** Reads an upload's name and kind back out of its path. */
export function toMessageAttachment(path: string): MessageAttachment {
    const name = path.replace(uploadPathRegExp, '$1');
    const fileExtension = extractExtension(name);
    return {
        path,
        name,
        tag: toAttachmentTag(name, fileExtension),
        isImage: imageExtensions.includes(fileExtension.extension.toLowerCase()),
        isPastedText: name === pastedTextFilename,
    };
}

/**
 * A space also separates upload paths from the text, because the server prefixes a new worktree
 * thread's first message with the open-worktree command, on the same line as an attachment-only
 * message's first path. `findMessageTextEnd` walks back over the same separators; keep them in
 * sync.
 */
const attachmentSeparatorRegExp = /[\n ]/;

function findMessageTextEnd(message: string) {
    /** Walks back from the end instead of splitting, so a large message isn't copied line by line. */
    let textEnd = message.length;
    while (textEnd > 0) {
        let start = textEnd;
        while (start > 0) {
            const character = message.charAt(start - 1);
            if (character === '\n' || character === ' ') {
                break;
            }
            start--;
        }
        if (message[start] !== '/' || !isUploadPath(message.slice(start, textEnd))) {
            break;
        }
        textEnd = start - 1;
    }
    return textEnd;
}

export function stripMessageAttachments(message: string) {
    return message.slice(0, Math.max(0, findMessageTextEnd(message)));
}

/** Splits off the upload paths the composer appends to a message, one per line, after its text. */
export function splitMessageAttachments(message: string) {
    const textEnd = findMessageTextEnd(message);
    return {
        text: message.slice(0, Math.max(0, textEnd)),
        attachments:
            textEnd === message.length
                ? []
                : message
                      .slice(textEnd + 1)
                      .split(attachmentSeparatorRegExp)
                      .map(toMessageAttachment),
    };
}

export function splitQuestionAnswerAttachments(answer: string) {
    const attachments: MessageAttachment[] = [];
    const text = answer.replace(/(?:^|\n)(\/[^\n]*)/g, (line: string, path: string) => {
        if (!isUploadPath(path)) {
            return line;
        }
        attachments.push(toMessageAttachment(path));
        return '';
    });
    return {
        text: text.startsWith('\n') && !answer.startsWith('\n') ? text.slice(1) : text,
        attachments,
    };
}
