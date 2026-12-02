import {type FolderMenuSource} from '@agent-storm/core/frontend';
import {BotConfigApproval, type BotRepo} from '../bots-api.js';
import {botsClient} from './bots-client.js';
import {findBotsState} from './bots-state.js';

/**
 * Allows or disallows a repo's bots, after the user confirms allowing. Resolves without a change
 * when the user cancels.
 */
export async function setBotsAllowed({
    repo,
    isAllowed,
}: Readonly<{
    repo: Readonly<BotRepo>;
    isAllowed: boolean;
}>) {
    if (
        isAllowed &&
        !globalThis.confirm(
            [
                `Allow bots in ${repo.name}?`,
                'Agent Storm will run its .agent-storm/agent-storm.config file and everything that file imports, with your access, to list its bots in the Bots tab. Each bot stays off until you turn it on there, and then runs on its schedule. Later edits to these files run without asking again.',
            ].join('\n\n'),
        )
    ) {
        return;
    }
    await botsClient.call('setConfigApproval', {
        repoPath: repo.repoPath,
        approval: isAllowed ? BotConfigApproval.Approved : BotConfigApproval.Unapproved,
    });
}

/** Allow Bots, in the menu of each folder whose `.agent-storm/agent-storm.config` may list bots. */
export const botsFolderMenu: FolderMenuSource = {
    findEntries({folder, context}) {
        const repo = findBotsState(context).snapshot.value.state?.repos.find((candidate) => {
            return candidate.repoPath === folder;
        });
        if (!repo) {
            return [];
        }
        const isApproved = repo.approval === BotConfigApproval.Approved;
        return [
            {
                content: 'Allow Bots',
                selected: isApproved,
                async onClick() {
                    await setBotsAllowed({
                        repo,
                        isAllowed: !isApproved,
                    });
                },
            },
        ];
    },
};
