import {PaneKind, PaneStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {collectPaneStatuses} from './pty.js';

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
});
