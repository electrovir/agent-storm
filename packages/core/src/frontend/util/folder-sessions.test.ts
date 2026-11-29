import {
    type FolderSessions,
    PaneKind,
    sessionCreateEndpoint,
    sessionListEndpoint,
} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {client} from './api-client.js';
import {createFolderSessions} from './folder-sessions.js';

describe(createFolderSessions.name, () => {
    it('keeps a newly created tab when an earlier reload finishes late', async () => {
        const initialSessions: FolderSessions = {
            [PaneKind.Shell]: [
                {
                    id: 'original',
                    name: 'Original tab',
                },
            ],
        };
        const updatedSessions: FolderSessions = {
            ...initialSessions,
            [PaneKind.Shell]: [
                ...initialSessions[PaneKind.Shell],
                {
                    id: 'created',
                    name: '',
                },
            ],
        };
        const originalFetch = client.fetchOverride;
        client.fetchOverride = () => Response.json(initialSessions);
        const folderSessions = createFolderSessions({
            folder: '/repo',
        });
        try {
            await folderSessions.reload();
            const staleResponse = new DeferredPromise<Response>();
            client.fetchOverride = (_url, _request, endpoint) => {
                if (endpoint.path === sessionListEndpoint.path) {
                    return staleResponse.promise;
                }
                assert.strictEquals(endpoint.path, sessionCreateEndpoint.path);
                return Response.json(updatedSessions);
            };
            const reload = folderSessions.reload();
            const created = await folderSessions.create(PaneKind.Shell);
            staleResponse.resolve(Response.json(initialSessions));
            await reload;

            assert.deepEquals(
                {
                    created,
                    displayed: folderSessions.value.sessions,
                },
                {
                    created: updatedSessions,
                    displayed: updatedSessions,
                },
            );
        } finally {
            folderSessions.destroy();
            client.fetchOverride = originalFetch;
        }
    });
});
