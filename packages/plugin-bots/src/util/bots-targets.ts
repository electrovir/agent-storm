import {
    BotConfigApproval,
    toBotScope,
    toBotsConfigScope,
    type BotInfo,
    type BotRepo,
} from '../bots-api.js';

function isRepoApproved(repo: Readonly<BotRepo>) {
    return repo.approval === BotConfigApproval.Approved;
}

/** The repos with Allow Bots on, the only ones the Bots activity shows. */
export function filterApprovedRepos(repos: ReadonlyArray<Readonly<BotRepo>>) {
    return repos.filter(isRepoApproved);
}

/** What one bots pane group shows: a bot, or a repo's config before it has a bot to show. */
export type BotsTarget = Readonly<{
    repo: Readonly<BotRepo>;
    bot: Readonly<BotInfo> | undefined;
    scope: string;
}>;

function toBotTarget(repo: Readonly<BotRepo>, bot: Readonly<BotInfo>): BotsTarget {
    return {
        repo,
        bot,
        scope: toBotScope(bot.botId),
    };
}

/**
 * The target of the Bots activity's route segment, a bot id or a repo id. A repo id opens on the
 * repo's first bot once its bots list.
 */
export function findSelectedBotsTarget({
    repos,
    selectedId,
}: Readonly<{
    repos: ReadonlyArray<Readonly<BotRepo>>;
    selectedId: string | undefined;
}>) {
    if (selectedId == undefined) {
        return undefined;
    }
    /** One pass over the repos, instead of filtering the approved ones into a new array first. */
    let selectedRepo: Readonly<BotRepo> | undefined;
    for (const repo of repos) {
        if (!isRepoApproved(repo)) {
            continue;
        }
        const bot = repo.bots.find((bot) => bot.botId === selectedId);
        if (bot) {
            return toBotTarget(repo, bot);
        }
        if (!selectedRepo && repo.repoId === selectedId) {
            selectedRepo = repo;
        }
    }
    if (!selectedRepo) {
        return undefined;
    }
    const firstBot = selectedRepo.listError ? undefined : selectedRepo.bots[0];
    if (firstBot) {
        return toBotTarget(selectedRepo, firstBot);
    }
    return {
        repo: selectedRepo,
        bot: undefined,
        scope: toBotsConfigScope(selectedRepo.repoId),
    } satisfies BotsTarget;
}

/** The target whose pane group has `scope`. */
export function findBotsTargetByScope({
    repos,
    scope,
}: Readonly<{
    repos: ReadonlyArray<Readonly<BotRepo>>;
    scope: string | undefined;
}>) {
    if (scope == undefined) {
        return undefined;
    }
    for (const repo of repos) {
        if (!isRepoApproved(repo)) {
            continue;
        }
        const matchesConfig = toBotsConfigScope(repo.repoId) === scope;
        const bot = matchesConfig
            ? undefined
            : repo.bots.find((bot) => toBotScope(bot.botId) === scope);
        if (matchesConfig || bot) {
            return {
                repo,
                bot,
                scope,
            } satisfies BotsTarget;
        }
    }
    return undefined;
}
