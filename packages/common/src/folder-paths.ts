/** Every folder above a folder-relative path, outermost first: `a/b/c.ts` gives `a`, `a/b`. */
export function toAncestorPaths(path: string) {
    return path
        .split('/')
        .slice(0, -1)
        .map((_segment, index, segments) => segments.slice(0, index + 1).join('/'));
}
