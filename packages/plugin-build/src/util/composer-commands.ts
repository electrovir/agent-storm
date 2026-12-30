import {check} from '@augment-vir/assert';
import {
    escapeStringForRegExp,
    filterMap,
    getObjectTypedValues,
    getOrSetFromMap,
    mapObjectValuesSync,
} from '@augment-vir/common';
import {
    ComposerCommandKind,
    ComposerCommandSource,
    type ComposerCommand,
    type ComposerPathEntry,
} from '../build-api.js';

/** The word at the caret, when it asks for the command menu. */
export type ComposerTrigger = Readonly<{
    /** `Command` for a `/` word, which lists commands and skills; `Skill` for a `$` word. */
    kind: ComposerCommandKind;
    /** What follows the `/` or `$`, up to the caret. */
    query: string;
    rangeStart: number;
    /** The caret. */
    rangeEnd: number;
}>;

/** The `@` word at the caret, which opens the menu of files and folders. */
export type ComposerPathTrigger = Readonly<{
    /**
     * What follows the `@` through its last `/`: the folder the menu lists. Empty for the thread's
     * folder.
     */
    folder: string;
    /** What follows `folder`, up to the caret. */
    query: string;
    rangeStart: number;
    /** The caret. */
    rangeEnd: number;
}>;

const whitespacePattern = /\s/;
const wordSuffixPattern = /\S*/y;
const pathSeparatorPattern = /[/\\]/;
const currencySignPattern = /\p{Sc}/uy;
const currencyAmountPattern = /^\.?\d/;

/**
 * The command, skill, or `@` path typed through `cursor`, if the word opens a menu: `trigger` for a
 * command or skill, `pathTrigger` for a path. A `/` word with another slash in it is a path, and a
 * currency sign followed by a number is an amount, so neither opens the menu.
 */
export function detectComposerMenuTrigger({
    text,
    cursor,
}: Readonly<{
    text: string;
    cursor: number;
}>):
    | Readonly<{trigger: ComposerTrigger}>
    | Readonly<{pathTrigger: ComposerPathTrigger}>
    | undefined {
    const caret = Math.min(cursor, text.length);
    let wordStart = caret;
    while (wordStart > 0 && !whitespacePattern.test(text.charAt(wordStart - 1))) {
        wordStart--;
    }
    if (wordStart === caret) {
        return undefined;
    }
    const rangeStart = cursor - (caret - wordStart);
    const prefix = text.charAt(wordStart);
    if (prefix === '@') {
        const word = text.slice(wordStart, caret);
        const folderEnd = word.lastIndexOf('/') + 1 || 1;
        return {
            pathTrigger: {
                folder: word.slice(1, folderEnd),
                query: word.slice(folderEnd),
                rangeStart,
                rangeEnd: cursor,
            },
        };
    } else if (prefix === '/') {
        wordSuffixPattern.lastIndex = caret;
        const wordEnd = cursor + (wordSuffixPattern.exec(text)?.[0].length || 0);
        return pathSeparatorPattern.test(text.slice(rangeStart + 1, wordEnd))
            ? undefined
            : {
                  trigger: {
                      kind: ComposerCommandKind.Command,
                      query: text.slice(wordStart + 1, caret),
                      rangeStart,
                      rangeEnd: cursor,
                  },
              };
    } else {
        currencySignPattern.lastIndex = wordStart;
        if (!currencySignPattern.test(text) || currencySignPattern.lastIndex > caret) {
            return undefined;
        }
        const query = text.slice(currencySignPattern.lastIndex, caret);
        return currencyAmountPattern.test(query)
            ? undefined
            : {
                  trigger: {
                      kind: ComposerCommandKind.Skill,
                      query,
                      rangeStart,
                      rangeEnd: cursor,
                  },
              };
    }
}

/**
 * The command of a message starting with `!`, which runs in the thread's shell instead of going to
 * the agent. Undefined for any other message, including a bare `!`.
 */
export function parseShellCommand(text: string) {
    return /^\s*!(.*)$/s.exec(text)?.[1]?.trim() || undefined;
}

const shellCommandPrefixPattern = /^\s*!/;

/**
 * The length of a shell command's leading `!` and any whitespace before it, or `0` for any other
 * message. Unlike {@link parseShellCommand}, counts a bare `!`, since typing it starts a command.
 */
export function measureShellCommandPrefix(text: string) {
    return shellCommandPrefixPattern.exec(text)?.[0].length || 0;
}

const matchBoundaryCharacters = '-_/: ';

function createMatchQuery(query: string) {
    const text = query.toLowerCase();
    if (!text) {
        return undefined;
    }
    let boundaryPattern: RegExp | undefined;
    return {
        text,
        findBoundary(value: string) {
            boundaryPattern ||= new RegExp(
                `[${matchBoundaryCharacters}]${escapeStringForRegExp(text)}`,
            );
            return value.search(boundaryPattern);
        },
    };
}

type MatchQuery = NonNullable<ReturnType<typeof createMatchQuery>>;

function scoreMatch(
    value: string,
    {text: query, findBoundary}: Readonly<MatchQuery>,
    /** Lower ranks higher. A match type without a tier doesn't match. */
    tiers: Readonly<{
        exact: number;
        prefix: number;
        boundary?: number | undefined;
        includes: number;
        fuzzy?: number | undefined;
    }>,
) {
    const extraLength = value.length - query.length;
    if (extraLength <= 0) {
        return value === query ? tiers.exact : undefined;
    }
    const lengthPenalty = Math.min(64, extraLength);
    const includesIndex = value.indexOf(query);
    if (includesIndex === 0) {
        return tiers.prefix + lengthPenalty;
    } else if (includesIndex > 0) {
        if (tiers.boundary != undefined) {
            const boundaryIndex = matchBoundaryCharacters.includes(value.charAt(includesIndex - 1))
                ? includesIndex - 1
                : includesIndex < extraLength
                  ? findBoundary(value)
                  : -1;
            if (boundaryIndex !== -1) {
                return tiers.boundary + (boundaryIndex + 1) * 2 + lengthPenalty;
            }
        }
        return tiers.includes + includesIndex * 2 + lengthPenalty;
    } else if (tiers.fuzzy == undefined || query.length === 1) {
        return undefined;
    }
    const firstMatch = value.indexOf(query.charAt(0));
    if (firstMatch === -1 || firstMatch > extraLength) {
        return undefined;
    }
    let lastMatch = firstMatch;
    for (let queryIndex = 1; queryIndex < query.length; queryIndex++) {
        lastMatch = value.indexOf(query.charAt(queryIndex), lastMatch + 1);
        if (lastMatch === -1) {
            return undefined;
        }
    }
    /** The characters the fuzzy match skips between its first and last matched character. */
    const skipped = lastMatch - firstMatch + 1 - query.length;
    return tiers.fuzzy + firstMatch * 2 + skipped * 4 + lengthPenalty;
}

const composerCommandSourceLabels: Readonly<Record<ComposerCommandSource, string>> = {
    [ComposerCommandSource.BuiltIn]: 'Built-in',
    [ComposerCommandSource.Repo]: 'Repo',
    [ComposerCommandSource.Personal]: 'Personal',
    [ComposerCommandSource.Synced]: 'Synced',
    [ComposerCommandSource.Plugin]: 'Plugin',
    [ComposerCommandSource.AgentStorm]: 'Agent Storm',
    [ComposerCommandSource.Other]: 'Other',
};

const composerCommandKindLabels: Readonly<Record<ComposerCommandKind, string>> = {
    [ComposerCommandKind.Command]: 'command',
    [ComposerCommandKind.Skill]: 'skill',
};

const composerCommandOrigins = mapObjectValuesSync(
    composerCommandSourceLabels,
    (_source, sourceLabel) => {
        return mapObjectValuesSync(composerCommandKindLabels, (_kind, kindLabel) => {
            const label = `${sourceLabel} ${kindLabel}`;
            return {
                label,
                searchLabel: label.toLowerCase(),
            };
        });
    },
);

/** Where a command comes from and what it is, such as "Repo skill". */
export function describeComposerCommandOrigin({source, kind}: Readonly<ComposerCommand>) {
    return composerCommandOrigins[source][kind].label;
}

/** What starts a command's word in a message. */
export const composerCommandSigns: Readonly<Record<ComposerCommandKind, string>> = {
    [ComposerCommandKind.Command]: '/',
    [ComposerCommandKind.Skill]: '$',
};

const mentionSigns = getObjectTypedValues(composerCommandSigns);
const mentionWordPattern = new RegExp(
    String.raw`(?<!\S)(${mentionSigns.map(escapeStringForRegExp).join('|')})\S*`,
    'g',
);
/** Skips regrouping the same command list by name on every call that splits a message into words. */
const commandNameIndexes = new WeakMap<
    ReadonlyArray<Readonly<ComposerCommand>>,
    ReturnType<typeof indexCommandMentions>
>();

function indexCommandMentions(commands: ReadonlyArray<Readonly<ComposerCommand>>) {
    const byName = new Map<
        string,
        Readonly<{
            first: Readonly<ComposerCommand>;
            firstSkill: Readonly<ComposerCommand> | undefined;
        }>
    >();
    commands.forEach((command) => {
        const previous = byName.get(command.name);
        const firstSkill =
            previous?.firstSkill ||
            (command.kind === ComposerCommandKind.Skill ? command : undefined);
        if (!previous || previous.firstSkill !== firstSkill) {
            byName.set(command.name, {
                first: previous?.first || command,
                firstSkill,
            });
        }
    });
    return byName;
}

const nameMatchTiers = {
    exact: 0,
    prefix: 2,
    boundary: 4,
    includes: 6,
    fuzzy: 100,
} as const;
const descriptionMatchTiers = {
    exact: 20,
    prefix: 22,
    boundary: 24,
    includes: 26,
} as const;
const originMatchTiers = {
    exact: 40,
    prefix: 42,
    includes: 44,
} as const;

type LowercaseText = Readonly<{text: string; lowercase: string}>;

const lowercaseCommandNames = new WeakMap<Readonly<ComposerCommand>, LowercaseText>();
const lowercaseCommandDescriptions = new WeakMap<Readonly<ComposerCommand>, LowercaseText>();

function readLowercaseText<Entry extends object>(
    cache: WeakMap<Readonly<Entry>, LowercaseText>,
    entry: Readonly<Entry>,
    text: string,
) {
    const cached = cache.get(entry);
    if (cached?.text === text) {
        return cached.lowercase;
    }
    const lowercase = text.toLowerCase();
    cache.set(entry, {
        text,
        lowercase,
    });
    return lowercase;
}

function createCommandScorer(text: string) {
    const query = createMatchQuery(text);
    if (!query) {
        return undefined;
    }
    let scoresByOrigin: Map<string, number> | undefined;
    return (command: Readonly<ComposerCommand>) => {
        const nameScore =
            scoreMatch(
                readLowercaseText(lowercaseCommandNames, command, command.name),
                query,
                nameMatchTiers,
            ) ?? Infinity;
        if (nameScore <= descriptionMatchTiers.exact) {
            return nameScore;
        }
        const description = command.description;
        const textScore = description
            ? Math.min(
                  nameScore,
                  scoreMatch(
                      readLowercaseText(lowercaseCommandDescriptions, command, description),
                      query,
                      descriptionMatchTiers,
                  ) ?? Infinity,
              )
            : nameScore;
        if (textScore <= originMatchTiers.exact) {
            return textScore;
        }
        const origin = composerCommandOrigins[command.source][command.kind].searchLabel;
        scoresByOrigin ||= new Map();
        const cachedOriginScore = scoresByOrigin.get(origin);
        const originScore =
            cachedOriginScore ?? scoreMatch(origin, query, originMatchTiers) ?? Infinity;
        if (cachedOriginScore == undefined) {
            scoresByOrigin.set(origin, originScore);
        }
        const score = Math.min(textScore, originScore);
        return score === Infinity ? undefined : score;
    };
}

/**
 * Built-in commands go last: Claude Code has dozens, and listing them first buries the repo's own
 * skills below the fold of the menu.
 */
const sourceOrder: Readonly<Record<ComposerCommandSource, number>> = {
    [ComposerCommandSource.Repo]: 0,
    [ComposerCommandSource.Personal]: 1,
    [ComposerCommandSource.Plugin]: 2,
    [ComposerCommandSource.AgentStorm]: 3,
    [ComposerCommandSource.Synced]: 4,
    [ComposerCommandSource.Other]: 5,
    [ComposerCommandSource.BuiltIn]: 6,
};

export function includesComposerMenuCommands(trigger: ComposerTrigger) {
    return trigger.kind === ComposerCommandKind.Command && !trigger.rangeStart;
}

const skillsByCommandList = new WeakMap<
    ReadonlyArray<Readonly<ComposerCommand>>,
    ReadonlyArray<Readonly<ComposerCommand>>
>();

/**
 * The commands `trigger`'s menu lists, best match first. A `$` menu lists only skills. A `/` menu
 * lists skills anywhere but commands only at the start of the message, where Claude Code runs
 * them.
 */
export function listComposerMenuCommands({
    commands,
    trigger,
}: Readonly<{
    commands: ReadonlyArray<Readonly<ComposerCommand>>;
    trigger: ComposerTrigger;
}>) {
    const scoreCommand = createCommandScorer(trigger.query);
    const includesCommands = includesComposerMenuCommands(trigger);
    if (!scoreCommand) {
        return commands
            .filter((command) => includesCommands || command.kind === ComposerCommandKind.Skill)
            .sort((left, right) => {
                return (
                    sourceOrder[left.source] - sourceOrder[right.source] ||
                    left.name.localeCompare(right.name)
                );
            });
    }
    const candidates = includesCommands
        ? commands
        : getOrSetFromMap(skillsByCommandList, commands, () => {
              return commands.filter((command) => command.kind === ComposerCommandKind.Skill);
          });
    return filterMap(
        candidates,
        (command) => {
            const score = scoreCommand(command);
            return score == undefined
                ? undefined
                : {
                      command,
                      score,
                      group: sourceOrder[command.source],
                  };
        },
        check.isDefined,
    )
        .sort((left, right) => {
            return (
                left.score - right.score ||
                left.group - right.group ||
                left.command.name.localeCompare(right.command.name)
            );
        })
        .map((entry) => entry.command);
}

/** An entry's name as an `@` path ends with it, with a trailing `/` for a folder. */
export function formatComposerPathEntry(entry: Readonly<ComposerPathEntry>) {
    return entry.isFolder ? `${entry.name}/` : entry.name;
}

const comparePathEntries: NonNullable<
    Parameters<ReadonlyArray<Readonly<ComposerPathEntry>>['toSorted']>[0]
> = function comparePathEntries(left, right) {
    return Number(right.isFolder) - Number(left.isFolder) || left.name.localeCompare(right.name);
};

const lowercasePathNames = new WeakMap<Readonly<ComposerPathEntry>, LowercaseText>();

/**
 * The entries `trigger`'s menu lists, best match first, then folders before files. Dot files and
 * folders show only once the query starts with a `.`.
 */
export function listComposerMenuPaths({
    entries,
    trigger,
}: Readonly<{
    entries: ReadonlyArray<Readonly<ComposerPathEntry>>;
    trigger: ComposerPathTrigger;
}>) {
    const query = createMatchQuery(trigger.query);
    if (!query) {
        return entries.filter((entry) => !entry.name.startsWith('.')).sort(comparePathEntries);
    }
    const showsDotEntries = query.text.startsWith('.');
    return filterMap(
        entries,
        (entry) => {
            if (!showsDotEntries && entry.name.startsWith('.')) {
                return undefined;
            }
            const score = scoreMatch(
                readLowercaseText(lowercasePathNames, entry, entry.name),
                query,
                nameMatchTiers,
            );
            return score == undefined
                ? undefined
                : {
                      entry,
                      score,
                  };
        },
        check.isDefined,
    )
        .sort((left, right) => {
            return left.score - right.score || comparePathEntries(left.entry, right.entry);
        })
        .map(({entry}) => entry);
}

export function hasComposerCommandSign(text: string) {
    return mentionSigns.some((sign) => text.includes(sign));
}

/**
 * Splits `text` into the words that name one of `commands`, each paired with its command, and the
 * unbroken runs of text between them. Matching follows the menu: a skill matches after either sign
 * anywhere, and a command matches only as the message's first word.
 */
export function splitComposerCommandMentions({
    text,
    commands,
}: Readonly<{
    text: string;
    commands: ReadonlyArray<Readonly<ComposerCommand>>;
}>) {
    if (!commands.length || !text) {
        return [
            {
                text,
                command: undefined,
            },
        ];
    }
    const parts = [];
    let plainTextStart = 0;
    let commandsByName: ReturnType<typeof commandNameIndexes.get>;
    for (const {0: word, 1: sign, index} of text.matchAll(mentionWordPattern)) {
        if (!sign) {
            continue;
        }
        commandsByName ||= getOrSetFromMap(commandNameIndexes, commands, () => {
            return indexCommandMentions(commands);
        });
        const matches = commandsByName.get(word.slice(sign.length));
        const command =
            index === 0 && sign === composerCommandSigns[ComposerCommandKind.Command]
                ? matches?.first
                : matches?.firstSkill;
        if (!command) {
            continue;
        }
        /**
         * The message box's highlight layer renders each part as its own text node, and a line
         * split across many text nodes measures slightly wider than the box's single run. That
         * wraps the highlights a word early and gives them a scrollbar before the box itself
         * wraps.
         */
        if (index > plainTextStart) {
            parts.push({
                text: text.slice(plainTextStart, index),
                command: undefined,
            });
        }
        parts.push({
            text: word,
            command,
        });
        plainTextStart = index + word.length;
    }
    if (plainTextStart < text.length) {
        parts.push({
            text: text.slice(plainTextStart),
            command: undefined,
        });
    }
    return parts;
}

/**
 * Replaces `trigger`'s word with `word`. With `endsWord`, also adds a space after it, reusing a
 * space already after the trigger. Returns the new text and the caret after the inserted text.
 */
function replaceComposerWord({
    text,
    trigger,
    word,
    endsWord,
}: Readonly<{
    text: string;
    trigger: ComposerTrigger | ComposerPathTrigger;
    word: string;
    endsWord: boolean;
}>) {
    const replacement = endsWord ? `${word} ` : word;
    const rangeEnd =
        endsWord && text[trigger.rangeEnd] === ' ' ? trigger.rangeEnd + 1 : trigger.rangeEnd;
    return {
        text: [
            text.slice(0, trigger.rangeStart),
            replacement,
            text.slice(rangeEnd),
        ].join(''),
        cursor: trigger.rangeStart + replacement.length,
    };
}

/**
 * Replaces `trigger`'s word with `command` and a space, reusing a space already after the word.
 * Returns the new text and the caret after the inserted space.
 */
export function insertComposerCommand({
    text,
    trigger,
    command,
}: Readonly<{
    text: string;
    trigger: ComposerTrigger;
    command: Readonly<ComposerCommand>;
}>) {
    return replaceComposerWord({
        text,
        trigger,
        word: `${composerCommandSigns[command.kind]}${command.name}`,
        endsWord: true,
    });
}

/**
 * Replaces `trigger`'s word with the `@` path to `entry`, followed by a space like
 * {@link insertComposerCommand}. With `opensFolder`, a folder gets no space, so the caret stays in
 * the word and the menu goes on to list that folder.
 */
export function insertComposerPath({
    text,
    trigger,
    entry,
    opensFolder,
}: Readonly<{
    text: string;
    trigger: ComposerPathTrigger;
    entry: Readonly<ComposerPathEntry>;
    opensFolder?: boolean | undefined;
}>) {
    return replaceComposerWord({
        text,
        trigger,
        word: `@${trigger.folder}${formatComposerPathEntry(entry)}`,
        endsWord: !(opensFolder && entry.isFolder),
    });
}

/**
 * How the message box previews picking a menu row while it's highlighted: the typed word shows as
 * `kept` followed by a faint `completion`. With `replacesTypedWord`, `kept` is `prefix` and
 * `completion` is `name`. Without it, `kept` is the typed word and `completion` finishes it, and
 * there's no hint when the typed word doesn't start that word. Unset too when the typed word
 * already is that word.
 */
export function findComposerCompletionHint({
    text,
    trigger,
    prefix,
    name,
    replacesTypedWord,
}: Readonly<{
    text: string;
    trigger: ComposerTrigger | ComposerPathTrigger;
    /** What starts the row's word and stays typed, such as a command's sign or an `@` folder. */
    prefix: string;
    /** What follows `prefix` in the row's word. */
    name: string;
    replacesTypedWord?: boolean | undefined;
}>) {
    const typed = text.slice(trigger.rangeStart, trigger.rangeEnd);
    const replacement = `${prefix}${name}`;
    if (replacesTypedWord) {
        return typed === replacement
            ? undefined
            : {
                  kept: prefix,
                  completion: name,
                  isTypedWordKept: typed === prefix,
              };
    }
    const completion = replacement.toLowerCase().startsWith(typed.toLowerCase())
        ? replacement.slice(typed.length)
        : '';
    return completion
        ? {
              kept: typed,
              completion,
              isTypedWordKept: true,
          }
        : undefined;
}
