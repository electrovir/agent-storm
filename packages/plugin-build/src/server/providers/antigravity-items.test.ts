import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ApprovalDecision} from '../../build-api.js';
import {createAntigravityPermissionOutcome} from './antigravity-items.js';

const allOptions = [
    {
        optionId: 'always-yes',
        kind: 'allow_always',
    },
    {
        optionId: 'once-yes',
        kind: 'allow_once',
    },
    {
        optionId: 'always-no',
        kind: 'reject_always',
    },
    {
        optionId: 'once-no',
        kind: 'reject_once',
    },
];

describe(createAntigravityPermissionOutcome.name, () => {
    it('approves once, and always for the session', () => {
        assert.deepEquals(
            [
                ApprovalDecision.Approve,
                ApprovalDecision.ApproveForSession,
            ].map((decision) => {
                return createAntigravityPermissionOutcome({
                    options: allOptions,
                    decision,
                }).outcome.optionId;
            }),
            [
                'once-yes',
                'always-yes',
            ],
        );
    });

    it('declines with reject_once before reject_always', () => {
        assert.deepEquals(
            createAntigravityPermissionOutcome({
                options: allOptions,
                decision: ApprovalDecision.Decline,
            }),
            {
                outcome: {
                    outcome: 'selected',
                    optionId: 'once-no',
                },
            },
        );
        assert.deepEquals(
            createAntigravityPermissionOutcome({
                options: allOptions.filter(({kind}) => kind !== 'reject_once'),
                decision: ApprovalDecision.Decline,
            }),
            {
                outcome: {
                    outcome: 'selected',
                    optionId: 'always-no',
                },
            },
        );
    });

    it('cancels a decline when only allow options exist', () => {
        assert.deepEquals(
            createAntigravityPermissionOutcome({
                options: allOptions.filter(({kind}) => kind.startsWith('allow')),
                decision: ApprovalDecision.Decline,
            }),
            {
                outcome: {
                    outcome: 'cancelled',
                },
            },
        );
    });
});
