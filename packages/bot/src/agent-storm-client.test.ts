import {assert} from '@augment-vir/assert';
import {wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStandaloneHost} from './agent-storm-client.js';
import {BotAiProvider} from './bot-ai.js';
import {BotAiRunStatus} from './protocol.js';
import {StandaloneQuestion, StandaloneThread} from './standalone-policy.js';

function createHost(question: StandaloneQuestion) {
    return createStandaloneHost({
        cwd: process.cwd(),
        policy: {
            question,
            thread: StandaloneThread.Fail,
        },
        isTerminal: false,
    });
}

const question = {
    question: 'Merge it?',
    options: [
        'Yes',
        'No',
    ],
};

describe(createStandaloneHost.name, () => {
    it('answers questions by its policy', async () => {
        assert.deepEquals(
            await Promise.all(
                [
                    StandaloneQuestion.Ignore,
                    StandaloneQuestion.FirstOption,
                    StandaloneQuestion.Terminal,
                ].map(async (policy) => {
                    return await createHost(policy).askQuestion(question);
                }),
            ),
            [
                undefined,
                'Yes',
                'Yes',
            ],
        );
    });
    it('throws for a question or thread when its policy is Fail', async () => {
        const host = createHost(StandaloneQuestion.Fail);
        await assert.throws(host.askQuestion(question));
        await assert.throws(
            host.startThread({
                prompt: 'Do it.',
                ai: {
                    provider: BotAiProvider.Claude,
                    model: 'claude-haiku-5',
                },
                env: {},
            }),
        );
    });
});

function isProcessAlive(pid: number) {
    /** Signal 0 only checks that the process exists. */
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** Waits up to a few seconds for `pid` to be gone, since a killed process isn't reaped at once. */
async function isProcessGone(pid: number, attemptsLeft = 50): Promise<boolean> {
    if (!isProcessAlive(pid)) {
        return true;
    } else if (!attemptsLeft) {
        return false;
    }
    await wait({
        milliseconds: 100,
    });
    return await isProcessGone(pid, attemptsLeft - 1);
}

/** Runs a fake `claude` that records its pid and then runs `scriptBody`, under a one-second limit. */
async function runFakeClaude(scriptBody: string) {
    const tempDirPath = await mkdtemp(join(tmpdir(), 'agent-storm-bot-timeout-'));
    const pidFilePath = join(tempDirPath, 'pid');
    const fakeCliPath = join(tempDirPath, 'claude');
    try {
        await writeFile(fakeCliPath, `#!/bin/sh\necho $$ > '${pidFilePath}'\n${scriptBody}\n`);
        await chmod(fakeCliPath, 0o755);
        const startedAt = Date.now();
        const status = await createStandaloneHost({
            cwd: tempDirPath,
            policy: {
                question: StandaloneQuestion.Ignore,
                thread: StandaloneThread.Ignore,
            },
            maxAiRunDuration: {
                seconds: 1,
            },
            aiKillGrace: {
                seconds: 1,
            },
        }).runAi({
            execute: {
                prompt: 'Wait.',
            },
            ai: {
                provider: BotAiProvider.Claude,
                model: 'claude-haiku-5',
            },
            env: {
                PATH: `${tempDirPath}:${process.env.PATH}`,
            },
        });
        return {
            status,
            durationMs: Date.now() - startedAt,
            pid: Number(await readFile(pidFilePath, 'utf8')),
        };
    } finally {
        await rm(tempDirPath, {
            recursive: true,
            force: true,
        });
    }
}

describe('standalone AI run limit', () => {
    it('stops an AI CLI that passes the limit', async () => {
        const {status, durationMs, pid} = await runFakeClaude('exec sleep 30');

        assert.strictEquals(status, BotAiRunStatus.TimedOut);
        assert.isBelow(durationMs, 5000);
        assert.isTrue(await isProcessGone(pid));
    });
    it('kills an AI CLI that ignores SIGTERM once the grace passes', async () => {
        const {status, durationMs, pid} = await runFakeClaude("trap '' TERM\nexec sleep 30");

        assert.strictEquals(status, BotAiRunStatus.TimedOut);
        assert.isAbove(durationMs, 1900);
        assert.isBelow(durationMs, 6000);
        assert.isTrue(await isProcessGone(pid));
    });
    it('finishes an AI run that exits on its own', async () => {
        const {status, pid} = await runFakeClaude('exit 0');

        assert.strictEquals(status, BotAiRunStatus.Finished);
        assert.isTrue(await isProcessGone(pid));
    });
});
