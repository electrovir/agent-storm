const resumeIntro =
    'Agent Storm restarted while you were working, which cut off your last turn. Pick up where you left off.';
const resumeWithMessagesPrefix = `${resumeIntro}\n\nThe user sent these messages during that turn, which may not have reached you. Act on them if you have not already:\n\n`;

/**
 * Turns a resume message back into the user messages it quotes, so a thread that restarts again
 * mid-resume does not nest one resume message inside the next. The return type is explicit because
 * this recurses.
 */
function unwrapResumeMessage(message: string): string[] {
    if (message === resumeIntro) {
        return [];
    } else if (!message.startsWith(resumeWithMessagesPrefix)) {
        return [message];
    }
    const quotedMessages = message
        .slice(resumeWithMessagesPrefix.length)
        .split('\n\n')
        .map((block) => block.split('\n'));
    if (!quotedMessages.every((lines) => lines.every((line) => line.startsWith('>')))) {
        return [message];
    }
    return quotedMessages.flatMap((lines) => {
        return unwrapResumeMessage(lines.map((line) => line.replace(/^> ?/, '')).join('\n'));
    });
}

/** The message that tells a thread a restart cut off its turn, quoting the turn's user messages. */
export function buildResumeMessage(turnMessages: ReadonlyArray<string>) {
    const userMessages = turnMessages.flatMap(unwrapResumeMessage);
    if (!userMessages.length) {
        return resumeIntro;
    }
    return (
        resumeWithMessagesPrefix +
        userMessages
            .map((message) => {
                return message
                    .split('\n')
                    .map((line) => `> ${line}`)
                    .join('\n');
            })
            .join('\n\n')
    );
}
