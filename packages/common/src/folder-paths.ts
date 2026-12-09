/** Every folder above a folder-relative path, outermost first: `a/b/c.ts` gives `a`, `a/b`. */
export function toAncestorPaths(path: string) {
    return path
        .split('/')
        .slice(0, -1)
        .map((_segment, index, segments) => segments.slice(0, index + 1).join('/'));
}

export function splitFilePath(path: string) {
    /** Git paths can contain literal `?` and `#` characters in any segment. */
    const lastSlash = path.lastIndexOf('/');
    return {
        name: path.slice(lastSlash + 1),
        folder: path.slice(0, Math.max(lastSlash, 0)),
    };
}
