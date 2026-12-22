import {assert} from '@augment-vir/assert';
import {removeDuplicates} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    findBotCandidates,
    needsDailyUpdate,
    parseBotRemote,
    restoreInstallation,
} from './bot-installation.js';
import {botInstallationShape} from './bots-storage.js';

describe(findBotCandidates.name, () => {
    it('offers discovered bots once before the clone has been checked', () => {
        assert.deepEquals(
            findBotCandidates({
                discovered: [
                    'new',
                    'new',
                ],
            }),
            [
                {
                    name: 'new',
                    error: undefined,
                },
            ],
        );
    });

    it('hides unavailable bots but flags bots missing from the default branch', () => {
        const candidates = findBotCandidates({
            discovered: [
                'available',
                'filtered',
                'missing',
            ],
            listed: [
                'available',
                'from-update',
            ],
            configured: [
                'available',
                'filtered',
                'from-update',
            ],
        });
        assert.deepEquals(
            candidates.map(({name, error}) => {
                return [
                    name,
                    !!error,
                ];
            }),
            [
                [
                    'available',
                    false,
                ],
                [
                    'from-update',
                    false,
                ],
                [
                    'missing',
                    true,
                ],
            ],
        );
    });

    it('trusts an empty list when the configured names are unknown', () => {
        assert.deepEquals(
            findBotCandidates({
                discovered: ['filtered'],
                listed: [],
            }),
            [],
        );
    });
});

describe(needsDailyUpdate.name, () => {
    it('waits a full day after an attempt and respects opting out', () => {
        const installation = {
            ...botInstallationShape.default,
            isAutoUpdateEnabled: true,
            lastAttemptAt: Date.UTC(2026, 0, 1, 12),
        };
        const nextDay = Date.UTC(2026, 0, 2, 12);
        assert.isFalse(needsDailyUpdate(installation, nextDay - 1));
        assert.isTrue(needsDailyUpdate(installation, nextDay));
        assert.isFalse(
            needsDailyUpdate(
                {
                    ...installation,
                    isAutoUpdateEnabled: false,
                },
                nextDay,
            ),
        );
    });
});

describe(parseBotRemote.name, () => {
    it('groups the same origin across transports and checkout names', () => {
        const remote = parseBotRemote({
            origin: 'git@example.org:team/app.git',
            folder: '/copies/one',
        });
        assert.strictEquals(remote.name, 'app');
        assert.deepEquals(
            parseBotRemote({
                origin: 'https://example.org/team/app/',
                folder: '/copies/two',
            }),
            remote,
        );
    });

    it('keeps forks and different hosts separate', () => {
        const keys = [
            'https://example.org/one/app.git',
            'https://example.org/two/app.git',
            'ssh://git@example.net/one/app.git',
        ].map((origin) => {
            return parseBotRemote({
                folder: '/example',
                origin,
            }).key;
        });
        assert.isLengthExactly(removeDuplicates(keys), 3);
    });
});

describe(restoreInstallation.name, () => {
    const failed = {
        ...botInstallationShape.default,
        installed: [],
        dismissed: ['other'],
        lastAttemptAt: Date.UTC(2026, 0, 1),
        setupError: 'Setup failed.',
    };

    it('offers a failed first install again without forgetting dismissals', () => {
        assert.deepEquals(restoreInstallation(failed), {
            ...failed,
            lastAttemptAt: 0,
            setupError: undefined,
        });
    });

    it('keeps a failed update blocked until setup succeeds', () => {
        const update = {
            ...failed,
            installed: ['active'],
            isAutoUpdateEnabled: true,
        };
        assert.deepEquals(restoreInstallation(update), update);
    });
});
