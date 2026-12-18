const fenceMarkerPattern = /```|~~~/;

/** A fenced code block and the newline before it, captured so `split` keeps it as its own part. */
const fencedCodeBlockPattern = /((?:^|\n)(?:```|~~~)[\s\S]*?(?:\n(?:```|~~~)|$))/g;

/** Applies `transform` to the parts of `text` outside fenced code blocks. */
export function mapOutsideCodeBlocks(text: string, transform: (part: string) => string) {
    if (!fenceMarkerPattern.test(text)) {
        return transform(text);
    }
    return text
        .split(fencedCodeBlockPattern)
        .map((part, index) => (index % 2 === 1 ? part : transform(part)))
        .join('');
}

const openingFencePattern = /^ {0,3}(`{3,}|~{3,})/;

function countTrailingFenceCharacters(line: string) {
    const fenceCharacter = line.at(-1);
    if (fenceCharacter !== '`' && fenceCharacter !== '~') {
        return 0;
    }
    let fenceStart = line.length - 1;
    while (fenceStart > 0 && line[fenceStart - 1] === fenceCharacter) {
        fenceStart--;
    }
    return line.length - fenceStart;
}

/** Splits a line that ends in a fence of three or more into its text and that fence. */
function matchTrailingFence(line: string) {
    const trimmed = line.trimEnd();
    const fenceLength = countTrailingFenceCharacters(trimmed);
    if (fenceLength < 3) {
        return undefined;
    }
    const leadingText = trimmed.slice(0, trimmed.length - fenceLength).trimEnd();
    return leadingText
        ? {
              leadingText,
              trailingFence: trimmed.slice(-fenceLength),
          }
        : undefined;
}

function isClosingFence({line, fence}: Readonly<{line: string; fence: string}>) {
    const trimmed = line.trim();
    return (
        trimmed.length >= fence.length &&
        trimmed[0] === fence[0] &&
        countTrailingFenceCharacters(trimmed) === trimmed.length
    );
}

/**
 * Moves a code fence typed at the end of a line of text onto its own line, so `Here: ```` opens a
 * code block like the writer meant instead of rendering literal backticks and turning the closing
 * fence into the opener. Only applies when the next fence line is a bare closing fence.
 */
export function splitTrailingFences(text: string) {
    if (!fenceMarkerPattern.test(text)) {
        return text;
    }
    const lines = text.split('\n');
    /**
     * Closure state instead of a reducer keeps this linear for a large pasted message: a reducer
     * would copy the lines array per line.
     */
    let openFence: string | undefined;
    /**
     * The next opening-fence line, kept so each trailing-fence candidate doesn't scan the rest
     * again.
     */
    let nextFenceIndex = 0;
    return lines
        .map((line, index) => {
            if (openFence) {
                if (
                    isClosingFence({
                        line,
                        fence: openFence,
                    })
                ) {
                    openFence = undefined;
                }
                return line;
            }
            const openingFence = line.match(openingFencePattern)?.[1];
            if (openingFence) {
                openFence = openingFence;
                return line;
            }
            const trailing = matchTrailingFence(line);
            if (!trailing || trailing.leadingText.includes(trailing.trailingFence.slice(0, 3))) {
                return line;
            } else if (nextFenceIndex <= index) {
                nextFenceIndex = index + 1;
                while (
                    nextFenceIndex < lines.length &&
                    !openingFencePattern.test(lines[nextFenceIndex] || '')
                ) {
                    nextFenceIndex++;
                }
            }
            if (
                isClosingFence({
                    /** A later fence line that isn't a bare closer opens a block of its own. */
                    line: lines[nextFenceIndex] || '',
                    fence: trailing.trailingFence,
                })
            ) {
                openFence = trailing.trailingFence;
                return `${trailing.leadingText}\n${trailing.trailingFence}`;
            }
            return line;
        })
        .join('\n');
}
