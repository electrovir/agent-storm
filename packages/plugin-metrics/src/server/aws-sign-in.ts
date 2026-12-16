import {DeferredPromise, extractErrorMessage, wrapPromiseInTimeout} from '@augment-vir/common';
import {spawn} from 'node:child_process';
import {type AwsApproval} from '../metrics-api.js';

/**
 * Reads the approval page and code from the output of `aws sso login --no-browser`. Undefined until
 * both have been printed.
 */
export function parseAwsApproval(output: string): AwsApproval | undefined {
    const code = /enter the code:\s*(\S+)/.exec(output)?.[1];
    /** The CLI prints a page to type the code into first, then this page that fills it in. */
    const url = /autofill the code upon loading:\s*(https:\/\/\S+)/.exec(output)?.[1];
    return code && url
        ? {
              url,
              code,
          }
        : undefined;
}

/**
 * Starts `aws sso login` for `profile` with a code the user approves in any browser, so it works
 * when their browser isn't on this machine. Resolves with the approval page and its code. The CLI
 * keeps running until the user approves or the code expires, then `onExit` runs.
 */
export async function startAwsSignIn({
    profile,
    onExit,
}: Readonly<{
    profile: string;
    onExit: () => void;
}>) {
    const approval = new DeferredPromise<AwsApproval>();
    const outputChunks: string[] = [];
    const child = spawn(
        /** The same AWS CLI the user runs `aws sso login` with in their own shell. */
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        'aws',
        [
            'sso',
            'login',
            '--profile',
            profile,
            '--no-browser',
            '--use-device-code',
        ],
        {
            stdio: [
                'ignore',
                'pipe',
                'pipe',
            ],
        },
    );

    function readOutput(chunk: Readonly<Buffer>) {
        outputChunks.push(chunk.toString());
        const parsed = parseAwsApproval(outputChunks.join(''));
        if (parsed) {
            approval.resolve(parsed);
        }
    }

    child.stdout.on('data', readOutput);
    child.stderr.on('data', readOutput);
    child.on('error', (error) => {
        approval.reject(new Error(`Can't run the AWS CLI: ${extractErrorMessage(error)}`));
    });
    child.on('close', () => {
        approval.reject(
            new Error(
                `'aws sso login' stopped before giving a sign-in page: ${outputChunks.join('').trim()}`,
            ),
        );
        onExit();
    });

    try {
        return await wrapPromiseInTimeout(
            {
                seconds: 30,
            },
            approval.promise,
        );
    } catch (error) {
        child.kill();
        throw error;
    }
}
