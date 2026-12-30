import {PaneKind, PaneStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {syncBuiltinESMExports} from 'node:module';
import net, {Socket} from 'node:net';
import {mock} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {encodeControlFrame, type StatusResponse} from './daemon/protocol.js';
import {collectPaneStatuses, getPaneStatusLookup, invalidatePaneStatuses} from './pty.js';

describe(collectPaneStatuses.name, () => {
    it('collapses a folder kind to its highest priority status and lists each session', () => {
        const {paneStatusesByFolder, sessionStatuses} = collectPaneStatuses([
            {
                folder: '/repo',
                kind: PaneKind.Shell,
                sessionId: 'tab-1',
                status: PaneStatus.Idle,
            },
            {
                folder: '/repo',
                kind: PaneKind.Shell,
                sessionId: 'tab-2',
                status: PaneStatus.Busy,
            },
        ]);
        assert.strictEquals(paneStatusesByFolder.get('/repo')?.[PaneKind.Shell], PaneStatus.Busy);
        assert.isLengthExactly(sessionStatuses['/repo'] || [], 2);
    });

    it('counts an entry without a session id toward the folder but not the session list', () => {
        const {paneStatusesByFolder, sessionStatuses} = collectPaneStatuses([
            {
                folder: '/repo',
                kind: PaneKind.Shell,
                status: PaneStatus.Busy,
            },
        ]);
        assert.strictEquals(paneStatusesByFolder.get('/repo')?.[PaneKind.Shell], PaneStatus.Busy);
        assert.isUndefined(sessionStatuses['/repo']);
    });

    it('keeps a session with no process without reporting its folder as live', () => {
        const sessionWithoutProcess = {
            kind: PaneKind.Shell,
            sessionId: 'saved-tab',
            status: PaneStatus.None,
        };
        const {paneStatusesByFolder, sessionStatuses, livePaneFolders} = collectPaneStatuses([
            {
                folder: '/saved-checkout',
                ...sessionWithoutProcess,
            },
        ]);
        assert.deepEquals(
            {
                folderStatus: paneStatusesByFolder.get('/saved-checkout'),
                isLive: livePaneFolders.has('/saved-checkout'),
                sessions: sessionStatuses['/saved-checkout'],
            },
            {
                folderStatus: undefined,
                isLive: false,
                sessions: [sessionWithoutProcess],
            },
        );
    });

    it('indexes folders with live panes from each daemon snapshot', () => {
        const exitedPane = {
            folder: '/exited',
            kind: PaneKind.Shell,
            sessionId: 'exited',
            status: PaneStatus.Exited,
        };
        const {livePaneFolders} = collectPaneStatuses([
            exitedPane,
            {
                folder: '/legacy',
                kind: PaneKind.Shell,
                status: PaneStatus.Stalled,
            },
            {
                folder: '/repo',
                kind: PaneKind.Shell,
                sessionId: 'live',
                status: PaneStatus.Idle,
            },
            {
                ...exitedPane,
                folder: '/repo',
            },
        ]);
        assert.deepEquals(
            [...livePaneFolders],
            [
                '/legacy',
                '/repo',
            ],
        );
        assert.isEmpty(collectPaneStatuses([exitedPane]).livePaneFolders);
    });
});

describe('pane status cache', () => {
    it('refreshes when the cache expires after the wall clock goes backward', async () => {
        const folder = '/repo';
        let wallTime = 100_000;
        let elapsedTime = 0;
        const wallClock = mock.method(Date, 'now', () => wallTime);
        const elapsedClock = mock.method(performance, 'now', () => elapsedTime);
        const connect = mock.method(net, 'createConnection', () => {
            const socket = new Socket();
            const status = connect.mock.callCount() ? PaneStatus.Idle : PaneStatus.Busy;
            const reply: StatusResponse = {
                ok: true,
                protocolVersion: 4,
                panes: [
                    {
                        folder,
                        kind: PaneKind.Shell,
                        sessionId: 'tab-1',
                        status,
                    },
                ],
            };
            mock.method(socket, 'write', () => {
                queueMicrotask(() => socket.emit('data', encodeControlFrame(reply)));
                return true;
            });
            queueMicrotask(() => socket.emit('connect'));
            return socket;
        });
        syncBuiltinESMExports();
        invalidatePaneStatuses();
        try {
            const lookup = await getPaneStatusLookup();
            assert.strictEquals(lookup.readPanes(folder)[PaneKind.Shell], PaneStatus.Busy);
            wallTime = 40_000;
            elapsedTime = 501;
            await getPaneStatusLookup();
            await setImmediate();
            assert.strictEquals(connect.mock.callCount(), 2);
            assert.strictEquals(lookup.readPanes(folder)[PaneKind.Shell], PaneStatus.Idle);
        } finally {
            invalidatePaneStatuses();
            connect.mock.restore();
            syncBuiltinESMExports();
            wallClock.mock.restore();
            elapsedClock.mock.restore();
        }
    });
});
