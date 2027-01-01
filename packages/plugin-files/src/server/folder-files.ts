// cspell:words avif

import {splitFilePath, type PluginCallRequest} from '@agent-storm/common';
import {changeFromStatusLetter} from '@agent-storm/plugin-diff/src/server/git-diff.js';
import {convertByteSize, extractExtension, type AnyByteSize} from '@augment-vir/common';
import {doesPathContain} from '@augment-vir/node';
import {
    createNulRecordReader,
    gitTimeout,
    hasErrorCode,
    readFolderGitEnv,
    runCommand,
} from 'agent-storm-util';
import {lstat, readdir, readFile, rename, stat, writeFile} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import {
    FileContentKind,
    FileReadStatus,
    FileWriteStatus,
    type FileContents,
    type filesApi,
    type FileTree,
    type FolderEntry,
    type FolderListing,
} from '../files-api.js';
import {joinFolderPath} from '../util/file-tree-rows.js';

/** File contents travel inside one JSON response, so they can't be unbounded. */
const maxFileSize: AnyByteSize = {
    megabytes: 10,
};

/** Big enough for `git ls-files` of a large monorepo, which exceeds Node's default. */
const gitMaxBuffer = 64 * 1024 * 1024;

/** Same heuristic git uses: a text file has no NUL in its first block. */
const binarySniffBytes = 8000;

const maxSearchResults = 200;

/** Folders a search outside git skips, since their contents dwarf the folder's own files. */
const skippedFolderNames = [
    '.git',
    'node_modules',
];

/** Bounds a search outside git, which lists the whole folder for every query. */
const maxListedFiles = 50_000;

/** Raster images the pane shows as pictures. SVG is text, so it opens in the editor. */
const imageMimeTypes: Readonly<Partial<Record<string, string>>> = {
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
};

async function runGit(folder: string, args: ReadonlyArray<string>, stdin?: string | undefined) {
    const result = await runCommand('git', args, {
        cwd: folder,
        env: await readFolderGitEnv(folder),
        maxBuffer: gitMaxBuffer,
        timeout: gitTimeout,
        stdin,
    }).catch(() => undefined);
    return result?.stdout;
}

/**
 * The absolute path of a folder-relative path. Throws for a path that lexically leaves the folder
 * (`..` segments, an absolute path, or a NUL byte), since every path the pane sends came from
 * listing it. Symlinks inside the folder are followed, so a link can still lead outside it.
 */
export function resolveFolderPath({folder, path}: Readonly<{folder: string; path: string}>) {
    const resolved = resolve(folder, path);
    if (
        path.includes('\0') ||
        isAbsolute(path) ||
        !doesPathContain({
            potentialParentPath: folder,
            potentialChildPath: resolved,
            options: {
                allowSelf: true,
            },
        })
    ) {
        throw new Error(`Path is outside the folder: ${path}`);
    }
    return resolved;
}

const entryCollator = new Intl.Collator(undefined, {
    numeric: true,
    sensitivity: 'base',
});

async function readFolderListing({
    folder,
    path,
}: Readonly<{folder: string; path: string}>): Promise<FolderListing> {
    const absolutePath = resolveFolderPath({
        folder,
        path,
    });
    const entries = await readdir(absolutePath, {
        withFileTypes: true,
    }).catch((error: unknown) => {
        if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
            return undefined;
        } else if (hasErrorCode(error, 'EACCES') || hasErrorCode(error, 'EPERM')) {
            return [];
        } else {
            throw error;
        }
    });
    if (!entries) {
        return {
            path,
            isMissing: true,
            entries: [],
        };
    }
    const listed: FolderEntry[] = [];
    const pendingLinks: Promise<void>[] = [];
    entries.forEach((entry) => {
        if (entry.name === '.git') {
            return;
        }
        const listedEntry = {
            name: entry.name,
            isFolder: entry.isDirectory(),
            isIgnored: false,
        };
        const index = listed.push(listedEntry) - 1;
        if (entry.isSymbolicLink()) {
            pendingLinks.push(
                stat(join(absolutePath, entry.name)).then(
                    (target) => {
                        listed[index] = {
                            ...listedEntry,
                            isFolder: target.isDirectory(),
                        };
                    },
                    () => undefined,
                ),
            );
        }
    });
    if (pendingLinks.length) {
        await Promise.all(pendingLinks);
    }
    return {
        path,
        isMissing: false,
        entries: listed.toSorted((first, second) => {
            return first.isFolder === second.isFolder
                ? entryCollator.compare(first.name, second.name)
                : first.isFolder
                  ? -1
                  : 1;
        }),
    };
}

/**
 * Parses `git status --porcelain=v1 -z`, whose paths are relative to the repo root. A rename or
 * copy record is followed by an extra NUL-terminated original path.
 */
export function parseStatusChanges({raw, prefix}: Readonly<{raw: string; prefix: string}>) {
    const readRecord = createNulRecordReader(raw);
    const changes: FileTree['changes'] = [];
    const renameOrCopyLetters = [
        'R',
        'C',
    ];
    for (let record = readRecord(); record != undefined; record = readRecord()) {
        const indexLetter = record.slice(0, 1);
        const worktreeLetter = record.slice(1, 2);
        if (
            renameOrCopyLetters.includes(indexLetter) ||
            renameOrCopyLetters.includes(worktreeLetter)
        ) {
            readRecord();
        }
        if (record.startsWith(prefix, 3)) {
            changes.push({
                path: record.slice(3 + prefix.length),
                change: changeFromStatusLetter(
                    worktreeLetter === ' ' ? indexLetter : worktreeLetter,
                ),
            });
        }
    }
    return changes;
}

async function readChanges(folder: string) {
    const [
        prefix,
        status,
    ] = await Promise.all([
        runGit(folder, [
            'rev-parse',
            '--show-prefix',
        ]),
        runGit(folder, [
            'status',
            '--porcelain=v1',
            '-z',
            '--untracked-files=all',
            '--',
            '.',
        ]),
    ]);
    return prefix == undefined || status == undefined
        ? []
        : parseStatusChanges({
              raw: status,
              prefix: prefix.replace(/\r?\n$/, ''),
          });
}

/** The listed paths that the repo's ignore rules match, relative to `folder`. */
async function readIgnoredPaths({
    folder,
    listings,
}: Readonly<{folder: string; listings: ReadonlyArray<Readonly<FolderListing>>}>) {
    /** Concatenates straight into the stdin string, so no path array is built for every poll. */
    const stdin = listings.reduce((input, {path, entries}) => {
        return entries.reduce((records, {name}) => {
            return `${records}${joinFolderPath({
                parentPath: path,
                name,
            })}\0`;
        }, input);
    }, '');
    /** Checked once per listed entry on every poll, so a large ignored folder stays cheap. */
    const ignoredPaths = new Set<string>();
    if (!stdin) {
        return ignoredPaths;
    }
    const output = await runGit(
        folder,
        [
            'check-ignore',
            '--stdin',
            '-z',
        ],
        stdin,
    );
    if (output) {
        const readRecord = createNulRecordReader(output);
        for (let path = readRecord(); path != undefined; path = readRecord()) {
            ignoredPaths.add(path);
        }
    }
    return ignoredPaths;
}

/** Lists each requested folder, with the git status of everything under the folder. */
export async function readTree({
    folder,
    paths,
}: PluginCallRequest<typeof filesApi, 'readTree'>): Promise<FileTree> {
    const [
        listings,
        changes,
    ] = await Promise.all([
        Promise.all(
            paths.map((path) => {
                return readFolderListing({
                    folder,
                    path,
                });
            }),
        ),
        readChanges(folder),
    ]);
    const ignoredPaths = await readIgnoredPaths({
        folder,
        listings,
    });
    if (!ignoredPaths.size) {
        return {
            folders: listings,
            changes,
        };
    }
    return {
        folders: listings.map((listing) => {
            return {
                ...listing,
                entries: listing.entries.map((entry) => {
                    const isIgnored = ignoredPaths.has(
                        joinFolderPath({
                            parentPath: listing.path,
                            name: entry.name,
                        }),
                    );
                    return isIgnored
                        ? {
                              ...entry,
                              isIgnored,
                          }
                        : entry;
                }),
            };
        }),
        changes,
    };
}

function emptyFile(status: FileReadStatus): FileContents {
    return {
        status,
        kind: FileContentKind.Text,
        modifiedAtMs: 0,
        text: '',
        contentBase64: '',
        mimeType: '',
    };
}

function decodeText(content: Readonly<Buffer>) {
    if (content.subarray(0, binarySniffBytes).includes(0)) {
        return undefined;
    }
    try {
        /** `ignoreBOM` keeps a byte order mark in the text, so saving writes it back. */
        return new TextDecoder('utf-8', {
            fatal: true,
            ignoreBOM: true,
        }).decode(content);
    } catch {
        return undefined;
    }
}

/** Reads one file for the editor, or says why it can't be edited. */
export async function readFolderFile({
    folder,
    path,
    knownModifiedAtMs,
}: PluginCallRequest<typeof filesApi, 'readFile'>): Promise<FileContents> {
    const absolutePath = resolveFolderPath({
        folder,
        path,
    });
    const stats = await stat(absolutePath).catch((error: unknown) => {
        if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
            return undefined;
        }
        throw error;
    });
    if (!stats) {
        return emptyFile(FileReadStatus.NotFound);
    } else if (!stats.isFile()) {
        return emptyFile(FileReadStatus.NotAFile);
    }
    const maxBytes = convertByteSize(maxFileSize, {
        bytes: true,
    }).bytes;
    const modifiedAtMs = Math.floor(stats.mtimeMs);
    if (stats.size > maxBytes) {
        return {
            ...emptyFile(FileReadStatus.TooLarge),
            modifiedAtMs,
        };
    } else if (knownModifiedAtMs && knownModifiedAtMs === modifiedAtMs) {
        return {
            ...emptyFile(FileReadStatus.Unchanged),
            modifiedAtMs,
        };
    }

    const content = await readFile(absolutePath);
    const imageMimeType = imageMimeTypes[extractExtension(path).extension.toLowerCase()];
    if (imageMimeType) {
        return {
            ...emptyFile(FileReadStatus.Loaded),
            kind: FileContentKind.Image,
            modifiedAtMs,
            contentBase64: content.toString('base64'),
            mimeType: imageMimeType,
        };
    }
    const text = decodeText(content);
    return text == undefined
        ? {
              ...emptyFile(FileReadStatus.Binary),
              modifiedAtMs,
          }
        : {
              ...emptyFile(FileReadStatus.Loaded),
              modifiedAtMs,
              text,
          };
}

/**
 * Saves the editor's text, unless the file changed on disk since the editor read it. A file deleted
 * since then is written again.
 */
export async function writeFolderFile({
    folder,
    path,
    text,
    knownModifiedAtMs,
    isOverwrite,
}: PluginCallRequest<typeof filesApi, 'writeFile'>) {
    const absolutePath = resolveFolderPath({
        folder,
        path,
    });
    const before = await stat(absolutePath).catch((error: unknown) => {
        if (hasErrorCode(error, 'ENOENT')) {
            return undefined;
        }
        throw error;
    });
    if (before && !before.isFile()) {
        throw new Error(`Not a file: ${path}`);
    } else if (before && !isOverwrite && Math.floor(before.mtimeMs) !== knownModifiedAtMs) {
        return {
            status: FileWriteStatus.Conflict,
            modifiedAtMs: Math.floor(before.mtimeMs),
        };
    }
    await writeFile(absolutePath, text);
    const after = await stat(absolutePath);
    return {
        status: FileWriteStatus.Saved,
        modifiedAtMs: Math.floor(after.mtimeMs),
    };
}

/**
 * Renames a file or folder within its folder. Throws for a name with a slash, or one another entry
 * already has. A change of case alone is allowed on a case-insensitive disk, where the new name
 * finds the entry itself.
 */
export async function renameFolderPath({
    folder,
    path,
    name,
}: PluginCallRequest<typeof filesApi, 'renamePath'>) {
    if (!path || !name || name === '.' || name === '..' || name.includes('/')) {
        throw new Error(`Invalid name: ${name}`);
    }
    const newPath = joinFolderPath({
        parentPath: splitFilePath(path).folder,
        name,
    });
    const absolutePath = resolveFolderPath({
        folder,
        path,
    });
    const newAbsolutePath = resolveFolderPath({
        folder,
        path: newPath,
    });
    const [
        before,
        existing,
    ] = await Promise.all([
        lstat(absolutePath),
        lstat(newAbsolutePath).catch((error: unknown) => {
            if (hasErrorCode(error, 'ENOENT')) {
                return undefined;
            }
            throw error;
        }),
    ]);
    if (existing && (existing.ino !== before.ino || existing.dev !== before.dev)) {
        throw new Error(`${name} already exists.`);
    }
    await rename(absolutePath, newAbsolutePath);
    return {
        path: newPath,
    };
}

/**
 * Orders matching paths: a file whose own name contains every word first, then shorter paths, since
 * a short path is more likely the one being typed toward.
 */
export function rankSearchMatches({
    paths,
    query,
}: Readonly<{paths: ReadonlyArray<string>; query: string}>) {
    const words = query
        .toLowerCase()
        .split(/\s+/)
        .filter((word) => word);
    if (!words.length) {
        return [];
    }
    const matches: {path: string; isNameMatch: boolean}[] = [];
    paths.forEach((path) => {
        const lowerPath = path.toLowerCase();
        if (words.every((word) => lowerPath.includes(word))) {
            const nameStart = lowerPath.lastIndexOf('/') + 1;
            matches.push({
                path,
                isNameMatch: words.every((word) => lowerPath.includes(word, nameStart)),
            });
        }
    });
    matches.sort((first, second) => {
        return first.isNameMatch === second.isNameMatch
            ? first.path.length - second.path.length ||
                  entryCollator.compare(first.path, second.path)
            : first.isNameMatch
              ? -1
              : 1;
    });
    return matches.map(({path}) => path);
}

/** Lists files breadth-first outside git, skipping `skippedFolderNames` and leaving symlinks alone. */
async function listFolderFiles(folder: string) {
    const paths: string[] = [];
    let folderPaths = [
        '',
    ];
    while (folderPaths.length) {
        const listings = await Promise.all(
            folderPaths.map(async (parentPath) => {
                return {
                    parentPath,
                    entries: await readdir(
                        resolveFolderPath({
                            folder,
                            path: parentPath,
                        }),
                        {
                            withFileTypes: true,
                        },
                    ).catch(() => []),
                };
            }),
        );
        const nextFolderPaths: string[] = [];
        for (const {parentPath, entries} of listings) {
            for (const entry of entries) {
                if (entry.isFile()) {
                    if (paths.length === maxListedFiles) {
                        return {
                            paths,
                            isCapped: true,
                        };
                    }
                    paths.push(
                        joinFolderPath({
                            parentPath,
                            name: entry.name,
                        }),
                    );
                } else if (entry.isDirectory() && !skippedFolderNames.includes(entry.name)) {
                    nextFolderPaths.push(
                        joinFolderPath({
                            parentPath,
                            name: entry.name,
                        }),
                    );
                }
            }
        }
        folderPaths = nextFolderPaths;
    }
    return {
        paths,
        isCapped: false,
    };
}

/** Lists the folder's files with git, so ignored files stay out, or by walking it outside git. */
async function readSearchablePaths(folder: string) {
    const output = await runGit(folder, [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '--deduplicate',
        '-z',
    ]);
    if (output == undefined) {
        return await listFolderFiles(folder);
    }
    const paths: string[] = [];
    const readRecord = createNulRecordReader(output);
    for (let path = readRecord(); path != undefined; path = readRecord()) {
        paths.push(path);
    }
    return {
        paths,
        isCapped: false,
    };
}

export async function searchFolderFiles({
    folder,
    query,
}: PluginCallRequest<typeof filesApi, 'searchFiles'>) {
    const {paths, isCapped} = await readSearchablePaths(folder);
    const matches = rankSearchMatches({
        paths,
        query,
    });
    return {
        paths: matches.slice(0, maxSearchResults),
        isTruncated: isCapped || matches.length > maxSearchResults,
    };
}
