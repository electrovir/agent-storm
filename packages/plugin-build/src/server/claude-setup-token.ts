// cspell:word stty
import {wrapInTry} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {spawn} from 'node:child_process';
import {stripVTControlCharacters} from 'node:util';

/**
 * The text on the screen `claude setup-token` draws. Its screen moves the cursor between words
 * instead of printing spaces, so those moves become spaces before the other terminal codes go.
 */
export function readScreenText(rawOutput: string) {
    // eslint-disable-next-line no-control-regex
    return stripVTControlCharacters(rawOutput.replaceAll(/\u001B\[\d*[CG]/g, ' '));
}

/**
 * The sign-in page link `claude setup-token` prints. Followed by whitespace so a link cut off at
 * the end of an output chunk isn't taken whole.
 */
export function findSignInUrl(output: string) {
    return output.match(/(https:\/\/\S+\/oauth\/authorize\S+)\s/)?.[1];
}

/**
 * The token `claude setup-token` prints once sign-in succeeds. Needs the line after it, so a token
 * cut off at the end of an output chunk isn't taken whole.
 */
export function findSetupToken(output: string) {
    return output.match(
        /Your OAuth token \(valid for[^)]*\):[^\w-]*([\w-]{32,})[^\w-]+Store this token/,
    )?.[1];
}

/** Why `claude setup-token` rejected a sign-in, such as a mistyped or expired code. */
export function findSetupTokenError(output: string) {
    const line = output.match(/OAuth error: [^\r\n]+[\r\n]/)?.[0];
    return line?.split('Press Enter to retry')[0]?.replaceAll('│', '').trim();
}

/** Output beyond this is dropped from the front, since only the latest screen matters. */
const maxOutputLength = 64_000;

/**
 * Runs `claude setup-token` for its long-lived Claude plan token. The CLI also opens the sign-in
 * page in this computer's browser, which finishes on its own. From anywhere else, the user opens
 * `signInUrl` and passes the code it shows to `sendCode`.
 */
export function runClaudeSetupToken(env: Readonly<Record<string, string | undefined>>) {
    /**
     * The CLI draws an Ink screen that prints nothing without a terminal, so `script` gives it one.
     * `script` fails on node's stdin, a socket on macOS, so `cat` hands it a pipe instead. The wide
     * terminal keeps the link and token each on one line. `cat` only exits once stdin closes, so
     * `kill 0` ends the whole group once the CLI is done.
     */
    const child = spawn(
        '/bin/sh',
        [
            '-c',
            `cat | (script -q /dev/null sh -c 'stty cols 500 rows 50; exec "$0" "$@"' claude setup-token; kill 0)`,
        ],
        {
            env: {
                ...env,
                /**
                 * Without this the CLI prints a short claude.ai link that redirects to the full
                 * one.
                 */
                CLAUDE_CODE_FULL_SIGN_IN_LINK: '1',
            },
            /** Its own process group, so stopping it also stops `cat`, `script`, and the CLI. */
            detached: true,
            stdio: [
                'pipe',
                'pipe',
                'pipe',
            ],
        },
    );
    const signInUrl = Promise.withResolvers<string>();
    const token = Promise.withResolvers<string>();
    /** Mutated in place as output arrives. */
    const output = {
        raw: '',
    };

    const timer = setTimeout(
        () => {
            fail(new Error('Sign-in timed out. Start it again.'));
        },
        convertDuration(
            {
                minutes: 15,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );

    function stop() {
        clearTimeout(timer);
        /** No pid means it never started, and `-0` would signal this server's own group. */
        if (child.pid) {
            const pid = child.pid;
            wrapInTry(
                () => {
                    process.kill(-pid, 'SIGTERM');
                },
                {
                    fallbackValue: undefined,
                },
            );
        }
    }

    function fail(error: Error) {
        signInUrl.reject(error);
        token.reject(error);
        stop();
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
        output.raw = (output.raw + chunk).slice(-maxOutputLength);
        const text = readScreenText(output.raw);
        const foundUrl = findSignInUrl(text);
        if (foundUrl) {
            signInUrl.resolve(foundUrl);
        }
        const foundToken = findSetupToken(text);
        const foundError = findSetupTokenError(text);
        if (foundToken) {
            token.resolve(foundToken);
            stop();
        } else if (foundError) {
            fail(new Error(foundError));
        }
    });
    child.once('error', fail);
    child.once('exit', () => {
        const lastLine = readScreenText(output.raw)
            .split(/[\r\n]+/)
            .map((line) => line.trim())
            .findLast((line) => !!line);
        fail(
            new Error(
                lastLine
                    ? `\`claude setup-token\` stopped before finishing sign-in: ${lastLine}`
                    : '`claude setup-token` stopped before finishing sign-in.',
            ),
        );
    });

    return {
        signInUrl: signInUrl.promise,
        token: token.promise,
        sendCode(code: string) {
            child.stdin.write(`${code.trim()}\r`);
        },
        stop,
    };
}
