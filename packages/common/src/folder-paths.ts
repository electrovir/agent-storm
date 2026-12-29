/** Every folder above a folder-relative path, outermost first: `a/b/c.ts` gives `a`, `a/b`. */
export function toAncestorPaths(path: string) {
    const ancestors: string[] = [];
    let slash = path.indexOf('/');
    while (slash !== -1) {
        ancestors.push(path.slice(0, slash));
        slash = path.indexOf('/', slash + 1);
    }
    return ancestors;
}

export function splitFilePath(path: string) {
    /** Git paths can contain literal `?` and `#` characters in any segment. */
    const lastSlash = path.lastIndexOf('/');
    return {
        name: path.slice(lastSlash + 1),
        folder: path.slice(0, Math.max(lastSlash, 0)),
    };
}

/**
 * The repo of the nearest folder at or above `path` that `findFolderRepoPath` knows. Undefined when
 * none of them is known. `path` must be absolute and normalized. Written without `node:path` so the
 * frontend can import it.
 */
export function findContainingRepoPath({
    path,
    findFolderRepoPath,
}: Readonly<{
    path: string;
    findFolderRepoPath: (folder: string) => string | undefined;
}>): string | undefined {
    const repoPath = findFolderRepoPath(path);
    /** Windows paths separate with `\`. */
    const lastSeparator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    const parent = path.slice(0, lastSeparator);
    /** A root keeps its separator: `/`, or a Windows drive's `C:\`. */
    const parentPath = /^(?:[A-Za-z]:)?$/.test(parent) ? path.slice(0, lastSeparator + 1) : parent;
    /** Recursion is why the return type is annotated. */
    return repoPath || lastSeparator === -1 || parentPath === path
        ? repoPath
        : findContainingRepoPath({
              path: parentPath,
              findFolderRepoPath,
          });
}
