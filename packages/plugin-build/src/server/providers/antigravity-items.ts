import {UsageSpeed} from '@agent-storm/plugin-usage/src/usage-api.js';
import {check} from '@augment-vir/assert';
import {createArray, getObjectTypedKeys} from '@augment-vir/common';
import {checkValidShape, defineShape, optionalShape, unknownShape} from 'object-shape-tester';
import {ApprovalDecision, ApprovalKind, ThreadItemKind, ThreadItemStatus} from '../../build-api.js';
import {formatReplacement} from './claude-items.js';
import {type ProviderItem, type ProviderUsage} from './provider-session.js';

/**
 * A `tool_call` or `tool_call_update` session update, merged over the earlier updates to the same
 * call, since an update may carry only what changed.
 */
export const acpToolCallShape = defineShape({
    toolCallId: '',
    title: optionalShape('', {
        alsoUndefined: true,
    }),
    kind: optionalShape('', {
        alsoUndefined: true,
    }),
    status: optionalShape('', {
        alsoUndefined: true,
    }),
    locations: optionalShape(
        [
            defineShape({
                path: '',
            }),
        ],
        {
            alsoUndefined: true,
        },
    ),
    content: optionalShape(
        [
            unknownShape(),
        ],
        {
            alsoUndefined: true,
        },
    ),
    rawOutput: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

const acpTextContentShape = defineShape({
    type: 'content',
    content: defineShape({
        type: 'text',
        text: '',
    }),
});

const acpDiffContentShape = defineShape({
    type: 'diff',
    path: '',
    oldText: optionalShape('', {
        alsoUndefined: true,
    }),
    newText: '',
});

/**
 * How each ACP tool kind shows in a thread and asks for approval. Any other kind is a tool call.
 * `isTitledByPath` replaces the call's own title, a path relative to wherever Antigravity runs
 * from, with the file's path.
 */
const acpToolKinds: Readonly<
    Record<
        string,
        Readonly<{itemKind: ThreadItemKind; approvalKind: ApprovalKind; isTitledByPath: boolean}>
    >
> = {
    execute: {
        itemKind: ThreadItemKind.Command,
        approvalKind: ApprovalKind.Command,
        isTitledByPath: false,
    },
    read: {
        itemKind: ThreadItemKind.ToolCall,
        approvalKind: ApprovalKind.Permission,
        isTitledByPath: true,
    },
    edit: {
        itemKind: ThreadItemKind.FileChange,
        approvalKind: ApprovalKind.FileChange,
        isTitledByPath: true,
    },
    delete: {
        itemKind: ThreadItemKind.FileChange,
        approvalKind: ApprovalKind.FileChange,
        isTitledByPath: true,
    },
    move: {
        itemKind: ThreadItemKind.FileChange,
        approvalKind: ApprovalKind.FileChange,
        isTitledByPath: true,
    },
};

const otherToolKind = {
    itemKind: ThreadItemKind.ToolCall,
    approvalKind: ApprovalKind.Permission,
    isTitledByPath: false,
};

const acpToolStatuses: Readonly<Record<string, ThreadItemStatus>> = {
    pending: ThreadItemStatus.InProgress,
    in_progress: ThreadItemStatus.InProgress,
    completed: ThreadItemStatus.Completed,
    failed: ThreadItemStatus.Failed,
};

/**
 * Same as `formatReplacement`, but without the lines both texts share at their start and end.
 * Antigravity's finished edits carry the whole file before and after.
 */
function formatChangedLines({oldText, newText}: Readonly<{oldText: string; newText: string}>) {
    const oldLines = oldText.split('\n');
    const newLines = newText.split('\n');
    const shortestLength = Math.min(oldLines.length, newLines.length);
    const firstChange = createArray(shortestLength, (index) => index).find(
        (index) => oldLines[index] !== newLines[index],
    );
    const prefixLength = firstChange ?? shortestLength;
    const suffixLimit = shortestLength - prefixLength;
    const lastChange = createArray(suffixLimit, (index) => index).find(
        (index) => oldLines.at(-1 - index) !== newLines.at(-1 - index),
    );
    const suffixLength = lastChange ?? suffixLimit;
    return formatReplacement({
        oldText: oldLines.slice(prefixLength, oldLines.length - suffixLength).join('\n'),
        newText: newLines.slice(prefixLength, newLines.length - suffixLength).join('\n'),
    });
}

const objectShape = defineShape({});

function readToolText(toolCall: Readonly<typeof acpToolCallShape.runtimeType>) {
    const content = toolCall.content || [];
    const diffs = content.filter((block) => checkValidShape(block, acpDiffContentShape));
    if (diffs.length) {
        return diffs
            .map((diff) => {
                return formatChangedLines({
                    oldText: diff.oldText || '',
                    newText: diff.newText,
                });
            })
            .join('\n');
    }
    const text = content
        .filter((block) => checkValidShape(block, acpTextContentShape))
        .map((block) => block.content.text)
        .join('\n');
    if (text) {
        return text;
    }
    return checkValidShape(toolCall.rawOutput, objectShape) &&
        !getObjectTypedKeys(toolCall.rawOutput).length
        ? ''
        : JSON.stringify(toolCall.rawOutput, undefined, 4) || '';
}

/** The thread item for an Antigravity tool call, as of every update to it so far. */
export function describeAntigravityToolCall(
    toolCall: Readonly<typeof acpToolCallShape.runtimeType>,
) {
    const kind = acpToolKinds[toolCall.kind || ''] || otherToolKind;
    return {
        providerItemId: toolCall.toolCallId,
        kind: kind.itemKind,
        title:
            (kind.isTitledByPath ? toolCall.locations?.[0]?.path : undefined) ||
            toolCall.title ||
            'A tool',
        text: readToolText(toolCall),
        status: acpToolStatuses[toolCall.status || ''] || ThreadItemStatus.InProgress,
    } satisfies ProviderItem;
}

/** What a `session/request_permission` request asks to allow. */
export function readAntigravityApprovalKind(
    toolCall: Readonly<typeof acpToolCallShape.runtimeType>,
) {
    return (acpToolKinds[toolCall.kind || ''] || otherToolKind).approvalKind;
}

/** The ACP permission option kinds each answer picks, most fitting first. */
const acpOptionKinds: Readonly<Record<ApprovalDecision, ReadonlyArray<string>>> = {
    [ApprovalDecision.Approve]: [
        'allow_once',
        'allow_always',
    ],
    [ApprovalDecision.ApproveForSession]: [
        'allow_always',
        'allow_once',
    ],
    [ApprovalDecision.Decline]: [
        'reject_once',
        'reject_always',
    ],
};

/**
 * The `session/request_permission` result for the user's answer. Options are matched by kind:
 * Antigravity's option ids (`allow`, `deny`) aren't the ACP kind names.
 */
export function createAntigravityPermissionOutcome({
    options,
    decision,
}: Readonly<{
    options: ReadonlyArray<Readonly<{optionId: string; kind: string}>>;
    decision: ApprovalDecision;
}>) {
    const option = acpOptionKinds[decision]
        .map((kind) => options.find((listed) => listed.kind === kind))
        .find(check.isDefined);
    return {
        outcome: option
            ? {
                  outcome: 'selected',
                  optionId: option.optionId,
              }
            : {
                  outcome: 'cancelled',
              },
    };
}

/** A `session/prompt` result, sent once the turn ends. */
export const acpPromptResultShape = defineShape({
    stopReason: '',
    usage: optionalShape(
        defineShape({
            /** Leaves out `cachedReadTokens`. */
            inputTokens: 0,
            /** Includes `thoughtTokens`. */
            outputTokens: 0,
            cachedReadTokens: optionalShape(0, {
                alsoUndefined: true,
            }),
            cachedWriteTokens: optionalShape(0, {
                alsoUndefined: true,
            }),
            thoughtTokens: optionalShape(0, {
                alsoUndefined: true,
            }),
        }),
        {
            alsoUndefined: true,
        },
    ),
});

/** What a turn spent, from its `session/prompt` result. Undefined when the result names no usage. */
export function readAntigravityUsage({
    result,
    model,
    dedupeKey,
}: Readonly<{
    result: Readonly<typeof acpPromptResultShape.runtimeType>;
    model: string;
    dedupeKey: string;
}>) {
    if (!result.usage) {
        return undefined;
    }
    return {
        dedupeKey,
        model,
        speed: UsageSpeed.Standard,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cacheReadTokens: result.usage.cachedReadTokens ?? 0,
        cacheWriteTokens: result.usage.cachedWriteTokens ?? 0,
        reasoningTokens: result.usage.thoughtTokens ?? 0,
    } satisfies ProviderUsage;
}
