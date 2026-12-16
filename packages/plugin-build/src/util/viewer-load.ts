import {ViewerFileStatus, ViewerFileType} from '@agent-storm/common';
import {buildUrl} from 'url-vir';
import {buildClient} from './build-client.js';
import {
    buildMarkdownDocument,
    buildTableDocument,
    decodeBase64Bytes,
    decodeBase64Text,
} from './viewer-document.js';

/** A file the server sent, prepared for the pane to show. */
export type ViewerFile = Readonly<{
    fileType: ViewerFileType;
    resolvedPath: string;
    modifiedAtMs: number;
    /** The HTML document of a Markdown, CSV, or TSV file. Empty otherwise. */
    srcdoc: string;
    /** Where an HTML file's frame loads it from. Empty otherwise. */
    pageUrl: string;
    /** An object URL of an image file, which the pane revokes. Empty otherwise. */
    imageUrl: string;
    /** The file's bytes, for the system share sheet. */
    shareFile: File;
}>;

const contentBuilders: Readonly<
    Record<
        ViewerFileType,
        (params: Readonly<{contentBase64: string; shareFile: File}>) => {
            srcdoc: string;
            imageUrl: string;
        }
    >
> = {
    [ViewerFileType.Html]() {
        return {
            srcdoc: '',
            imageUrl: '',
        };
    },
    [ViewerFileType.Markdown]({contentBase64}) {
        return {
            srcdoc: buildMarkdownDocument(decodeBase64Text(contentBase64)),
            imageUrl: '',
        };
    },
    [ViewerFileType.Csv]({contentBase64}) {
        return {
            srcdoc: buildTableDocument({
                text: decodeBase64Text(contentBase64),
                fileType: ViewerFileType.Csv,
            }),
            imageUrl: '',
        };
    },
    [ViewerFileType.Tsv]({contentBase64}) {
        return {
            srcdoc: buildTableDocument({
                text: decodeBase64Text(contentBase64),
                fileType: ViewerFileType.Tsv,
            }),
            imageUrl: '',
        };
    },
    [ViewerFileType.Image]({shareFile}) {
        return {
            srcdoc: '',
            imageUrl: URL.createObjectURL(shareFile),
        };
    },
};

/** What the pane says for each status that has no file to show. */
export const viewerStatusMessages: Readonly<Record<ViewerFileStatus, string | undefined>> = {
    [ViewerFileStatus.Loaded]: undefined,
    [ViewerFileStatus.Unchanged]: undefined,
    [ViewerFileStatus.NotFound]: 'No file exists at this path.',
    [ViewerFileStatus.NotAFile]: 'This path is not a file.',
    [ViewerFileStatus.UnsupportedType]:
        'Only HTML, Markdown, CSV, TSV, and image files can be shown.',
    [ViewerFileStatus.TooLarge]: 'This file is too large to show.',
};

/**
 * Asks the server for a file. With `knownModifiedAtMs` set, an unchanged file answers `Unchanged`
 * and sends no content. `file` is only set for `Loaded`.
 */
export async function loadViewerFile({
    folder,
    path,
    knownModifiedAtMs,
}: Readonly<{folder: string; path: string; knownModifiedAtMs: number}>) {
    const response = await buildClient.call('readViewerFile', {
        folder,
        path,
        knownModifiedAtMs,
    });
    const shareFile =
        response.status === ViewerFileStatus.Loaded
            ? new File(
                  [
                      decodeBase64Bytes(response.contentBase64),
                  ],
                  response.fileName,
                  {
                      type: response.mimeType,
                  },
              )
            : undefined;
    const file: ViewerFile | undefined =
        shareFile && response.fileType
            ? {
                  fileType: response.fileType,
                  resolvedPath: response.resolvedPath,
                  modifiedAtMs: response.modifiedAtMs,
                  /**
                   * A new URL each load makes the frame reload, and revalidate the files it links,
                   * even when the page's own path is unchanged.
                   */
                  pageUrl:
                      response.pageUrl &&
                      buildUrl(response.pageUrl, {
                          search: {
                              loadedAt: Date.now(),
                          },
                      }).href,
                  shareFile,
                  ...contentBuilders[response.fileType]({
                      contentBase64: response.contentBase64,
                      shareFile,
                  }),
              }
            : undefined;
    return {
        status: response.status,
        file,
        fileManagerName: response.fileManagerName,
    };
}
