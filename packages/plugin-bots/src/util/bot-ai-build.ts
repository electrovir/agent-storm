import {BotAiEffort, BotAiProvider} from '@agent-storm/bot/src/bot-ai.js';
import {AiProvider, ReasoningEffort} from '@agent-storm/common';
import {arrayToObject, getObjectTypedEntries} from '@augment-vir/common';

/** Each bot provider as Build names it. */
export const buildProviders: Readonly<Record<BotAiProvider, AiProvider>> = {
    [BotAiProvider.Claude]: AiProvider.Claude,
    [BotAiProvider.Codex]: AiProvider.Codex,
};

/** Each bot effort as Build names it. */
export const buildEfforts: Readonly<Record<BotAiEffort, ReasoningEffort>> = {
    [BotAiEffort.Low]: ReasoningEffort.Low,
    [BotAiEffort.Medium]: ReasoningEffort.Medium,
    [BotAiEffort.High]: ReasoningEffort.High,
    [BotAiEffort.XHigh]: ReasoningEffort.ExtraHigh,
    [BotAiEffort.Max]: ReasoningEffort.Max,
    [BotAiEffort.Ultra]: ReasoningEffort.Ultra,
};

/** Each Build provider as a bot names it. */
export const botProviders: Readonly<Record<AiProvider, BotAiProvider>> = arrayToObject(
    getObjectTypedEntries(buildProviders),
    ([
        botProvider,
        buildProvider,
    ]) => {
        return {
            key: buildProvider,
            value: botProvider,
        };
    },
    {
        useRequired: true,
    },
);

/** Each Build effort as a bot names it. */
export const botEfforts: Readonly<Record<ReasoningEffort, BotAiEffort>> = arrayToObject(
    getObjectTypedEntries(buildEfforts),
    ([
        botEffort,
        buildEffort,
    ]) => {
        return {
            key: buildEffort,
            value: botEffort,
        };
    },
    {
        useRequired: true,
    },
);
