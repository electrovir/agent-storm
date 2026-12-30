export const imageData = 'iVBORw0KGgo'.repeat(100);

/** A tool result carrying an image, which Claude Code also copies into `toolUseResult`. */
export function createImageEntry(uuid: string) {
    return {
        type: 'user',
        uuid,
        message: {
            content: [
                {
                    type: 'tool_result',
                    tool_use_id: 'tool',
                    content: [
                        {
                            type: 'image',
                            source: {
                                type: 'base64',
                                media_type: 'image/png',
                                data: imageData,
                            },
                        },
                    ],
                },
            ],
        },
        toolUseResult: {
            type: 'image',
            file: {
                base64: imageData,
                type: 'image/png',
            },
        },
    };
}

/** What {@link createImageEntry} loads as once its image is stripped. */
export function createStrippedImageEntry(uuid: string) {
    return {
        ...createImageEntry(uuid),
        message: {
            content: [
                {
                    type: 'tool_result',
                    tool_use_id: 'tool',
                    content: [
                        {
                            type: 'text',
                            text: '[Image removed from this archived thread to save space.]',
                        },
                    ],
                },
            ],
        },
        toolUseResult: {
            type: 'image',
            file: {
                base64: '',
                type: 'image/png',
            },
        },
    };
}
