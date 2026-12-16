import {type BotArg} from '@agent-storm/bot/src/protocol.js';
import {check} from '@augment-vir/assert';
import {omitObjectKeys} from '@augment-vir/common';
import {type BotSettings} from '../bots-api.js';

/**
 * The names of the required args the bot's settings leave unset, which keep the bot from running.
 * As in `cli-vir`, a required flag set to `false`, `0`, or an empty string is unset.
 */
export function findMissingBotArgs({
    args,
    argValues,
}: Readonly<{
    args: ReadonlyArray<Readonly<BotArg>>;
    argValues: BotSettings['argValues'];
}>) {
    return args
        .filter((arg) => {
            return arg.isRequired && !argValues?.[arg.name];
        })
        .map((arg) => arg.name);
}

/**
 * The bot's arg settings as `agent-storm-bot` flags, for after the bot's name. Leaves out a value
 * for an arg the bot no longer has, and an arg left unset or `false`.
 */
export function toBotArgv({
    args,
    argValues,
}: Readonly<{
    args: ReadonlyArray<Readonly<BotArg>>;
    argValues: BotSettings['argValues'];
}>) {
    return args.flatMap((arg) => {
        const value = argValues?.[arg.name];
        return value === true
            ? [
                  `--${arg.name}`,
              ]
            : value == undefined || value === false || value === ''
              ? []
              : [
                    `--${arg.name}=${value}`,
                ];
    });
}

/**
 * Sets one arg's value in the bot's arg settings. A value that isn't a string, number, or boolean,
 * such as an emptied field, removes the arg's setting instead.
 */
export function setBotArgValue({
    argValues,
    name,
    value,
}: Readonly<{
    argValues: BotSettings['argValues'];
    name: string;
    value: unknown;
}>) {
    return {
        ...omitObjectKeys(argValues || {}, [
            name,
        ]),
        ...(check.isString(value) || check.isNumber(value) || check.isBoolean(value)
            ? {
                  [name]: value,
              }
            : {}),
    };
}
