import {defaultFileIcon, fileIconsByExtension, fileIconsByName} from './file-icon-map.generated.js';

/**
 * URL of the file-type icon for a path, matching what VS Code's Vir Icons theme shows for the same
 * file. Icons are fetched lazily by the browser as rows render, so the whole set costs nothing
 * until a file that uses one appears.
 *
 * Lookup follows VS Code's own order: the full file name first, then progressively shorter
 * extensions. `component.element.ts` prefers an `element.ts` icon over the plain `ts` one, which is
 * what makes framework-specific icons work.
 */
export function toFileIconUrl(path: string): string {
    const fileName = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
    const byName = Object.hasOwn(fileIconsByName, fileName) ? fileIconsByName[fileName] : undefined;
    if (byName) {
        return `/file-icons/${byName}`;
    }

    /** Runs for every rendered row; indexing avoids allocating a segments array per file name. */
    for (
        let dotIndex = fileName.indexOf('.');
        dotIndex !== -1;
        dotIndex = fileName.indexOf('.', dotIndex + 1)
    ) {
        const extension = fileName.slice(dotIndex + 1);
        const byExtension = Object.hasOwn(fileIconsByExtension, extension)
            ? fileIconsByExtension[extension]
            : undefined;
        if (byExtension) {
            return `/file-icons/${byExtension}`;
        }
    }

    return `/file-icons/${defaultFileIcon}`;
}
