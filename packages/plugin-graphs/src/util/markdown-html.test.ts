import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {toMarkdownHtml} from './markdown-html.js';

describe(toMarkdownHtml.name, () => {
    it('renders button links as links that open in a new tab', () => {
        assert.strictEquals(
            toMarkdownHtml('[button:primary:Runbook](https://example.com/runbook)'),
            '<p><a target="_blank" rel="noreferrer" href="https://example.com/runbook">Runbook</a></p>',
        );
    });
    it('escapes raw HTML', () => {
        assert.strictEquals(
            toMarkdownHtml('<script>alert(1)</script>'),
            '&lt;script&gt;alert(1)&lt;/script&gt;',
        );
    });
});
