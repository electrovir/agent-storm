import {PaneKind, restartPaneEndpoint, sessionListEndpoint} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {extractErrorMessage, HttpStatus} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {client} from './api-client.js';
import {restartFolderPanes, type PaneRestartedEvent} from './restart-folder-panes.js';

describe(restartFolderPanes.name, () => {
    it('reconnects the terminal group when a later restart fails', async () => {
        const folder = '/repo';
        const restartRequests: unknown[] = [];
        const restarted: PaneRestartedEvent[] = [];
        const errors: string[] = [];
        const failureMessage = 'The second terminal could not restart.';
        const originalFetch = client.fetchOverride;
        client.fetchOverride = (_url, request, {path}) => {
            if (path === sessionListEndpoint.path) {
                return Response.json({
                    [PaneKind.Shell]: [
                        'first',
                        'second',
                        'third',
                    ].map((id) => {
                        return {
                            id,
                            name: '',
                        };
                    }),
                });
            }
            assert.strictEquals(path, restartPaneEndpoint.path);
            assert.isString(request.body);
            restartRequests.push(JSON.parse(request.body));
            return restartRequests.length === 2
                ? Response.json(failureMessage, {
                      status: HttpStatus.InternalServerError,
                  })
                : Response.json({
                      ok: true,
                  });
        };

        try {
            await restartFolderPanes({
                folder,
                emitPaneRestarted(detail) {
                    restarted.push(detail);
                },
                onError(error) {
                    errors.push(extractErrorMessage(error));
                },
            });
            assert.deepEquals(
                {
                    restartRequests,
                    restarted,
                    errors,
                },
                {
                    restartRequests: [
                        {
                            folder,
                            kind: PaneKind.Shell,
                            sessionId: 'first',
                        },
                        {
                            folder,
                            kind: PaneKind.Shell,
                            sessionId: 'second',
                        },
                    ],
                    restarted: [
                        {
                            folder,
                            kind: PaneKind.Shell,
                        },
                    ],
                    errors: [`POST ${restartPaneEndpoint.path} failed: "${failureMessage}"`],
                },
            );
        } finally {
            client.fetchOverride = originalFetch;
        }
    });
});
