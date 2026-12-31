import {
    defineAppElement,
    matchesShortcut,
    spinAnimationCss,
    spinKeyframesCss,
    withShortcutHint,
    type HourCycle,
    type KeyboardShortcut,
} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {extractEventTarget} from '@augment-vir/web';
import {
    classMap,
    css,
    defineElementEvent,
    guard,
    html,
    keyed,
    listen,
    nothing,
    onResize,
} from 'element-vir';
import {
    createAnchoredPopoverStyles,
    createSizedIcon,
    LucideArchiveIcon,
    LucideArrowUpIcon,
    LucideFileIcon,
    LucideFlagIcon,
    LucideFolderIcon,
    LucideGitBranchPlusIcon,
    LucideGitForkIcon,
    LucideLoaderCircleIcon,
    LucidePlusIcon,
    LucideSquareIcon,
    LucideXIcon,
    popover,
    PopoverManager,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    ViraSize,
    ViraTag,
    viraThemeByKeys,
} from 'vira';
import {
    ComposerCommandKind,
    findMcpTargetKey,
    type AiProvider,
    type AuthScope,
    type ChatThreadId,
    type ComposerCommand,
    type ComposerPathEntry,
    type McpTarget,
    type ReasoningEffort,
    type RuntimeMode,
} from '../../build-api.js';
import {
    composerCommandSigns,
    describeComposerCommandOrigin,
    detectComposerMenuTrigger,
    findComposerCompletionHint,
    formatComposerPathEntry,
    hasComposerCommandSign,
    includesComposerMenuCommands,
    insertComposerCommand,
    insertComposerPath,
    listComposerMenuCommands,
    listComposerMenuPaths,
    measureShellCommandPrefix,
    splitComposerCommandMentions,
} from '../../util/composer-commands.js';
import {type composerShortcutActions} from '../../util/composer-shortcuts.js';
import {collectDroppedFiles} from '../../util/file-drop.js';
import {toMessageAttachment, type AttachmentGallery} from '../../util/message-attachments.js';
import {attachmentCardStyles, renderAttachmentCardContent} from './attachment-card.js';
import {probeComposerScroll} from './composer-scroll-probe.js';
import {VirAiChatAuthPicker} from './vir-ai-chat-auth-picker.element.js';
import {
    findCommandMentionColor,
    sourceTagColors,
    VirAiChatCommandMenu,
    type ComposerMenuRow,
} from './vir-ai-chat-command-menu.element.js';
import {VirAiChatMcp} from './vir-ai-chat-mcp.element.js';
import {VirAiChatModelPicker, type ModelSelection} from './vir-ai-chat-model-picker.element.js';
import {VirAiChatPermissions} from './vir-ai-chat-permissions.element.js';

const sendIcon = createSizedIcon(LucideArrowUpIcon, 16);
const stopIcon = createSizedIcon(LucideSquareIcon, 12);
const archiveIcon = createSizedIcon(LucideArchiveIcon, 16);
const forkIcon = createSizedIcon(LucideGitForkIcon, 16);
const worktreeIcon = createSizedIcon(LucideGitBranchPlusIcon, 16);
const attachIcon = createSizedIcon(LucidePlusIcon, 16);
const priorityIcon = createSizedIcon(LucideFlagIcon, 16);
const removeIcon = createSizedIcon(LucideXIcon, 12);
const uploadingIcon = createSizedIcon(LucideLoaderCircleIcon, 20);
const folderIcon = createSizedIcon(LucideFolderIcon, 14);
const fileIcon = createSizedIcon(LucideFileIcon, 14);

const mentionMarksByCommand = new WeakMap<
    Readonly<ComposerCommand>,
    Map<string, ReturnType<typeof html>>
>();

const caretParsesByComposer = new WeakMap<
    HTMLElement,
    Readonly<{
        text: string;
        caret: number;
        canOpen: boolean;
        shellPrefixLength: number;
        found: ReturnType<typeof detectComposerMenuTrigger>;
    }>
>();

function readComposerCaret({
    host,
    text,
    caret,
    canOpen,
}: Readonly<{
    host: HTMLElement;
    text: string;
    caret: number;
    canOpen: boolean;
}>) {
    const cached = caretParsesByComposer.get(host);
    const sameDraft = cached?.text === text;
    if (
        sameDraft &&
        (cached.shellPrefixLength ||
            (cached.canOpen === canOpen && (!canOpen || cached.caret === caret)))
    ) {
        return cached;
    }
    const shellPrefixLength = sameDraft
        ? cached.shellPrefixLength
        : measureShellCommandPrefix(text);
    const parsed = {
        text,
        caret,
        canOpen,
        shellPrefixLength,
        found:
            canOpen && !shellPrefixLength
                ? detectComposerMenuTrigger({
                      text,
                      cursor: caret,
                  })
                : undefined,
    };
    caretParsesByComposer.set(host, parsed);
    return parsed;
}

type CachedMenu<Item> = Readonly<{
    rankingKey: string;
    items: ReadonlyArray<Readonly<Item>>;
    rows: ReadonlyArray<Readonly<ComposerMenuRow>>;
}>;

/** The menu rows depend on ranking inputs. Insertion uses the live trigger range. */
function createMenuReader<Item extends object>(toRow: (item: Readonly<Item>) => ComposerMenuRow) {
    const menusByList = new WeakMap<
        ReadonlyArray<Readonly<Item>>,
        Readonly<{
            latest: CachedMenu<Item>;
            previous: CachedMenu<Item> | undefined;
        }>
    >();
    const rowsByItem = new WeakMap<Readonly<Item>, Readonly<ComposerMenuRow>>();

    function readRow(item: Readonly<Item>) {
        const cached = rowsByItem.get(item);
        if (cached) {
            return cached;
        }
        const row = toRow(item);
        rowsByItem.set(item, row);
        return row;
    }

    return function readMenu({
        source,
        rankingKey,
        list,
    }: Readonly<{
        source: ReadonlyArray<Readonly<Item>>;
        rankingKey: string;
        list: (source: ReadonlyArray<Readonly<Item>>) => ReadonlyArray<Readonly<Item>>;
    }>) {
        const menus = menusByList.get(source);
        if (menus?.latest.rankingKey === rankingKey) {
            return menus.latest;
        } else if (menus?.previous?.rankingKey === rankingKey) {
            menusByList.set(source, {
                latest: menus.previous,
                previous: menus.latest,
            });
            return menus.previous;
        }
        const cached = menus?.latest;
        const items = list(source);
        const menu =
            cached?.items.length === items.length &&
            items.every((item, index) => item === cached.items[index])
                ? {
                      ...cached,
                      rankingKey,
                  }
                : {
                      rankingKey,
                      items,
                      rows: items.map(readRow),
                  };
        menusByList.set(source, {
            latest: menu,
            previous: cached,
        });
        return menu;
    };
}

function toCommandMenuRow(command: Readonly<ComposerCommand>): ComposerMenuRow {
    return {
        label: `${composerCommandSigns[command.kind]}${command.name}`,
        description: command.description,
        tag: {
            text: describeComposerCommandOrigin(command),
            color: sourceTagColors[command.source],
        },
    };
}

function toPathMenuRow(entry: Readonly<ComposerPathEntry>): ComposerMenuRow {
    return {
        label: formatComposerPathEntry(entry),
        icon: entry.isFolder ? folderIcon : fileIcon,
    };
}

const readCommandMenu = createMenuReader(toCommandMenuRow);
const readPathMenu = createMenuReader(toPathMenuRow);

function renderActionTooltip(
    label: string,
    shortcuts?: ReadonlyArray<KeyboardShortcut> | undefined,
) {
    return guard(
        [
            label,
            shortcuts,
        ],
        () => {
            return tooltip(shortcuts ? withShortcutHint(label, shortcuts) : label);
        },
    );
}

const composersWithPendingFooterFit = new WeakSet<HTMLElement>();
const composersWithZeroWidthFooters = new WeakSet<HTMLElement>();

/** Footer classes that hide a chip's label, applied in order until the footer controls fit. */
const footerLabelHidingClasses = [
    'hide-auth-label',
    'hide-model-label',
];

/**
 * Hides the auth label, then the model label, only as far as needed for the footer controls to fit
 * beside the actions. Icons and buttons always stay.
 */
function fitFooterLabels(footer: Element) {
    const controls = assertWrap.isDefined(footer.querySelector('.controls'));
    footer.classList.remove(...footerLabelHidingClasses);
    /**
     * The model label otherwise shrinks into an ellipsis, so the controls would never overflow and
     * there would be nothing to measure.
     */
    footer.classList.add('measuring');
    footerLabelHidingClasses.some((labelHidingClass) => {
        if (controls.scrollWidth <= controls.clientWidth) {
            return true;
        }
        footer.classList.add(labelHidingClass);
        return false;
    });
    footer.classList.remove('measuring');
}

/**
 * A paste with more lines than this, or at least `minPastedAttachmentLength` characters, becomes a
 * text file attachment instead of landing in the box.
 */
const maxInlinePasteLines = 2;
const minPastedAttachmentLength = 200;

/** A file attached to the unsent message, shown as a card above the message box. */
export type ComposerAttachment = {
    id: string;
    name: string;
    /** Short label on a non-image card, such as the file's extension. Empty for none. */
    tag: string;
    /** Where the upload landed. Unset while it uploads. */
    path: string | undefined;
    /** A data URL, set for images to show as a thumbnail. */
    imageUrl: string | undefined;
    /** The start of the text, set for pasted text to show instead of the file name. */
    textPreview: string | undefined;
};

/**
 * The message box under a chat. Its `shortcuts` send, send from a new worktree when that button is
 * shown, and archive; the worktree one sends normally when that button isn't shown. While the
 * thread runs and the box is empty, Stop takes the send button's place. With a
 * `questionActionLabel`, the box holds a custom answer and the send button moves through the
 * questions instead. Pasted files are emitted as `filesPicked`, and a long paste as `textPasted`,
 * rather than typed into the box. Hovering an uploaded paste's card swaps its tag for a button that
 * emits `attachmentExpanded`. A `/` or `$` word at the caret opens a menu of `commands` above the
 * box, and asks for them with `commandsRequested`. An `@` word opens a menu of the files and
 * folders in `pathListing`, and asks for the folder it names with `pathsRequested`.
 */
export const VirAiChatComposer = defineAppElement<{
    text: string;
    /** Messages already sent, oldest first, that Up and Down step through like a shell history. */
    history: ReadonlyArray<string>;
    placeholder: string;
    isRunning: boolean;
    /** Disables Send, Stop, Fork, and Archive, including their keyboard shortcuts. */
    isBusy: boolean;
    /** Shows the fork and archive buttons beside send. */
    hasReply: boolean;
    /** Shows a button beside send that sends the message from a new worktree. */
    canSendInWorktree: boolean;
    /** Shown above the message box. A message with only attachments can still be sent. */
    attachments: ReadonlyArray<Readonly<ComposerAttachment>>;
    provider: AiProvider;
    /** As on `ModelSelection`. */
    customProviderId: string | undefined;
    /** Empty for the provider's default model. */
    model: string;
    /** Unset for the model's default effort. */
    effort: ReasoningEffort | undefined;
    /** Unset for standard speed. */
    speedTier: string | undefined;
    isUltracodeEnabled: boolean;
    runtimeMode: RuntimeMode;
    /** As the auth picker's `candidateIds`, for each provider. */
    authCandidateIds: Readonly<Record<AiProvider, ReadonlyArray<string | undefined>>>;
    /** The tab whose threads the auth pickers offer methods for. */
    authScope: AuthScope;
    /** Unset for a draft. */
    threadId: ChatThreadId | undefined;
    /** Whether the thread this message creates starts as a priority. Unset hides the flag button. */
    isPriority: boolean | undefined;
    /** The folder whose MCP servers a draft thread shows, before the thread has an ID. */
    mcpFolder: string | undefined;
    /** The provider's commands and skills, for the `/` and `$` menu. Unset while they load. */
    commands: ReadonlyArray<Readonly<ComposerCommand>> | undefined;
    /** The entries of the folder an `@` word last asked for. Unset or `entries` unset while loading. */
    pathListing:
        | Readonly<{
              /** As the `@` word typed it, relative to the thread's folder. */
              folder: string;
              entries: ReadonlyArray<Readonly<ComposerPathEntry>> | undefined;
          }>
        | undefined;
    /** Focuses the message box each time this turns on. */
    isShown: boolean;
    /** Opens the chips' menus in modals instead of popovers. */
    isMobile: boolean;
    shortcuts: Readonly<
        Record<keyof typeof composerShortcutActions, ReadonlyArray<KeyboardShortcut>>
    >;
    /** Labels the send button while a question waits. */
    questionActionLabel: string | undefined;
    /** A selected answer can be submitted with an empty message box. */
    canSubmitQuestion: boolean;
    /** For the plan usage's reset times. */
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-ai-chat-composer',
    events: {
        textChange: defineElementEvent<string>(),
        submitted: defineElementEvent<string>(),
        worktreeSubmitted: defineElementEvent<string>(),
        stopRequested: defineElementEvent<void>(),
        archiveRequested: defineElementEvent<void>(),
        forkRequested: defineElementEvent<void>(),
        modelChange: defineElementEvent<ModelSelection>(),
        runtimeModeChange: defineElementEvent<RuntimeMode>(),
        /** Undefined to follow the folder's or global default. */
        authMethodChange: defineElementEvent<string | undefined>(),
        priorityChange: defineElementEvent<boolean>(),
        filesPicked: defineElementEvent<ReadonlyArray<File>>(),
        textPasted: defineElementEvent<string>(),
        /** The removed attachment's id. */
        attachmentRemoved: defineElementEvent<string>(),
        /** An uploaded paste's card asked to put its text back in the message box. */
        attachmentExpanded: defineElementEvent<Readonly<{id: string; path: string}>>(),
        /** An uploaded attachment was clicked. */
        attachmentOpened: defineElementEvent<Readonly<AttachmentGallery>>(),
        /** The command menu opened, so `commands` should be read again. */
        commandsRequested: defineElementEvent<void>(),
        /** An `@` word named a folder, as typed, so `pathListing` should list it. */
        pathsRequested: defineElementEvent<string>(),
    },
    state() {
        return {
            wasShown: false,
            /** The `history` entry shown in the box. Unset while not stepping through history. */
            historyIndex: undefined as number | undefined,
            /** The unsent text to put back when Down steps past the newest `history` entry. */
            historyDraft: '',
            isFocused: false,
            isMcpOpen: false,
            /** Opens the command menu above the message box while there's a menu trigger. */
            commandMenuPopover: new PopoverManager(),
            caret: 0,
            /** The `rangeStart` of the menu trigger the user closed the menu on, `/`, `$`, or `@`. */
            dismissedTriggerStart: undefined as number | undefined,
            /** The highlighted menu row, for the trigger word as `menuKey` names it. */
            activeMenuRow: {
                menuKey: '',
                index: 0,
            },
        };
    },
    styles: css`
        ${spinKeyframesCss}

        :host {
            display: block;
            position: relative;
            z-index: 30;
        }

        ${createAnchoredPopoverStyles({
            selector: css`.command-menu-popover`,
            fallbacks: [
                {
                    name: 'vir-ai-chat-command-menu-below',
                    styles: css``,
                    flipBlock: true,
                },
            ],
        })}

        .command-menu-popover {
            position-area: block-start;
            width: anchor-size(width);
            margin-bottom: 6px;
        }

        .composer {
            display: flex;
            flex-direction: column;
            width: 100%;
            box-sizing: border-box;
            border-radius: 16px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};

            &:focus-within {
                border-color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }
        }

        .attachments {
            display: flex;
            gap: 8px;
            padding: 12px 12px 0;
            overflow-x: auto;
        }

        ${attachmentCardStyles}

        .attachment {
            /** Lets the remove button hang over the card's corner. */
            overflow: visible;

            & img {
                border-radius: inherit;
            }

            &.uploaded {
                cursor: pointer;
            }

            &.uploading > :not(.status, .remove) {
                opacity: 0.4;
            }

            & .status {
                position: absolute;
                inset: 0;
                display: flex;
                align-items: center;
                justify-content: center;

                & ${ViraIcon} {
                    ${spinAnimationCss}
                }
            }

            & .remove {
                position: absolute;
                top: -8px;
                right: -8px;
                width: 22px;
                height: 22px;
                opacity: 0;
                ${ViraButton.cssVars['vira-button-border-radius'].name}: 50%;
            }

            & .expand {
                position: absolute;
                bottom: 8px;
                left: 8px;
                opacity: 0;
            }

            &:hover .remove,
            &:focus-within .remove,
            &:hover .expand,
            &:focus-within .expand {
                opacity: 1;
            }

            &.expandable:is(:hover, :focus-within) ${ViraTag} {
                visibility: hidden;
            }

            @media (hover: none) {
                & .remove,
                & .expand {
                    opacity: 1;
                }

                &.expandable ${ViraTag} {
                    visibility: hidden;
                }
            }
        }

        .editor {
            position: relative;

            &.previewing {
                & .highlights,
                & mark {
                    color: inherit;
                }

                & textarea {
                    color: transparent;
                    caret-color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
                }
            }

            /** The caret would sit inside the hint that replaces the typed word. */
            &.replacing textarea {
                caret-color: transparent;
            }

            &.shell {
                & textarea,
                & .highlights {
                    font-family: monospace;
                }

                & .highlights {
                    color: inherit;
                }

                & textarea {
                    color: transparent;
                    caret-color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
                }

                & .shell-marker {
                    color: ${viraThemeByKeys.red.foreground.body.foreground.value};
                    font-weight: bold;
                }
            }
        }

        textarea,
        .highlights {
            box-sizing: border-box;
            width: 100%;
            padding: 12px 14px 6px;
            font: inherit;
            font-size: 16px;
            white-space: pre-wrap;
            overflow-wrap: break-word;
            overflow-y: auto;

            @media (min-width: 640px) {
                padding: 14px 16px 8px;
                font-size: 14px;
            }
        }

        .highlights {
            position: absolute;
            inset: 0;
            color: transparent;
            pointer-events: none;

            & mark {
                color: transparent;
                border-radius: 4px;
            }

            & .completion-hint {
                color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            }
        }

        textarea {
            position: relative;
            display: block;
            field-sizing: content;
            min-height: 2em;
            max-height: 208px;

            @media (min-width: 640px) {
                min-height: 3.5em;
            }
            color: inherit;
            background: none;
            border: none;
            outline: none;
            resize: none;

            &::placeholder {
                color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            }
        }

        .footer {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            padding: 0 8px 8px;

            &.measuring .controls > * {
                flex-shrink: 0;
            }

            &.hide-auth-label ${VirAiChatAuthPicker}::part(label),
            &.hide-model-label ${VirAiChatModelPicker}::part(label) {
                display: none;
            }
        }

        .controls {
            display: flex;
            align-items: center;
            gap: 2px;
            min-width: 0;

            & ${VirAiChatModelPicker}, & ${VirAiChatAuthPicker} {
                flex-shrink: 1;
            }
        }

        .actions {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 12px;
        }

        .action {
            flex-shrink: 0;
            width: 32px;
            height: 32px;
            ${ViraButton.cssVars['vira-button-border-radius'].name}: 50%;

            &.labeled {
                width: auto;
                ${ViraButton.cssVars['vira-button-border-radius'].name}: 16px;
            }

            &.stop {
                ${ViraButton.cssVars['vira-button-border-width'].name}: 0;
                ${ViraButton.cssVars['vira-button-disabled-text-color'].name}: ${viraThemeByKeys
                    .grey.foreground.placeholder.foreground.value};
                ${ViraButton.cssVars['vira-button-disabled-background-color']
                    .name}: ${viraThemeByKeys.grey['behind-fg']['small-body'].background.value};
                ${ViraButton.cssVars['vira-button-text-color'].name}: ${viraThemeByKeys.red[
                    'on-self'
                ].body.foreground.value};
                ${ViraButton.cssVars['vira-button-background-color'].name}: ${viraThemeByKeys.red[
                    'on-self'
                ].body.background.value};
                ${ViraButton.cssVars['vira-button-hover-text-color'].name}: ${viraThemeByKeys.red[
                    'on-self'
                ].body.foreground.value};
                ${ViraButton.cssVars['vira-button-hover-background-color'].name}: ${viraThemeByKeys
                    .red['on-self'].body.background.value};
                ${ViraButton.cssVars['vira-button-active-text-color'].name}: ${viraThemeByKeys.red[
                    'on-self'
                ].body.foreground.value};
                ${ViraButton.cssVars['vira-button-active-background-color'].name}: ${viraThemeByKeys
                    .red['on-self'].body.background.value};
            }
        }
    `,
    render({inputs, state, updateState, dispatch, events, host}) {
        if (inputs.isShown !== state.wasShown) {
            updateState({
                wasShown: inputs.isShown,
            });
            if (inputs.isShown) {
                requestAnimationFrame(() => {
                    host.shadowRoot.querySelector('textarea')?.focus();
                });
            }
        }
        const draftText = inputs.text;
        const attachments = inputs.attachments;
        const questionActionLabel = inputs.questionActionLabel;
        const hasContent = !!attachments.length || /\S/.test(draftText);
        const canSend =
            (questionActionLabel ? inputs.canSubmitQuestion : hasContent) && !inputs.isBusy;
        const showsStop = !questionActionLabel && inputs.isRunning && !hasContent;

        function readMcpTarget() {
            const folder = inputs.mcpFolder;
            if (folder != undefined) {
                return {
                    provider: inputs.provider,
                    folder,
                };
            }
            const threadId = inputs.threadId;
            return threadId == undefined
                ? undefined
                : {
                      threadId,
                  };
        }

        function stop() {
            if (inputs.isBusy) {
                return;
            }
            dispatch(
                new events.stopRequested({
                    detail: undefined,
                }),
            );
        }

        /**
         * Whether the caret sits on the box's top (or bottom) visual line, counting lines that soft
         * wrap. Measures a hidden copy of the box with the text up to the caret: the caret is on
         * the top line when that text is no taller than an empty box, and on the bottom line when
         * it is as tall as the whole text.
         */
        function isCaretOnEdgeLine({
            textarea,
            isTop,
        }: Readonly<{
            textarea: HTMLTextAreaElement;
            isTop: boolean;
        }>) {
            const text = textarea.value;
            const caret = textarea.selectionStart;
            if (caret === (isTop ? 0 : text.length)) {
                return true;
            } else if (
                isTop ? text.lastIndexOf('\n', caret - 1) >= 0 : text.includes('\n', caret)
            ) {
                return false;
            }
            const measurer = document.createElement('textarea');
            measurer.setAttribute('aria-hidden', 'true');
            measurer.tabIndex = -1;
            measurer.style.cssText = [
                'position: absolute',
                'visibility: hidden',
                'pointer-events: none',
                'field-sizing: fixed',
                'min-height: 0',
                'max-height: none',
                'height: 0',
                `width: ${textarea.offsetWidth}px`,
            ].join(';');
            textarea.after(measurer);

            function measureHeight(text: string) {
                measurer.value = text;
                return measurer.scrollHeight;
            }

            const beforeCaretHeight = measureHeight(text.slice(0, caret));
            const edgeHeight = measureHeight(isTop ? '' : text);
            measurer.remove();
            return beforeCaretHeight === edgeHeight;
        }

        /**
         * Swaps the box's text for the previous or next `history` entry once the caret sits on the
         * first or last line, like Up and Down in the Claude Code CLI. Returns whether it did.
         */
        function stepHistory({
            textarea,
            isOlder,
        }: Readonly<{
            textarea: HTMLTextAreaElement;
            isOlder: boolean;
        }>) {
            const caret = textarea.selectionStart;
            const nextIndex = (state.historyIndex ?? inputs.history.length) + (isOlder ? -1 : 1);
            if (
                nextIndex < 0 ||
                nextIndex > inputs.history.length ||
                textarea.selectionEnd !== caret ||
                !isCaretOnEdgeLine({
                    textarea,
                    isTop: isOlder,
                })
            ) {
                return false;
            }
            const isDraft = nextIndex === inputs.history.length;
            const text = isDraft ? state.historyDraft : inputs.history[nextIndex] || '';
            updateState({
                historyIndex: isDraft ? undefined : nextIndex,
                historyDraft: state.historyIndex == undefined ? textarea.value : state.historyDraft,
            });
            /**
             * Set here so the caret can move now. The `.value` binding then writes the same text,
             * which leaves the caret alone.
             */
            textarea.value = text;
            const caretTarget = isOlder ? 0 : text.length;
            textarea.setSelectionRange(caretTarget, caretTarget);
            dispatch(
                new events.textChange({
                    detail: text,
                }),
            );
            return true;
        }

        function findTrigger({
            text,
            caret,
            isFocused,
        }: Readonly<{
            text: string;
            caret: number;
            isFocused: boolean;
        }>) {
            /** Up and Down step through history then, which an open menu would take over. */
            const isSteppingHistory = state.historyIndex != undefined;
            /** A shell command's paths would open the menu, and it has no commands to complete. */
            const {shellPrefixLength, found} = readComposerCaret({
                host,
                text,
                caret,
                canOpen: isFocused && !isSteppingHistory,
            });
            const foundTrigger = found && ('trigger' in found ? found.trigger : found.pathTrigger);
            return {
                shellPrefixLength,
                trigger: found && 'trigger' in found ? found.trigger : undefined,
                pathTrigger: found && 'pathTrigger' in found ? found.pathTrigger : undefined,
                isDismissed:
                    !!foundTrigger && foundTrigger.rangeStart === state.dismissedTriggerStart,
            };
        }

        const {
            shellPrefixLength,
            isDismissed,
            trigger: commandAtCaret,
            pathTrigger: pathAtCaret,
        } = findTrigger({
            text: draftText,
            caret: state.caret,
            isFocused: state.isFocused,
        });
        const trigger = isDismissed ? undefined : commandAtCaret;
        const pathTrigger = isDismissed ? undefined : pathAtCaret;
        const menuTrigger = trigger || pathTrigger;
        const commandMenu =
            trigger && inputs.commands
                ? readCommandMenu({
                      source: inputs.commands,
                      rankingKey: `${includesComposerMenuCommands(trigger)}:${trigger.query}`,
                      list(commands) {
                          return listComposerMenuCommands({
                              commands,
                              trigger,
                          });
                      },
                  })
                : undefined;
        /** A listing of another folder stays out, and the menu shows it loading. */
        const pathListing = pathTrigger && inputs.pathListing;
        const pathEntries =
            pathListing?.folder === pathTrigger?.folder ? pathListing?.entries : undefined;
        const pathMenu =
            pathTrigger && pathEntries
                ? readPathMenu({
                      source: pathEntries,
                      rankingKey: pathTrigger.query,
                      list(entries) {
                          return listComposerMenuPaths({
                              entries,
                              trigger: pathTrigger,
                          });
                      },
                  })
                : undefined;
        const menuRows = trigger ? commandMenu?.rows : pathMenu?.rows;
        const menuKey = trigger
            ? `${trigger.rangeStart}:${trigger.kind}:${trigger.query}`
            : pathTrigger
              ? `${pathTrigger.rangeStart}:@:${pathTrigger.folder}${pathTrigger.query}`
              : '';
        const activeMenuIndex =
            state.activeMenuRow.menuKey === menuKey
                ? Math.min(state.activeMenuRow.index, (menuRows?.length || 1) - 1)
                : 0;
        const activeMenuCommand = commandMenu?.items[activeMenuIndex];
        const activeMenuPath = pathMenu?.items[activeMenuIndex];
        const activeMenuWord = activeMenuCommand
            ? {
                  prefix: composerCommandSigns[activeMenuCommand.kind],
                  name: activeMenuCommand.name,
              }
            : activeMenuPath && pathTrigger
              ? {
                    prefix: `@${pathTrigger.folder}`,
                    name: formatComposerPathEntry(activeMenuPath),
                }
              : undefined;
        const completionHint =
            menuTrigger && activeMenuWord
                ? findComposerCompletionHint({
                      text: draftText,
                      trigger: menuTrigger,
                      ...activeMenuWord,
                      /** Typing finishes the top row's name. Moving to a row previews it whole. */
                      replacesTypedWord: state.activeMenuRow.menuKey === menuKey,
                  })
                : undefined;

        /**
         * Follows the caret, and asks for the commands, or the `@` word's folder, again each time
         * the menu opens or the `@` word names another folder.
         */
        function trackCaret(textarea: Readonly<HTMLTextAreaElement>, isFocused: boolean) {
            const caret = textarea.selectionStart;
            const next = findTrigger({
                text: textarea.value,
                caret,
                isFocused,
            });
            if (next.trigger && !next.isDismissed && !trigger) {
                dispatch(
                    new events.commandsRequested({
                        detail: undefined,
                    }),
                );
            }
            if (
                next.pathTrigger &&
                !next.isDismissed &&
                next.pathTrigger.folder !== pathTrigger?.folder
            ) {
                dispatch(
                    new events.pathsRequested({
                        detail: next.pathTrigger.folder,
                    }),
                );
            }
            const dismissedTriggerStart = next.isDismissed
                ? state.dismissedTriggerStart
                : undefined;
            if (
                caret !== state.caret ||
                isFocused !== state.isFocused ||
                dismissedTriggerStart !== state.dismissedTriggerStart
            ) {
                updateState({
                    caret,
                    isFocused,
                    dismissedTriggerStart,
                });
            }
        }

        /** Puts `inserted` in the box and returns its text. */
        function applyInsertion(inserted: Readonly<{text: string; cursor: number}>) {
            const textarea = host.shadowRoot.querySelector('textarea');
            /**
             * Setting the box's value before the new `text` comes back keeps the caret where it's
             * put here: the binding then sets the same value, which doesn't move the caret.
             */
            if (textarea) {
                textarea.value = inserted.text;
                textarea.focus();
                textarea.setSelectionRange(inserted.cursor, inserted.cursor);
                /** Opening a folder keeps the menu open on it, which needs that folder's listing. */
                trackCaret(textarea, true);
            } else {
                updateState({
                    caret: inserted.cursor,
                });
            }
            dispatch(
                new events.textChange({
                    detail: inserted.text,
                }),
            );
            return inserted.text;
        }

        /**
         * Picks the menu row at `index`. With `isEnter`, a command also sends the message, and a
         * folder ends the `@` word instead of opening the folder in the menu.
         */
        function pickMenuRow({index, isEnter}: Readonly<{index: number; isEnter: boolean}>) {
            const command = commandMenu?.items[index];
            const entry = pathMenu?.items[index];
            if (trigger && command) {
                const text = applyInsertion(
                    insertComposerCommand({
                        text: inputs.text,
                        trigger,
                        command,
                    }),
                );
                if (isEnter) {
                    submit({
                        isInWorktree: false,
                        text,
                    });
                }
            } else if (pathTrigger && entry) {
                applyInsertion(
                    insertComposerPath({
                        text: inputs.text,
                        trigger: pathTrigger,
                        entry,
                        opensFolder: !isEnter,
                    }),
                );
            }
        }

        function moveMenuRow(offset: number) {
            const count = menuRows?.length || 0;
            updateState({
                activeMenuRow: {
                    menuKey,
                    index: (activeMenuIndex + offset + count) % count,
                },
            });
        }

        /**
         * `text` defaults to `inputs.text`, which still lacks a command picked by this same
         * keypress.
         */
        function submit({
            isInWorktree,
            text = inputs.text,
        }: Readonly<{
            isInWorktree: boolean;
            text?: string | undefined;
        }>) {
            if (!canSend) {
                return;
            }
            updateState({
                historyIndex: undefined,
            });
            const detail = text.trim();
            /** Claude Code answers `/mcp` with only a count of its servers. */
            if (
                !isInWorktree &&
                !inputs.attachments.length &&
                detail === '/mcp' &&
                readMcpTarget()
            ) {
                dispatch(
                    new events.textChange({
                        detail: '',
                    }),
                );
                updateState({
                    isMcpOpen: true,
                });
                return;
            }
            dispatch(
                isInWorktree
                    ? new events.worktreeSubmitted({
                          detail,
                      })
                    : new events.submitted({
                          detail,
                      }),
            );
        }

        function fork() {
            if (!inputs.hasReply || inputs.isBusy) {
                return;
            }
            dispatch(
                new events.forkRequested({
                    detail: undefined,
                }),
            );
        }

        function archive() {
            if (!inputs.hasReply || inputs.isBusy) {
                return;
            }
            dispatch(
                new events.archiveRequested({
                    detail: undefined,
                }),
            );
        }

        function renderAttachmentCard(attachment: Readonly<ComposerAttachment>) {
            const path = attachment.path;
            const isExpandable = !!path && attachment.textPreview != undefined;
            return html`
                <div
                    class=${classMap({
                        attachment: true,
                        image: !!attachment.imageUrl,
                        uploading: !path,
                        uploaded: !!path,
                        expandable: isExpandable,
                    })}
                    ${tooltip(attachment.name)}
                    ${listen('click', () => {
                        if (!path) {
                            return;
                        }
                        /**
                         * This card is wrapped in `guard([attachment])`, so it can outlive the render that
                         * created it. Read the live `host.instanceInputs`, not the render's `inputs`, to
                         * see the current attachments.
                         */
                        const paths: string[] = [];
                        let index = -1;
                        host.instanceInputs.attachments.forEach(({path: uploadedPath}) => {
                            if (uploadedPath) {
                                if (index < 0 && uploadedPath === path) {
                                    index = paths.length;
                                }
                                paths.push(uploadedPath);
                            }
                        });
                        if (index < 0) {
                            return;
                        }
                        dispatch(
                            new events.attachmentOpened({
                                detail: {
                                    attachments: paths.map(toMessageAttachment),
                                    index,
                                },
                            }),
                        );
                    })}
                >
                    ${renderAttachmentCardContent(attachment)}
                    ${isExpandable
                        ? html`
                              <${ViraButton.assign({
                                  text: 'Expand',
                                  buttonSize: ViraSize.Small,
                                  color: ViraColorVariant.Neutral,
                              })}
                                  class="expand"
                                  ${listen('click', (event) => {
                                      /** Keeps the card under the button from opening the attachment. */
                                      event.stopPropagation();
                                      dispatch(
                                          new events.attachmentExpanded({
                                              detail: {
                                                  id: attachment.id,
                                                  path,
                                              },
                                          }),
                                      );
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                    ${path
                        ? nothing
                        : html`
                              <div class="status">
                                  <${ViraIcon.assign({
                                      icon: uploadingIcon,
                                  })}></${ViraIcon}>
                              </div>
                          `}
                    <${ViraButton.assign({
                        icon: removeIcon,
                        color: ViraColorVariant.Neutral,
                    })}
                        class="remove"
                        aria-label="Remove ${attachment.name}"
                        ${listen('click', (event) => {
                            /** Keeps the card under the button from opening the attachment. */
                            event.stopPropagation();
                            dispatch(
                                new events.attachmentRemoved({
                                    detail: attachment.id,
                                }),
                            );
                        })}
                    ></${ViraButton}>
                </div>
            `;
        }

        /**
         * Painted behind the message box, which has no background, so the tags' colors show through
         * it. The highlights keep whitespace like the box does, so the `<mark>` template must not
         * be reformatted onto its own lines.
         */
        function renderHighlights(text: string) {
            const commands = inputs.commands;
            if (!commands?.length || !hasComposerCommandSign(text)) {
                return text;
            }
            return guard(
                [
                    text,
                    commands,
                ],
                () => {
                    return splitComposerCommandMentions({
                        text,
                        commands,
                    }).map(({command, text: mention}) => {
                        if (!command) {
                            return mention;
                        }
                        const cachedMarks = mentionMarksByCommand.get(command);
                        const cached = cachedMarks?.get(mention);
                        if (cached) {
                            return cached;
                        }
                        const color = findCommandMentionColor(command);
                        const style = css`
                            background-color: ${color};
                            box-shadow: 0 0 0 2px ${color};
                        `;
                        // prettier-ignore
                        const mark = html`<mark style=${style}>${mention}</mark>`;
                        const marks = cachedMarks || new Map<string, typeof mark>();
                        marks.set(mention, mark);
                        if (!cachedMarks) {
                            mentionMarksByCommand.set(command, marks);
                        }
                        return mark;
                    });
                },
            );
        }

        /**
         * A message box can't color part of its text, so while the hint or a shell command's `!`
         * shows, the box's text turns transparent and the highlights draw it instead, with the hint
         * replacing the typed word. The template's trailing space gives a final newline its own
         * line, as the box does.
         */
        const highlights = shellPrefixLength
            ? [
                  draftText.slice(0, shellPrefixLength - 1),
                  // prettier-ignore
                  html`<span class="shell-marker">!</span>`,
                  draftText.slice(shellPrefixLength),
              ]
            : completionHint && menuTrigger
              ? [
                    renderHighlights(draftText.slice(0, menuTrigger.rangeStart)),
                    completionHint.kept,
                    // prettier-ignore
                    html`<span class="completion-hint">${completionHint.completion}</span>`,
                    renderHighlights(draftText.slice(menuTrigger.rangeEnd)),
                ]
              : renderHighlights(draftText);

        function renderMcpChip(target: Readonly<McpTarget>) {
            const targetKey = findMcpTargetKey(target);
            return guard(
                [
                    targetKey,
                    'threadId' in target,
                    state.isMcpOpen,
                    inputs.isMobile,
                ],
                () => {
                    return keyed(
                        targetKey,
                        html`
                            <${VirAiChatMcp.assign({
                                target,
                                isOpen: state.isMcpOpen,
                                isMobile: inputs.isMobile,
                            })}
                                ${listen(VirAiChatMcp.events.openChange, (event) => {
                                    updateState({
                                        isMcpOpen: event.detail,
                                    });
                                })}
                            ></${VirAiChatMcp}>
                        `,
                    );
                },
            );
        }

        /**
         * Renders can repeat before the next frame, and the fit reads layout, so it runs once per
         * frame.
         */
        if (!composersWithZeroWidthFooters.has(host) && !composersWithPendingFooterFit.has(host)) {
            composersWithPendingFooterFit.add(host);
            requestAnimationFrame(() => {
                composersWithPendingFooterFit.delete(host);
                if (!host.isConnected || composersWithZeroWidthFooters.has(host)) {
                    return;
                }
                const footer = host.shadowRoot.querySelector('.footer');
                if (footer) {
                    fitFooterLabels(footer);
                }
            });
        }

        const mcpTarget = readMcpTarget();
        return html`
            ${menuTrigger
                ? html`
                      <div class="command-menu-popover" popover="manual">
                          <${VirAiChatCommandMenu.assign({
                              rows: menuRows,
                              ...(trigger
                                  ? {
                                        loadingText: 'Searching commands and skills…',
                                        emptyText:
                                            trigger.kind === ComposerCommandKind.Skill
                                                ? 'No skills found. Try / to browse commands.'
                                                : 'No matching command.',
                                        label: 'Commands and skills',
                                    }
                                  : {
                                        loadingText: 'Reading folder…',
                                        emptyText: 'No matching files or folders.',
                                        label: 'Files and folders',
                                    }),
                              activeIndex: activeMenuIndex,
                          })}
                              ${listen('mousedown', (event) => {
                                  /** Keeps the message box focused, which keeps the menu open. */
                                  event.preventDefault();
                              })}
                              ${listen(VirAiChatCommandMenu.events.rowPicked, (event) => {
                                  pickMenuRow({
                                      index: event.detail,
                                      isEnter: false,
                                  });
                              })}
                              ${listen(VirAiChatCommandMenu.events.rowHovered, (event) => {
                                  updateState({
                                      activeMenuRow: {
                                          menuKey,
                                          index: event.detail,
                                      },
                                  });
                              })}
                          ></${VirAiChatCommandMenu}>
                      </div>
                  `
                : nothing}
            <div
                class="composer"
                ${popover(state.commandMenuPopover, {
                    trigger: !!menuTrigger,
                    getPopover() {
                        return assertWrap.instanceOf(
                            host.shadowRoot.querySelector('.command-menu-popover'),
                            HTMLElement,
                        );
                    },
                })}
                ${listen('keydown', (event) => {
                    if (
                        !event.repeat &&
                        matchesShortcut({
                            event,
                            shortcuts: inputs.shortcuts.archive,
                        })
                    ) {
                        event.preventDefault();
                        archive();
                    }
                })}
            >
                ${attachments.length
                    ? guard([attachments], () => {
                          return html`
                              <div class="attachments">
                                  ${attachments.map((attachment) => {
                                      return guard([attachment], () => {
                                          return renderAttachmentCard(attachment);
                                      });
                                  })}
                              </div>
                          `;
                      })
                    : nothing}
                <div
                    class=${classMap({
                        editor: true,
                        previewing: !!completionHint,
                        replacing: completionHint?.isTypedWordKept === false,
                        shell: !!shellPrefixLength,
                    })}
                >
                    <div class="highlights" aria-hidden="true">${highlights}&#32;</div>
                    <textarea
                        rows="2"
                        data-testid="composer-editor"
                        aria-label="Message"
                        placeholder=${inputs.placeholder}
                        .value=${draftText}
                        ${listen('input', (event) => {
                            const textarea = extractEventTarget(event, HTMLTextAreaElement);
                            updateState({
                                historyIndex: undefined,
                            });
                            trackCaret(textarea, true);
                            dispatch(
                                new events.textChange({
                                    detail: textarea.value,
                                }),
                            );
                        })}
                        ${listen('scroll', (event) => {
                            probeComposerScroll(
                                extractEventTarget(event, HTMLTextAreaElement),
                                'scroll',
                            );
                            const highlightsElement = host.shadowRoot.querySelector('.highlights');
                            if (highlightsElement) {
                                highlightsElement.scrollTop = extractEventTarget(
                                    event,
                                    HTMLTextAreaElement,
                                ).scrollTop;
                            }
                        })}
                        ${listen('click', (event) => {
                            trackCaret(extractEventTarget(event, HTMLTextAreaElement), true);
                        })}
                        ${listen('keyup', (event) => {
                            trackCaret(extractEventTarget(event, HTMLTextAreaElement), true);
                        })}
                        ${listen('focus', (event) => {
                            probeComposerScroll(
                                extractEventTarget(event, HTMLTextAreaElement),
                                'focus',
                            );
                            trackCaret(extractEventTarget(event, HTMLTextAreaElement), true);
                        })}
                        ${listen('blur', (event) => {
                            trackCaret(extractEventTarget(event, HTMLTextAreaElement), false);
                        })}
                        ${listen('paste', (event) => {
                            if (!event.clipboardData) {
                                return;
                            }
                            const files = collectDroppedFiles(event.clipboardData);
                            if (files.length) {
                                event.preventDefault();
                                dispatch(
                                    new events.filesPicked({
                                        detail: files,
                                    }),
                                );
                                return;
                            }
                            const pasted = event.clipboardData.getData('text/plain');
                            if (
                                pasted.length < minPastedAttachmentLength &&
                                pasted.trimEnd().split('\n').length <= maxInlinePasteLines
                            ) {
                                return;
                            }
                            event.preventDefault();
                            dispatch(
                                new events.textPasted({
                                    detail: pasted,
                                }),
                            );
                        })}
                        ${listen('keydown', (event) => {
                            if (event.isComposing) {
                                return;
                            }
                            const hasModifier =
                                event.shiftKey || event.metaKey || event.ctrlKey || event.altKey;
                            const isSendShortcut = matchesShortcut({
                                event,
                                shortcuts: inputs.shortcuts.send,
                            });
                            const isArrowKey = event.key === 'ArrowUp' || event.key === 'ArrowDown';
                            if (
                                menuTrigger &&
                                (!hasModifier || isSendShortcut) &&
                                (event.key === 'Escape' ||
                                    (menuRows?.length &&
                                        (isArrowKey ||
                                            event.key === 'Enter' ||
                                            event.key === 'Tab')))
                            ) {
                                event.preventDefault();
                                event.stopPropagation();
                                if (event.key === 'Escape') {
                                    updateState({
                                        dismissedTriggerStart: menuTrigger.rangeStart,
                                    });
                                } else if (isArrowKey) {
                                    moveMenuRow(event.key === 'ArrowUp' ? -1 : 1);
                                } else {
                                    pickMenuRow({
                                        index: activeMenuIndex,
                                        isEnter: event.key === 'Enter',
                                    });
                                }
                                return;
                            } else if (
                                matchesShortcut({
                                    event,
                                    shortcuts: inputs.shortcuts.interrupt,
                                })
                            ) {
                                if (inputs.isRunning) {
                                    event.preventDefault();
                                    stop();
                                }
                                return;
                            }
                            if (
                                isArrowKey &&
                                !hasModifier &&
                                stepHistory({
                                    textarea: extractEventTarget(event, HTMLTextAreaElement),
                                    isOlder: event.key === 'ArrowUp',
                                })
                            ) {
                                event.preventDefault();
                                return;
                            }
                            /**
                             * An on-screen keyboard's return key reports itself as a plain Enter, indistinguishable
                             * from a hardware one, so touch devices leave it to start a new line and send only from
                             * the send button.
                             */
                            const isTouchReturn =
                                event.key === 'Enter' &&
                                !hasModifier &&
                                globalThis.matchMedia('(pointer: coarse)').matches;
                            if (isTouchReturn) {
                                return;
                            }
                            const isWorktreeShortcut = matchesShortcut({
                                event,
                                shortcuts: inputs.shortcuts.sendInWorktree,
                            });
                            if (isWorktreeShortcut && inputs.canSendInWorktree) {
                                event.preventDefault();
                                submit({
                                    isInWorktree: true,
                                });
                            } else if (isWorktreeShortcut || isSendShortcut) {
                                event.preventDefault();
                                submit({
                                    isInWorktree: false,
                                });
                            }
                        })}
                    ></textarea>
                </div>
                <input
                    type="file"
                    multiple
                    hidden
                    ${listen('change', (event) => {
                        const input = extractEventTarget(event, HTMLInputElement);
                        const files = Array.from(input.files || []);
                        /** Clears the picker so picking the same file again still fires `change`. */
                        input.value = '';
                        if (files.length) {
                            dispatch(
                                new events.filesPicked({
                                    detail: files,
                                }),
                            );
                        }
                    })}
                />
                <div
                    class="footer"
                    ${onResize(({target, contentRect}) => {
                        if (contentRect.width === 0) {
                            composersWithZeroWidthFooters.add(host);
                            return;
                        }
                        composersWithZeroWidthFooters.delete(host);
                        fitFooterLabels(target);
                    })}
                >
                    <div class="controls">
                        <${ViraButton.assign({
                            icon: attachIcon,
                            color: ViraColorVariant.Neutral,
                            buttonEmphasis: ViraEmphasis.Subtle,
                        })}
                            class="action"
                            ${renderActionTooltip('Attach files')}
                            aria-label="Attach files"
                            ${listen('click', () => {
                                host.shadowRoot
                                    .querySelector<HTMLInputElement>('input[type="file"]')
                                    ?.click();
                            })}
                        ></${ViraButton}>
                        <${VirAiChatPermissions.assign({
                            runtimeMode: inputs.runtimeMode,
                            isMobile: inputs.isMobile,
                        })}
                            ${listen(VirAiChatPermissions.events.runtimeModeChange, (event) => {
                                dispatch(
                                    new events.runtimeModeChange({
                                        detail: event.detail,
                                    }),
                                );
                            })}
                        ></${VirAiChatPermissions}>
                        ${mcpTarget ? renderMcpChip(mcpTarget) : nothing}
                        <${VirAiChatModelPicker.assign({
                            provider: inputs.provider,
                            customProviderId: inputs.customProviderId,
                            model: inputs.model,
                            effort: inputs.effort,
                            speedTier: inputs.speedTier,
                            isUltracodeEnabled: inputs.isUltracodeEnabled,
                            authCandidateIds: inputs.authCandidateIds,
                            authScope: inputs.authScope,
                            checksSpeedTier: true,
                            threadId: inputs.threadId,
                            isDisabled: inputs.isBusy,
                            isMobile: inputs.isMobile,
                        })}
                            ${listen(VirAiChatModelPicker.events.modelChange, (event) => {
                                dispatch(
                                    new events.modelChange({
                                        detail: event.detail,
                                    }),
                                );
                            })}
                        ></${VirAiChatModelPicker}>
                        <${VirAiChatAuthPicker.assign({
                            provider: inputs.provider,
                            customProviderId: inputs.customProviderId,
                            candidateIds: inputs.authCandidateIds[inputs.provider],
                            authScope: inputs.authScope,
                            isDisabled: inputs.isBusy,
                            showsPlanUsage: true,
                            hourCycle: inputs.hourCycle,
                            unsetLabel: 'Use default',
                            isMobile: inputs.isMobile,
                        })}
                            ${listen(VirAiChatAuthPicker.events.authMethodChange, (event) => {
                                dispatch(
                                    new events.authMethodChange({
                                        detail: event.detail,
                                    }),
                                );
                            })}
                            ${listen(VirAiChatAuthPicker.events.authMethodUnset, () => {
                                dispatch(
                                    new events.authMethodChange({
                                        detail: undefined,
                                    }),
                                );
                            })}
                        ></${VirAiChatAuthPicker}>
                        ${inputs.isPriority == undefined
                            ? nothing
                            : html`
                                  <${ViraButton.assign({
                                      icon: priorityIcon,
                                      color: inputs.isPriority
                                          ? ViraColorVariant.Warning
                                          : ViraColorVariant.Neutral,
                                      buttonEmphasis: inputs.isPriority
                                          ? ViraEmphasis.Standard
                                          : ViraEmphasis.Subtle,
                                  })}
                                      class="action"
                                      ${renderActionTooltip(
                                          inputs.isPriority
                                              ? 'Remove priority'
                                              : 'Mark as priority',
                                      )}
                                      aria-label="Priority"
                                      aria-pressed=${inputs.isPriority}
                                      ${listen('click', () => {
                                          dispatch(
                                              new events.priorityChange({
                                                  detail: !inputs.isPriority,
                                              }),
                                          );
                                      })}
                                  ></${ViraButton}>
                              `}
                    </div>
                    <div class="actions">
                        ${inputs.canSendInWorktree && !showsStop
                            ? html`
                                  <${ViraButton.assign({
                                      icon: worktreeIcon,
                                      color: ViraColorVariant.Neutral,
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      isDisabled: !canSend,
                                  })}
                                      class="action"
                                      ${renderActionTooltip(
                                          'Open a new worktree and send',
                                          inputs.shortcuts.sendInWorktree,
                                      )}
                                      aria-label="Open a new worktree and send"
                                      ${listen('click', () => {
                                          submit({
                                              isInWorktree: true,
                                          });
                                      })}
                                  ></${ViraButton}>
                              `
                            : nothing}
                        ${inputs.hasReply
                            ? html`
                                  <${ViraButton.assign({
                                      icon: forkIcon,
                                      color: ViraColorVariant.Neutral,
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      isDisabled: inputs.isBusy,
                                  })}
                                      class="action"
                                      ${renderActionTooltip('Fork conversation')}
                                      aria-label="Fork conversation"
                                      ${listen('click', fork)}
                                  ></${ViraButton}>
                                  <${ViraButton.assign({
                                      icon: archiveIcon,
                                      color: ViraColorVariant.Neutral,
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      isDisabled: inputs.isBusy,
                                  })}
                                      class="action"
                                      ${renderActionTooltip(
                                          'Archive thread',
                                          inputs.shortcuts.archive,
                                      )}
                                      aria-label="Archive thread"
                                      ${listen('click', archive)}
                                  ></${ViraButton}>
                              `
                            : nothing}
                        ${showsStop
                            ? html`
                                  <${ViraButton.assign({
                                      icon: stopIcon,
                                      color: ViraColorVariant.Custom,
                                      isDisabled: inputs.isBusy,
                                  })}
                                      class="action stop"
                                      ${renderActionTooltip(
                                          'Interrupt',
                                          inputs.shortcuts.interrupt,
                                      )}
                                      aria-label="Stop generation"
                                      ${listen('click', stop)}
                                  ></${ViraButton}>
                              `
                            : questionActionLabel
                              ? html`
                                    <${ViraButton.assign({
                                        text: questionActionLabel,
                                        color: ViraColorVariant.Brand,
                                        isDisabled: !canSend,
                                    })}
                                        class="action labeled"
                                        ${listen('click', () => {
                                            submit({
                                                isInWorktree: false,
                                            });
                                        })}
                                    ></${ViraButton}>
                                `
                              : html`
                                    <${ViraButton.assign({
                                        icon: sendIcon,
                                        color: ViraColorVariant.Brand,
                                        isDisabled: !canSend,
                                    })}
                                        class="action"
                                        ${renderActionTooltip(
                                            'Submit message',
                                            inputs.shortcuts.send,
                                        )}
                                        aria-label="Submit message"
                                        ${listen('click', () => {
                                            submit({
                                                isInWorktree: false,
                                            });
                                        })}
                                    ></${ViraButton}>
                                `}
                    </div>
                </div>
            </div>
        `;
    },
});
