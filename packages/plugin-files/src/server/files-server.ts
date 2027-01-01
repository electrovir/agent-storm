import {definePluginServer} from '@agent-storm/core/server';
import {normalizePath} from 'agent-storm-util';
import {filesApi} from '../files-api.js';
import {
    readFolderFile,
    readTree,
    renameFolderPath,
    searchFolderFiles,
    writeFolderFile,
} from './folder-files.js';

export default definePluginServer({
    api: filesApi,
    start() {
        return {
            calls: {
                async readTree(request) {
                    return await readTree({
                        ...request,
                        folder: normalizePath(request.folder),
                    });
                },
                async readFile(request) {
                    return await readFolderFile({
                        ...request,
                        folder: normalizePath(request.folder),
                    });
                },
                async writeFile(request) {
                    return await writeFolderFile({
                        ...request,
                        folder: normalizePath(request.folder),
                    });
                },
                async renamePath(request) {
                    return await renameFolderPath({
                        ...request,
                        folder: normalizePath(request.folder),
                    });
                },
                async searchFiles(request) {
                    return await searchFolderFiles({
                        ...request,
                        folder: normalizePath(request.folder),
                    });
                },
            },
        };
    },
});
