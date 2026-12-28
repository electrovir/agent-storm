/**
 * One memory: a single fact a bot saved for its later runs.
 *
 * @category Main
 */
export type Memory = {
    /** The memory's file name without `.md`: lowercase letters, digits, and dashes. */
    id: string;
    title: string;
    tags: string[];
    body: string;
};

const frontMatterPattern = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/;
const headerLinePattern = /^(\w+):(.*)$/;

/** Collapses newlines, which would end a front matter line early. */
function toOneLine(text: string) {
    return text.replaceAll(/\s+/g, ' ').trim();
}

/**
 * Splits a comma-separated list of tags.
 *
 * @category Internal
 */
export function parseTags(text: string) {
    return text
        .split(',')
        .map((tag) => toOneLine(tag))
        .filter(Boolean);
}

/**
 * A memory's Markdown file: its title and tags as front matter, then its body.
 *
 * @category Internal
 */
export function formatMemoryFile({title, tags, body}: Readonly<Omit<Memory, 'id'>>) {
    return [
        '---',
        `title: ${toOneLine(title)}`,
        `tags: ${tags.flatMap(parseTags).join(', ')}`,
        '---',
        '',
        body.trim(),
        '',
    ].join('\n');
}

/**
 * Reads a memory's Markdown file. Hand edits that break the front matter still give a memory: the
 * whole file becomes its body, titled by its id.
 *
 * @category Internal
 */
export function parseMemoryFile({id, contents}: Readonly<{id: string; contents: string}>): Memory {
    const match = frontMatterPattern.exec(contents.replaceAll('\r\n', '\n'));
    const header = new Map(
        (match?.[1] || '').split('\n').flatMap((line) => {
            const lineMatch = headerLinePattern.exec(line.trim());
            return lineMatch
                ? [
                      [
                          lineMatch[1],
                          lineMatch[2]?.trim() || '',
                      ] as const,
                  ]
                : [];
        }),
    );
    return {
        id,
        title: toOneLine(header.get('title') || '') || id,
        tags: parseTags(header.get('tags') || ''),
        body: (match ? match[2] || '' : contents).trim(),
    };
}
