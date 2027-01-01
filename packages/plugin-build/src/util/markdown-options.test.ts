import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {micromark} from 'micromark';
import {markdownOptions} from './markdown-options.js';

describe('markdownOptions', () => {
    it('keeps line breaks in a fence right below a tight list item paragraph', () => {
        assert.strictEquals(
            micromark('1. Run:\n   ```\n   one\n   two\n   ```\n2. Done\n', markdownOptions),
            '<ol>\n<li>Run:\n<pre><code>one\ntwo\n</code></pre>\n</li>\n<li>Done</li>\n</ol>\n',
        );
    });
});
