/**
 * The file path a chat link points at, or `undefined` for a link to a URL or to a place in the
 * page. Takes the `href` as written, not resolved against the page. Leaves off a trailing line
 * number, such as `:12` or `#L12`, which agents add to the files they link.
 */
export function readFileLinkPath(href: string) {
    const encodedPath = href.startsWith('file://')
        ? href.slice('file://'.length)
        : /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)
          ? ''
          : href;
    const pathWithLine = encodedPath.split('#')[0] || '';
    try {
        return decodeURIComponent(pathWithLine).replace(/(?::\d+)+$/, '') || undefined;
    } catch {
        return pathWithLine || undefined;
    }
}
