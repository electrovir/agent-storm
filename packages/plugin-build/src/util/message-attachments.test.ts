import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    splitMessageAttachments,
    splitQuestionAnswerAttachments,
    toMessageAttachment,
} from './message-attachments.js';

const uploadsDir = '/var/folders/xy/T/agent-storm-plugins/build';

describe(splitMessageAttachments.name, () => {
    it('splits trailing upload paths off the text', () => {
        assert.deepEquals(
            splitMessageAttachments(
                [
                    'look at these',
                    `${uploadsDir}/1763500000000-a12345678901234567890123-screen_shot.PNG`,
                    `${uploadsDir}/1763500000001-b12345678901234567890123-pasted-text.txt`,
                ].join('\n'),
            ),
            {
                text: 'look at these',
                attachments: [
                    {
                        path: `${uploadsDir}/1763500000000-a12345678901234567890123-screen_shot.PNG`,
                        name: 'screen_shot.PNG',
                        tag: 'PNG',
                        isImage: true,
                        isPastedText: false,
                    },
                    {
                        path: `${uploadsDir}/1763500000001-b12345678901234567890123-pasted-text.txt`,
                        name: 'pasted-text.txt',
                        tag: 'Pasted',
                        isImage: false,
                        isPastedText: true,
                    },
                ],
            },
        );
    });
    it('splits an upload path off the open-worktree command on its line', () => {
        const upload = `${uploadsDir}/1763500000000-a12345678901234567890123-pasted-text.txt`;

        assert.deepEquals(
            splitMessageAttachments(`/agent-storm:open-worktree ${upload}\n${upload}`),
            {
                text: '/agent-storm:open-worktree',
                attachments: [
                    upload,
                    upload,
                ].map(toMessageAttachment),
            },
        );
    });
    it('leaves paths that are not uploads or not at the end in the text', () => {
        const text = [
            `${uploadsDir}/1763500000000-a12345678901234567890123-a.png`,
            'then',
            '/repos/app/src/index.ts',
        ].join('\n');

        assert.deepEquals(splitMessageAttachments(text), {
            text,
            attachments: [],
        });
    });

    it('keeps an upload path after a tab in the text when peeling off later attachments', () => {
        const upload = `${uploadsDir}/1763500000000-a12345678901234567890123-a.png`;
        const text = `keep\t${upload}`;

        assert.deepEquals(splitMessageAttachments(`${text} ${upload}`), {
            text,
            attachments: [
                toMessageAttachment(upload),
            ],
        });
    });

    it('keeps the line breaks and upload paths inside the message text', () => {
        const upload = `${uploadsDir}/1763500000000-a12345678901234567890123-a.png`;
        const text = `\n${upload}\n\nKeep this line.\n`;

        assert.deepEquals(
            [
                `${text}\n${upload}`,
                upload,
                `\n${upload}`,
            ].map((message) => {
                const parsed = splitMessageAttachments(message);
                return {
                    text: parsed.text,
                    paths: parsed.attachments.map(({path}) => path),
                };
            }),
            [
                {
                    text,
                    paths: [upload],
                },
                {
                    text: '',
                    paths: [upload],
                },
                {
                    text: '',
                    paths: [upload],
                },
            ],
        );
    });
});

describe(splitQuestionAnswerAttachments.name, () => {
    const image = `${uploadsDir}/1763500000000-a12345678901234567890123-a.png`;
    const paste = `${uploadsDir}/1763500000001-b12345678901234567890123-pasted-text.txt`;

    it('collects uploads between answers and preserves the other lines', () => {
        const inlinePath = `See ${image} for the original.`;
        const checkoutPath = '/repos/app/src/index.ts';
        assert.deepEquals(
            splitQuestionAnswerAttachments(
                [
                    image,
                    '',
                    inlinePath,
                    paste,
                    checkoutPath,
                    image,
                ].join('\n'),
            ),
            {
                text: `\n${inlinePath}\n${checkoutPath}`,
                attachments: [
                    image,
                    paste,
                    image,
                ].map(toMessageAttachment),
            },
        );
    });

    it('leaves no text for an answer containing only uploads', () => {
        assert.deepEquals(splitQuestionAnswerAttachments(`${image}\n${paste}`), {
            text: '',
            attachments: [
                image,
                paste,
            ].map(toMessageAttachment),
        });
    });
});
