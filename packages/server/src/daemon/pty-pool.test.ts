import {PaneKind} from '@agent-storm/common';
import {assert, waitUntil} from '@augment-vir/assert';
import {wait} from '@augment-vir/common';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {describe, it} from '@augment-vir/test';
import {type AnyDuration} from 'date-vir';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
    attachPane,
    killFolderPanes,
    killPaneSession,
    listAllPaneStatuses,
    livePtyCount,
    restartPane,
    writeToPane,
} from './pty-pool.js';

/**
 * What a terminal sends for Enter. PowerShell on Windows runs a typed line only on `\r`; a Unix pty
 * turns it into the `\n` its shell reads.
 */
const enterKey = '\r';

type PaneTestCommands = {
    printLine: (text: string) => string;
    waitForever: string;
};

const unixPaneTestCommands: PaneTestCommands = {
    printLine(text) {
        const escapedText = text.replaceAll('\x1b', String.raw`\033`);
        return String.raw`printf '%b\n' '${escapedText}'`;
    },
    waitForever: 'while true; do sleep 1; done',
};

/** Pane commands in the shell each OS's panes run in. */
const paneTestCommands = (
    {
        [OperatingSystem.Mac]: unixPaneTestCommands,
        [OperatingSystem.Linux]: unixPaneTestCommands,
        [OperatingSystem.Windows]: {
            printLine(text) {
                return `Write-Output "${text.replaceAll('$', '`$').replaceAll('\x1b', '$([char]27)')}"`;
            },
            waitForever: 'while ($true) { Start-Sleep 1 }',
        },
    } satisfies Record<OperatingSystem, PaneTestCommands>
)[currentOperatingSystem];

/** The mode test types a POSIX `printf` that splits one escape sequence across two writes. */
const itWithPrintf = (
    {
        [OperatingSystem.Mac]: it,
        [OperatingSystem.Linux]: it,
        [OperatingSystem.Windows]: it.skip,
    } satisfies Record<OperatingSystem, typeof it.skip>
)[currentOperatingSystem];

/**
 * Node-pty on Windows reports the terminal's name as every pane's process, so a pane's foreground
 * command can't be detected there.
 */
const itWithForegroundProcess = (
    {
        [OperatingSystem.Mac]: it,
        [OperatingSystem.Linux]: it,
        [OperatingSystem.Windows]: it.skip,
    } satisfies Record<OperatingSystem, typeof it.skip>
)[currentOperatingSystem];

/**
 * ConPTY, which node-pty runs Windows panes on, answers terminal queries itself and redraws the
 * output, so a query a command prints never reaches the pane's output there.
 */
const itWithPassedThroughQueries = (
    {
        [OperatingSystem.Mac]: it,
        [OperatingSystem.Linux]: it,
        [OperatingSystem.Windows]: it.skip,
    } satisfies Record<OperatingSystem, typeof it.skip>
)[currentOperatingSystem];

/**
 * Removes a test's pane folder. Killing a pane doesn't wait for its shell to exit, and Windows
 * refuses to delete a folder a running shell is in (`EBUSY`), so the removal retries a while.
 */
async function removePaneFolder(folder: string) {
    await rm(folder, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 250,
    });
}

/**
 * Each pane starts the user's interactive login shell, which can take seconds while the other
 * packages' tests load every core.
 */
const paneOutputTimeout: AnyDuration = {
    seconds: 15,
};

function persistentCommand(label: string): string {
    return [
        paneTestCommands.printLine(label),
        paneTestCommands.waitForever,
    ].join('; ');
}

/**
 * Terminal escape sequences: OSC (`ESC ]` up to BEL or `ESC \`) and CSI (`ESC [` up to its final
 * byte).
 */
// eslint-disable-next-line no-control-regex, sonarjs/no-control-regex
const escapeSequencePattern = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g;

/**
 * The typed command is echoed back, so only a line made of the label alone is the command's output.
 * A login shell can print escape sequences and carriage returns right before that output, as
 * systemd 258+'s `/etc/profile.d/80-systemd-osc-context.sh` does, so those are dropped and a
 * carriage return starts a line.
 */
function hasOutputLine(output: ReadonlyArray<string>, label: string): boolean {
    return output
        .join('')
        .replaceAll(escapeSequencePattern, '')
        .split(/[\r\n]+/)
        .includes(label);
}

describe(restartPane.name, () => {
    it('keeps existing subscribers attached to the restarted pane', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-pty-pool-'));
        try {
            const output: string[] = [];
            const exits: Array<number | undefined> = [];
            const attachment = attachPane({
                folder,
                kind: PaneKind.Shell,
                onData(data) {
                    output.push(data);
                },
                onExit(exitCode) {
                    exits.push(exitCode);
                },
            });
            writeToPane({
                folder,
                kind: PaneKind.Shell,
                data: `${persistentCommand('before-restart')}${enterKey}`,
            });

            try {
                await waitUntil(() => hasOutputLine(output, 'before-restart'), {
                    interval: {
                        milliseconds: 20,
                    },
                    timeout: paneOutputTimeout,
                });

                restartPane({
                    folder,
                    kind: PaneKind.Shell,
                });

                writeToPane({
                    folder,
                    kind: PaneKind.Shell,
                    data: `${persistentCommand('after-restart')}${enterKey}`,
                });

                await waitUntil(() => hasOutputLine(output, 'after-restart'), {
                    interval: {
                        milliseconds: 20,
                    },
                    timeout: paneOutputTimeout,
                });
                await wait({
                    milliseconds: 200,
                });

                assert.deepEquals(exits, []);
            } finally {
                attachment.detach();
                killFolderPanes({
                    folder,
                });
            }
        } finally {
            await removePaneFolder(folder);
        }
    });

    it('restarts an exited pane for existing subscribers', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-pty-pool-'));
        try {
            const output: string[] = [];
            const exits: Array<number | undefined> = [];
            const attachment = attachPane({
                folder,
                kind: PaneKind.Shell,
                onData(data) {
                    output.push(data);
                },
                onExit(exitCode) {
                    exits.push(exitCode);
                },
            });
            writeToPane({
                folder,
                kind: PaneKind.Shell,
                data: `${paneTestCommands.printLine('before-exit')}; exit 0${enterKey}`,
            });

            try {
                await waitUntil(() => hasOutputLine(output, 'before-exit'), {
                    interval: {
                        milliseconds: 20,
                    },
                    timeout: paneOutputTimeout,
                });
                await waitUntil(() => exits.includes(0), {
                    interval: {
                        milliseconds: 20,
                    },
                    timeout: paneOutputTimeout,
                });

                restartPane({
                    folder,
                    kind: PaneKind.Shell,
                });

                writeToPane({
                    folder,
                    kind: PaneKind.Shell,
                    data: `${persistentCommand('after-exit-restart')}${enterKey}`,
                });

                await waitUntil(() => hasOutputLine(output, 'after-exit-restart'), {
                    interval: {
                        milliseconds: 20,
                    },
                    timeout: paneOutputTimeout,
                });
            } finally {
                attachment.detach();
                killFolderPanes({
                    folder,
                });
            }
        } finally {
            await removePaneFolder(folder);
        }
    });
});

describe('pane sessions', () => {
    it('keeps sessions of the same folder and kind on separate pty processes', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-pty-pool-'));
        try {
            const firstOutput: string[] = [];
            const secondOutput: string[] = [];
            const first = attachPane({
                folder,
                kind: PaneKind.Shell,
                sessionId: 'session-one',
                onData(data) {
                    firstOutput.push(data);
                },
                onExit() {},
            });
            const second = attachPane({
                folder,
                kind: PaneKind.Shell,
                sessionId: 'session-two',
                onData(data) {
                    secondOutput.push(data);
                },
                onExit() {},
            });

            writeToPane({
                folder,
                kind: PaneKind.Shell,
                sessionId: 'session-one',
                data: `${persistentCommand('from-session-one')}${enterKey}`,
            });
            writeToPane({
                folder,
                kind: PaneKind.Shell,
                sessionId: 'session-two',
                data: `${persistentCommand('from-session-two')}${enterKey}`,
            });

            try {
                await waitUntil(
                    () => {
                        return (
                            hasOutputLine(firstOutput, 'from-session-one') &&
                            hasOutputLine(secondOutput, 'from-session-two')
                        );
                    },
                    {
                        interval: {
                            milliseconds: 20,
                        },
                        timeout: {
                            seconds: 5,
                        },
                    },
                );

                /**
                 * The point of the test: each session's output must stay in its own pty. A
                 * regression that collapses the session segment out of the pane key shows up here
                 * as both buffers containing both labels. Only output lines count: on the typed
                 * line, PowerShell's PSReadLine can draw the rest of the other session's command
                 * from the shared history as a prediction.
                 */
                assert.isFalse(hasOutputLine(firstOutput, 'from-session-two'));
                assert.isFalse(hasOutputLine(secondOutput, 'from-session-one'));
            } finally {
                first.detach();
                second.detach();
                killFolderPanes({
                    folder,
                });
            }
        } finally {
            await removePaneFolder(folder);
        }
    });

    it('kills one session without disturbing its siblings', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-pty-pool-'));
        try {
            const survivorExits: Array<number | undefined> = [];
            const doomed = attachPane({
                folder,
                kind: PaneKind.Shell,
                sessionId: 'doomed',
                onData() {},
                onExit() {},
            });
            const survivor = attachPane({
                folder,
                kind: PaneKind.Shell,
                sessionId: 'survivor',
                onData() {},
                onExit(exitCode) {
                    survivorExits.push(exitCode);
                },
            });

            try {
                killPaneSession({
                    folder,
                    kind: PaneKind.Shell,
                    sessionId: 'doomed',
                });

                await waitUntil(
                    () => {
                        return !listAllPaneStatuses().some(
                            (entry) => entry.folder === folder && entry.sessionId === 'doomed',
                        );
                    },
                    {
                        interval: {
                            milliseconds: 20,
                        },
                        timeout: paneOutputTimeout,
                    },
                );

                assert.isLengthExactly(
                    listAllPaneStatuses().filter(
                        (entry) => entry.folder === folder && entry.sessionId === 'survivor',
                    ),
                    1,
                );
                assert.deepEquals(survivorExits, []);
            } finally {
                doomed.detach();
                survivor.detach();
                killFolderPanes({
                    folder,
                });
            }
        } finally {
            await removePaneFolder(folder);
        }
    });

    it('does not kill a sibling folder whose path shares a prefix', async () => {
        const parent = await mkdtemp(join(tmpdir(), 'agent-storm-pty-pool-'));
        const target = join(parent, 'repo');
        const lookalike = join(parent, 'repo-two');
        try {
            await mkdir(target);
            await mkdir(lookalike);
            const targetPane = attachPane({
                folder: target,
                kind: PaneKind.Shell,
                onData() {},
                onExit() {},
            });
            const lookalikePane = attachPane({
                folder: lookalike,
                kind: PaneKind.Shell,
                onData() {},
                onExit() {},
            });

            try {
                killFolderPanes({
                    folder: target,
                });

                /**
                 * A `startsWith` folder match would take `repo-two` down along with `repo`, which
                 * is why entries are matched on their stored `folder` field instead.
                 */
                assert.isLengthExactly(
                    listAllPaneStatuses().filter((entry) => entry.folder === lookalike),
                    1,
                );
                assert.isLengthExactly(
                    listAllPaneStatuses().filter((entry) => entry.folder === target),
                    0,
                );
            } finally {
                targetPane.detach();
                lookalikePane.detach();
                killFolderPanes({
                    folder: lookalike,
                });
            }
        } finally {
            await removePaneFolder(parent);
        }
    });
});

describe(attachPane.name, () => {
    itWithPrintf('replays mode settings that scrollback trimming dropped', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-pty-pool-'));
        try {
            const output: string[] = [];
            const first = attachPane({
                folder,
                kind: PaneKind.Shell,
                onData(data) {
                    output.push(data);
                },
                onExit() {},
            });
            writeToPane({
                folder,
                kind: PaneKind.Shell,
                data: [
                    String.raw`printf '\033[?25l\033[?2004h\033[?1004h\033[?20'`,
                    String.raw`printf '04l\033[?1049h'`,
                    'seq 1 50',
                    paneTestCommands.printLine('modes-done'),
                    `${paneTestCommands.waitForever}${enterKey}`,
                ].join('; '),
            });
            try {
                await waitUntil(() => hasOutputLine(output, 'modes-done'), {
                    interval: {
                        milliseconds: 20,
                    },
                    timeout: paneOutputTimeout,
                });
                const second = attachPane({
                    folder,
                    kind: PaneKind.Shell,
                    scrollbackLimit: 5,
                    onData() {},
                    onExit() {},
                });
                second.detach();

                // eslint-disable-next-line no-control-regex
                const replayedModes = /^(?:\x1b\[\?\d+[hl])*/.exec(second.scrollback)?.[0] || '';
                assert.isTrue(replayedModes.includes('\x1b[?25l'));
                assert.isTrue(replayedModes.includes('\x1b[?2004l'));
                assert.isTrue(replayedModes.includes('\x1b[?1004h'));
                assert.isFalse(second.scrollback.includes('\x1b[?1049h'));
            } finally {
                first.detach();
                killFolderPanes({
                    folder,
                });
            }
        } finally {
            await removePaneFolder(folder);
        }
    });

    itWithPassedThroughQueries(
        'drops device attributes and mode queries from the replayed scrollback',
        async () => {
            const folder = await mkdtemp(join(tmpdir(), 'agent-storm-pty-pool-'));
            try {
                const output: string[] = [];
                const first = attachPane({
                    folder,
                    kind: PaneKind.Shell,
                    onData(data) {
                        output.push(data);
                    },
                    onExit() {},
                });
                writeToPane({
                    folder,
                    kind: PaneKind.Shell,
                    data: `${paneTestCommands.printLine('start\x1b[c\x1b[>0c\x1b[?2026$p\x1b[4$p end')}${enterKey}`,
                });
                try {
                    await waitUntil(
                        () => {
                            return output
                                .join('')
                                .includes('start\x1b[c\x1b[>0c\x1b[?2026$p\x1b[4$p end');
                        },
                        {
                            interval: {
                                milliseconds: 20,
                            },
                            timeout: paneOutputTimeout,
                        },
                    );
                    const second = attachPane({
                        folder,
                        kind: PaneKind.Shell,
                        onData() {},
                        onExit() {},
                    });
                    second.detach();

                    assert.isTrue(
                        output.join('').includes('start\x1b[c\x1b[>0c\x1b[?2026$p\x1b[4$p end'),
                    );
                    assert.isTrue(second.scrollback.includes('start end'));
                } finally {
                    first.detach();
                    killFolderPanes({
                        folder,
                    });
                }
            } finally {
                await removePaneFolder(folder);
            }
        },
    );
});

describe(livePtyCount.name, () => {
    it('holds no extra pty after a restart and a kill', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-pty-pool-'));
        const before = livePtyCount();
        try {
            const output: string[] = [];
            const attachment = attachPane({
                folder,
                kind: PaneKind.Shell,
                onData(data) {
                    output.push(data);
                },
                onExit() {},
            });
            writeToPane({
                folder,
                kind: PaneKind.Shell,
                data: `${persistentCommand('counted')}${enterKey}`,
            });

            try {
                await waitUntil(() => hasOutputLine(output, 'counted'), {
                    interval: {
                        milliseconds: 20,
                    },
                    timeout: paneOutputTimeout,
                });

                restartPane({
                    folder,
                    kind: PaneKind.Shell,
                });

                writeToPane({
                    folder,
                    kind: PaneKind.Shell,
                    data: `${persistentCommand('counted-again')}${enterKey}`,
                });
                await waitUntil(() => hasOutputLine(output, 'counted-again'), {
                    interval: {
                        milliseconds: 20,
                    },
                    timeout: paneOutputTimeout,
                });

                /** The superseded pty is released, not stranded, so a restart is net zero. */
                assert.strictEquals(livePtyCount(), before + 1);
            } finally {
                attachment.detach();
                killFolderPanes({
                    folder,
                });
            }

            assert.strictEquals(livePtyCount(), before);
        } finally {
            await removePaneFolder(folder);
        }
    });
});

describe(listAllPaneStatuses.name, () => {
    itWithForegroundProcess('reports a running command only for the pane running it', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-pty-pool-'));
        try {
            const busyOutput: string[] = [];
            const quietOutput: string[] = [];
            const busyAttachment = attachPane({
                folder,
                kind: PaneKind.Shell,
                sessionId: 'busy',
                onData(data) {
                    busyOutput.push(data);
                },
                onExit() {},
            });
            const quietAttachment = attachPane({
                folder,
                kind: PaneKind.Shell,
                sessionId: 'quiet',
                onData(data) {
                    quietOutput.push(data);
                },
                onExit() {},
            });
            try {
                /**
                 * A login shell's profile can run short commands of its own while it starts, which
                 * count as running ones, so wait until both shells have run a typed command first.
                 */
                [
                    'busy',
                    'quiet',
                ].forEach((sessionId) => {
                    writeToPane({
                        folder,
                        kind: PaneKind.Shell,
                        sessionId,
                        data: `${paneTestCommands.printLine('ready')}${enterKey}`,
                    });
                });
                await waitUntil.isTrue(
                    () => hasOutputLine(busyOutput, 'ready') && hasOutputLine(quietOutput, 'ready'),
                    {
                        interval: {
                            milliseconds: 20,
                        },
                        timeout: paneOutputTimeout,
                    },
                );
                writeToPane({
                    folder,
                    kind: PaneKind.Shell,
                    sessionId: 'busy',
                    data: `sleep 30${enterKey}`,
                });
                const expectedStates = [
                    {
                        sessionId: 'busy',
                        isRunningCommand: true,
                    },
                    {
                        sessionId: 'quiet',
                        isRunningCommand: false,
                    },
                ];
                function listPaneStates() {
                    return listAllPaneStatuses()
                        .filter((status) => status.folder === folder)
                        .map((status) => {
                            return {
                                sessionId: status.sessionId,
                                isRunningCommand: status.isRunningCommand,
                            };
                        })
                        .toSorted((first, second) => {
                            return (first.sessionId || '').localeCompare(second.sessionId || '');
                        });
                }
                await waitUntil.isTrue(
                    () => JSON.stringify(listPaneStates()) === JSON.stringify(expectedStates),
                    {
                        interval: {
                            milliseconds: 50,
                        },
                        timeout: {
                            seconds: 10,
                        },
                    },
                );

                assert.deepEquals(listPaneStates(), expectedStates);
            } finally {
                busyAttachment.detach();
                quietAttachment.detach();
                killFolderPanes({
                    folder,
                });
            }
        } finally {
            await removePaneFolder(folder);
        }
    });
});
