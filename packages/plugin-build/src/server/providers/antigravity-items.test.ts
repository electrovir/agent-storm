import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ApprovalDecision} from '../../build-api.js';
import {
    createAntigravityPermissionOutcome,
    describeAntigravityToolCall,
} from './antigravity-items.js';

describe(describeAntigravityToolCall.name, () => {
    it('trims shared lines without dropping a repeated suffix added by the edit', () => {
        assert.strictEquals(
            describeAntigravityToolCall({
                toolCallId: 'file-edits',
                kind: 'edit',
                status: 'completed',
                content: [
                    {
                        type: 'diff',
                        path: '/fixture/first.txt',
                        oldText: 'header\nprevious\nfooter\n',
                        newText: 'header\nupdated\nfooter\n',
                    },
                    {
                        type: 'diff',
                        path: '/fixture/second.txt',
                        oldText: 'start\nend',
                        newText: 'start\nend\nstart\nend',
                    },
                ],
            }).text,
            '-previous\n+updated\n+start\n+end',
        );
    });
});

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
