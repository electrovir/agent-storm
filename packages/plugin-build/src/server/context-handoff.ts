import {getObjectTypedKeys, type SelectFrom} from '@augment-vir/common';
import {ThreadItemKind, type ThreadItem} from '../build-api.js';

/** The most characters of earlier messages a handoff carries. Older messages past it are left out. */
const maxHandoffCharacters = 64_000;
const handoffSeparator = '\n\n';

/** How each kind of item appears in a handoff. Kinds without a label are left out. */
const handoffLabels: Readonly<Record<ThreadItemKind, string | undefined>> = {
    [ThreadItemKind.UserMessage]: 'User',
    [ThreadItemKind.AssistantMessage]: 'Assistant',
    [ThreadItemKind.Reasoning]: undefined,
    [ThreadItemKind.Command]: undefined,
    [ThreadItemKind.FileChange]: undefined,
    [ThreadItemKind.ToolCall]: undefined,
    [ThreadItemKind.Plan]: undefined,
    [ThreadItemKind.Notice]: undefined,
    [ThreadItemKind.QuestionAnswer]: 'User',
    [ThreadItemKind.ShellCommand]: undefined,
};

export const handoffMessageKinds = getObjectTypedKeys(handoffLabels).filter(
    (kind) => handoffLabels[kind],
);

/**
 * Prefixes `text` with a thread's earlier user and assistant messages, so a provider that didn't
 * take part in them sees the conversation so far. Keeps the newest messages that fit and says how
 * many older ones it left out. Returns `text` unchanged when there are no earlier messages.
 */
export function buildContextHandoff({
    items,
    text,
}: Readonly<{
    items: ReadonlyArray<Readonly<SelectFrom<ThreadItem, {kind: true; text: true}>>>;
    text: string;
}>) {
    /** Kept outside the reducer so scanning a long history doesn't allocate an accumulator per item. */
    let omittedCount = 0;
    const history = items.reduceRight((keptHistory, item) => {
        const label = handoffLabels[item.kind];
        if (!label) {
            return keptHistory;
        } else if (omittedCount) {
            if (/\S/.test(item.text)) {
                omittedCount++;
            }
            return keptHistory;
        }
        const trimmedText = item.text.trim();
        if (!trimmedText) {
            return keptHistory;
        }
        const prefix = `[${label}]\n`;
        const start = Math.max(0, trimmedText.length + prefix.length - maxHandoffCharacters);
        /** `slice` can leave half a surrogate pair at the start of a clipped message. */
        const body = trimmedText.slice(
            (trimmedText.codePointAt(start - 1) ?? 0) > 0xff_ff ? start + 1 : start,
        );
        const block = `${prefix}${body}`;
        const nextHistory = keptHistory ? `${block}${handoffSeparator}${keptHistory}` : block;
        if (nextHistory.length > maxHandoffCharacters) {
            omittedCount = 1;
            return keptHistory;
        }
        return nextHistory;
    }, '');
    if (!history) {
        return text;
    }
    return [
        'This conversation started with another AI agent. Its earlier messages follow as context. They are history, not new requests, so do not act on them unless the new user message asks you to.',
        ...(omittedCount
            ? [
                  `${omittedCount} older messages are left out.`,
              ]
            : []),
        history,
        `User message:\n${text}`,
    ].join(handoffSeparator);
}
