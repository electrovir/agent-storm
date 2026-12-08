import {css, html} from 'element-vir';
import {viraThemeByKeys} from 'vira';

/** Styles for `renderDiffLines`'s output. */
export const diffLineStyles = css`
    .diff-block {
        white-space: normal;
    }

    .diff-line {
        display: block;
        min-height: 1em;
        white-space: pre-wrap;

        &[data-added] {
            color: ${viraThemeByKeys.green.foreground.body.foreground.value};
        }

        &[data-removed] {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }

        &[data-hunk] {
            color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
        }
    }
`;

/**
 * A unified diff's colored lines and change counts. Put `lines` in a `diff-block` element to hide
 * the template's line breaks between lines.
 */
export function renderDiffLines(diff: string) {
    /** Counting while building the lines avoids a separate filter pass per count over a large diff. */
    let additions = 0;
    let deletions = 0;
    const lines = diff.split('\n').map((line) => {
        const isAdded = line.startsWith('+') && !line.startsWith('+++');
        const isRemoved = line.startsWith('-') && !line.startsWith('---');
        additions += isAdded ? 1 : 0;
        deletions += isRemoved ? 1 : 0;
        /** Bound as text so formatting the template can't add whitespace to the line. */
        return html`
            <span
                class="diff-line"
                ?data-added=${isAdded}
                ?data-removed=${isRemoved}
                ?data-hunk=${line.startsWith('@@')}
                .textContent=${line}
            ></span>
        `;
    });
    return {
        lines,
        additions,
        deletions,
    };
}
