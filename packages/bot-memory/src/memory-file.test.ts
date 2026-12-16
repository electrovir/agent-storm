import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {formatMemoryFile, parseMemoryFile} from './memory-file.js';

describe(formatMemoryFile.name, () => {
    it('round-trips through parseMemoryFile with newlines and commas flattened', () => {
        assert.deepEquals(
            parseMemoryFile({
                id: 'deploys',
                contents: formatMemoryFile({
                    title: 'How\ndeploys work',
                    tags: [
                        'infra, ci',
                        ' ',
                    ],
                    body: '\nRun `npm run deploy`.\n\n- Needs a token.\n',
                }),
            }),
            {
                id: 'deploys',
                title: 'How deploys work',
                tags: [
                    'infra',
                    'ci',
                ],
                body: 'Run `npm run deploy`.\n\n- Needs a token.',
            },
        );
    });
});

describe(parseMemoryFile.name, () => {
    it('reads a hand-written file without front matter as all body', () => {
        assert.deepEquals(
            parseMemoryFile({
                id: 'notes',
                contents: 'Just some notes.\r\n',
            }),
            {
                id: 'notes',
                title: 'notes',
                tags: [],
                body: 'Just some notes.',
            },
        );
    });
    it('skips front matter lines it does not understand', () => {
        assert.deepEquals(
            parseMemoryFile({
                id: 'odd',
                contents: '---\nnot a header\ntitle:\n---',
            }),
            {
                id: 'odd',
                title: 'odd',
                tags: [],
                body: '',
            },
        );
    });
});
