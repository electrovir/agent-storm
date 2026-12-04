import {type CSSResult} from 'element-vir';
import {
    createSizedIcon,
    LucideBrainIcon,
    LucideCircleExclamationPointIcon,
    LucideFilePenIcon,
    LucideInfoIcon,
    LucideListTodoIcon,
    LucideLoaderIcon,
    LucideMessageCircleQuestionMarkIcon,
    LucideMessageSquareIcon,
    LucideShieldExclamationPointIcon,
    LucideShieldQuestionMarkIcon,
    LucideTerminalIcon,
    LucideWrenchIcon,
    viraThemeByKeys,
    type ViraIconSvg,
    type ViraThemeColorName,
} from 'vira';
import {
    ApprovalKind,
    ThreadItemKind,
    ThreadItemStatus,
    ThreadStatus,
    type ThreadItem,
} from '../../build-api.js';

/** How a thread's status shows in the sidebar's dot and the chat header's pill. */
export const threadStatusDisplays: Record<
    ThreadStatus,
    Readonly<{
        label: string;
        dotColor: CSSResult;
        tagColor: ViraThemeColorName;
        isPulsing: boolean;
        /** Idle threads show no pill. */
        hasTag: boolean;
    }>
> = {
    [ThreadStatus.Idle]: {
        label: 'Idle',
        dotColor: viraThemeByKeys.grey.foreground.placeholder.foreground.value,
        tagColor: 'grey',
        isPulsing: false,
        hasTag: false,
    },
    [ThreadStatus.Running]: {
        label: 'Working',
        dotColor: viraThemeByKeys.blue.foreground.body.foreground.value,
        tagColor: 'blue',
        isPulsing: true,
        hasTag: true,
    },
    [ThreadStatus.NeedsApproval]: {
        label: 'Pending approval',
        dotColor: viraThemeByKeys.yellow.foreground.header.foreground.value,
        tagColor: 'yellow',
        isPulsing: false,
        hasTag: true,
    },
    [ThreadStatus.Failed]: {
        label: 'Failed',
        dotColor: viraThemeByKeys.red.foreground.body.foreground.value,
        tagColor: 'red',
        isPulsing: false,
        hasTag: true,
    },
};

export const approvalKindLabels: Record<ApprovalKind, string> = {
    [ApprovalKind.Command]: 'Command approval',
    [ApprovalKind.FileChange]: 'File change approval',
    [ApprovalKind.Permission]: 'Permission approval',
    [ApprovalKind.Question]: 'Question',
};

export const approvalKindIcons: Record<ApprovalKind, ViraIconSvg> = {
    [ApprovalKind.Command]: LucideTerminalIcon,
    [ApprovalKind.FileChange]: LucideFilePenIcon,
    [ApprovalKind.Permission]: LucideShieldExclamationPointIcon,
    [ApprovalKind.Question]: LucideMessageCircleQuestionMarkIcon,
};

function describeWithVerbs(verbs: Readonly<Record<ThreadItemStatus, string>>, fallback: string) {
    return (item: Readonly<ThreadItem>) => {
        return [
            verbs[item.status],
            item.title || fallback,
        ].join(' ');
    };
}

/** How each kind of thread item shows as a row of a work log. */
export const workItemDisplays: Record<
    ThreadItemKind,
    Readonly<{
        icon: ViraIconSvg;
        describe(item: Readonly<ThreadItem>): string;
        /** Whether the expanded body is Markdown rather than raw output. */
        isMarkdown: boolean;
        /** Whether the body shows expanded until the user collapses it. */
        isOpenByDefault: boolean;
    }>
> = {
    [ThreadItemKind.UserMessage]: {
        icon: LucideMessageSquareIcon,
        describe(item) {
            return item.title || 'Message';
        },
        isMarkdown: true,
        isOpenByDefault: false,
    },
    [ThreadItemKind.QuestionAnswer]: {
        icon: LucideMessageSquareIcon,
        describe(item) {
            return item.title || 'Answer';
        },
        isMarkdown: true,
        isOpenByDefault: false,
    },
    [ThreadItemKind.AssistantMessage]: {
        icon: LucideMessageSquareIcon,
        describe(item) {
            return item.title || 'Response';
        },
        isMarkdown: true,
        isOpenByDefault: false,
    },
    [ThreadItemKind.Notice]: {
        icon: LucideInfoIcon,
        describe(item) {
            return item.title || 'Notice';
        },
        isMarkdown: true,
        isOpenByDefault: false,
    },
    [ThreadItemKind.Reasoning]: {
        icon: LucideBrainIcon,
        describe(item) {
            return item.status === ThreadItemStatus.InProgress ? 'Thinking' : 'Thought';
        },
        isMarkdown: true,
        isOpenByDefault: false,
    },
    [ThreadItemKind.Plan]: {
        icon: LucideListTodoIcon,
        describe(item) {
            return item.title || 'Plan';
        },
        isMarkdown: true,
        isOpenByDefault: false,
    },
    [ThreadItemKind.Command]: {
        icon: LucideTerminalIcon,
        describe: describeWithVerbs(
            {
                [ThreadItemStatus.InProgress]: 'Running',
                [ThreadItemStatus.Completed]: 'Ran',
                [ThreadItemStatus.Failed]: 'Failed',
                [ThreadItemStatus.Declined]: 'Declined',
            },
            'a command',
        ),
        isMarkdown: false,
        isOpenByDefault: false,
    },
    [ThreadItemKind.ShellCommand]: {
        icon: LucideTerminalIcon,
        /** The command itself shows in the user's bubble above. */
        describe(item) {
            return item.status === ThreadItemStatus.InProgress
                ? 'Running'
                : item.text
                  ? 'Output'
                  : 'No output';
        },
        isMarkdown: false,
        isOpenByDefault: true,
    },
    [ThreadItemKind.FileChange]: {
        icon: LucideFilePenIcon,
        describe: describeWithVerbs(
            {
                [ThreadItemStatus.InProgress]: 'Editing',
                [ThreadItemStatus.Completed]: 'Edited',
                [ThreadItemStatus.Failed]: 'Failed to edit',
                [ThreadItemStatus.Declined]: 'Declined edit to',
            },
            'files',
        ),
        isMarkdown: false,
        isOpenByDefault: false,
    },
    [ThreadItemKind.ToolCall]: {
        icon: LucideWrenchIcon,
        describe: describeWithVerbs(
            {
                [ThreadItemStatus.InProgress]: 'Calling',
                [ThreadItemStatus.Completed]: 'Called',
                [ThreadItemStatus.Failed]: 'Failed',
                [ThreadItemStatus.Declined]: 'Declined',
            },
            'a tool',
        ),
        isMarkdown: false,
        isOpenByDefault: false,
    },
};

const statusIconSize = 12;
export const workingIcon = createSizedIcon(LucideLoaderIcon, statusIconSize);
const approvalIcon = createSizedIcon(LucideShieldQuestionMarkIcon, statusIconSize);
const questionIcon = createSizedIcon(LucideMessageCircleQuestionMarkIcon, statusIconSize);
const failedIcon = createSizedIcon(LucideCircleExclamationPointIcon, statusIconSize);

/** How a thread's status shows in its sidebar row and in its project's folder row. */
export const sidebarStatusDisplays: Record<
    ThreadStatus,
    Readonly<{
        /** Idle threads show their relative time instead. */
        status?: Readonly<{
            /** Icon-only statuses show no label. */
            label: string | undefined;
            /** Explains the status on hover. */
            tooltip: string;
            icon: ViraIconSvg;
            isSpinning: boolean;
            color: ViraThemeColorName;
        }>;
        /** Receded rows dim until hovered. */
        shouldRecede: boolean;
        /** The dot on a collapsed project folder. */
        folderDot?: Readonly<{
            color: ViraThemeColorName;
            /** Screen-reader text for the dot. */
            label: string;
        }>;
    }>
> = {
    [ThreadStatus.Idle]: {
        shouldRecede: true,
    },
    [ThreadStatus.Running]: {
        status: {
            label: undefined,
            tooltip: 'The AI is working on this thread.',
            icon: workingIcon,
            isSpinning: true,
            color: 'pink',
        },
        shouldRecede: true,
        folderDot: {
            color: 'blue',
            label: ', working',
        },
    },
    [ThreadStatus.NeedsApproval]: {
        status: {
            label: 'Approval',
            tooltip: 'The AI is waiting for you to approve a command, edit, or permission.',
            icon: approvalIcon,
            isSpinning: false,
            color: 'yellow',
        },
        shouldRecede: true,
        folderDot: {
            color: 'yellow',
            label: ', needs you',
        },
    },
    [ThreadStatus.Failed]: {
        status: {
            label: 'Failed',
            tooltip:
                'The AI session ended with an error. Open the thread to see why. Your next message starts a new session.',
            icon: failedIcon,
            isSpinning: false,
            color: 'red',
        },
        shouldRecede: false,
        folderDot: {
            color: 'red',
            label: ', failed',
        },
    },
};

/** Replaces the approval status of a thread whose every pending request is a question. */
export const questionStatusDisplay = {
    ...threadStatusDisplays[ThreadStatus.NeedsApproval],
    label: 'Waiting for your answer',
};

/** Replaces the idle status in the sidebar while background tasks the agent started still run. */
export const backgroundTaskSidebarStatusDisplay: (typeof sidebarStatusDisplays)[ThreadStatus] = {
    ...sidebarStatusDisplays[ThreadStatus.Running],
    status: {
        label: undefined,
        tooltip: 'Background tasks the AI started are still running.',
        icon: workingIcon,
        isSpinning: true,
        color: 'pink',
    },
};

const questionStatusFields = {
    label: 'Question',
    icon: questionIcon,
    isSpinning: false,
    color: 'yellow',
} as const;

/**
 * Replaces the approval status in the sidebar for a thread whose every pending request is a
 * question.
 */
export const questionSidebarStatusDisplay: (typeof sidebarStatusDisplays)[ThreadStatus] = {
    ...sidebarStatusDisplays[ThreadStatus.NeedsApproval],
    status: {
        ...questionStatusFields,
        tooltip: 'The AI asked you a question and is waiting for your answer.',
    },
};

/**
 * Replaces the sidebar status of a thread one of whose side chats, or whose folder's AI Review or
 * AI Watch thread, asks a question.
 */
export const companionQuestionSidebarStatusDisplay: (typeof sidebarStatusDisplays)[ThreadStatus] = {
    ...sidebarStatusDisplays[ThreadStatus.NeedsApproval],
    status: {
        ...questionStatusFields,
        tooltip:
            "An AI Chat tab in this thread, or this folder's AI Review or AI Watch tab, asked you a question.",
    },
};

const elsewhereWorkingSidebarStatus = {
    label: undefined,
    icon: workingIcon,
    isSpinning: true,
    color: 'pink',
} as const;

/** The sidebar's spinner for a thread whose folder's AI Review or AI Watch tab still works. */
export const paneThreadSidebarStatus = {
    ...elsewhereWorkingSidebarStatus,
    tooltip: "The AI is working in this folder's AI Review or AI Watch tab.",
} as const;

/** The sidebar's spinner for a thread one of whose side chats still works. */
export const sideChatSidebarStatus = {
    ...elsewhereWorkingSidebarStatus,
    tooltip: 'An AI Chat tab in this thread is still working.',
} as const;
