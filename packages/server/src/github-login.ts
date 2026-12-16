import {type GitHubLogin} from '@agent-storm/common';
import {extractErrorMessage, type SelectFrom} from '@augment-vir/common';
import {hasErrorCode} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {spawn} from 'node:child_process';

/**
 * The one-time code and page `gh auth login --web` prints once GitHub hands it a device code. Needs
 * the whitespace after each, so a value cut off at the end of an output chunk isn't taken whole.
 */
export function findGhDeviceCode(output: string) {
    const userCode = output.match(/one-time code: (\S+)\s/)?.[1];
    const verificationUrl = output.match(/in your web browser: (https:\/\/\S+)\s/)?.[1];
    return userCode && verificationUrl
        ? {
              userCode,
              verificationUrl,
          }
        : undefined;
}

const emptyGitHubLogin = {
    userCode: '',
    verificationUrl: '',
    isConnected: false,
    errorMessage: '',
} as const satisfies GitHubLogin;

type GhLoginRun = {
    login: GitHubLogin;
    isRunning: boolean;
    /** Settles once gh printed its code, or stopped before it could. */
    deviceCode: PromiseWithResolvers<void>;
};

/**
 * The `gh auth login` started last. One runs at a time, since it logs in gh for this whole
 * computer. Mutated in place.
 */
const ghLogin: {
    run: GhLoginRun | undefined;
} = {
    run: undefined,
};

/**
 * Runs `gh auth login --web`. Without a terminal, gh prints its code and page and waits for GitHub
 * to approve the code, without opening a browser or asking anything.
 */
function runGhLogin() {
    const run: GhLoginRun = {
        login: emptyGitHubLogin,
        isRunning: true,
        deviceCode: Promise.withResolvers<void>(),
    };
    /** Mutated in place as output arrives. */
    const output = {
        stderr: '',
    };
    const child = spawn(
        /** Found on `PATH` like `isGhAvailable`'s `gh auth status`, so both use the same gh. */
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        'gh',
        [
            'auth',
            'login',
            '--hostname',
            'github.com',
            '--web',
        ],
        {
            stdio: [
                'ignore',
                'pipe',
                'pipe',
            ],
        },
    );

    /** GitHub's device codes expire on their own, which gh would report, but this bounds a hung gh. */
    const timer = setTimeout(
        () => {
            child.kill();
            finish({
                errorMessage: 'The GitHub login timed out. Start it again.',
            });
        },
        convertDuration(
            {
                minutes: 16,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );

    function finish(
        result: Readonly<Partial<SelectFrom<GitHubLogin, {isConnected: true; errorMessage: true}>>>,
    ) {
        if (!run.isRunning) {
            return;
        }
        clearTimeout(timer);
        run.isRunning = false;
        run.login = {
            ...emptyGitHubLogin,
            ...result,
        };
        run.deviceCode.resolve();
    }

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
        output.stderr += chunk;
        const deviceCode = findGhDeviceCode(output.stderr);
        if (deviceCode && run.isRunning && !run.login.userCode) {
            run.login = {
                ...run.login,
                ...deviceCode,
            };
            run.deviceCode.resolve();
        }
    });
    child.once('error', (error) => {
        finish({
            errorMessage: hasErrorCode(error, 'ENOENT')
                ? "The GitHub CLI isn't installed. Install it from https://cli.github.com, then try again."
                : `Starting \`gh auth login\` failed: ${extractErrorMessage(error)}`,
        });
    });
    /** `close` rather than `exit`, so the last of gh's output has arrived. */
    child.once('close', (exitCode) => {
        const lastLine = output.stderr
            .split(/[\r\n]+/)
            .map((line) => line.trim())
            .findLast((line) => !!line);
        finish(
            exitCode === 0
                ? {
                      isConnected: true,
                  }
                : {
                      errorMessage: lastLine
                          ? `\`gh auth login\` stopped before logging in: ${lastLine}`
                          : '`gh auth login` stopped before logging in.',
                  },
        );
    });

    return run;
}

/**
 * The latest login. A server restart forgets a running one, though its gh can keep waiting until
 * the code expires and still log in, which `isGhAvailable` then sees.
 */
export function readGitHubLogin() {
    return (
        ghLogin.run?.login || {
            ...emptyGitHubLogin,
            errorMessage: 'This GitHub login ended. Start it again.',
        }
    );
}

/** Starts `gh auth login`, or joins the one already running, and answers once gh has a code. */
export async function startGitHubLogin() {
    if (!ghLogin.run?.isRunning) {
        ghLogin.run = runGhLogin();
    }
    await ghLogin.run.deviceCode.promise;
    return readGitHubLogin();
}
