import {
    defineAppElement,
    formatLocalTime,
    spinAnimationCss,
    spinKeyframesCss,
    type HourCycle,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {filterMap, getOrSetFromMap} from '@augment-vir/common';
import {convertDuration, formatDuration} from 'date-vir';
import {
    classMap,
    css,
    defineElementEvent,
    guard,
    html,
    listen,
    nothing,
    repeat,
    type HtmlInterpolation,
    type HTMLTemplateResult,
} from 'element-vir';
import {
    LucideChevronRightIcon,
    LucideCircleExclamationPointIcon,
    tooltip,
    ViraIcon,
    viraThemeByKeys,
    type ViraIconSvg,
} from 'vira';
import {
    ThreadItemKind,
    ThreadItemStatus,
    type ComposerCommand,
    type ThreadItem,
} from '../../build-api.js';
import {
    hasComposerCommandSign,
    splitComposerCommandMentions,
} from '../../util/composer-commands.js';
import {readFileLinkPath} from '../../util/file-link.js';
import {
    splitMessageAttachments,
    splitQuestionAnswerAttachments,
    type AttachmentGallery,
    type MessageAttachment,
} from '../../util/message-attachments.js';
import {
    buildTimeline,
    emptyTurnTimings,
    findLastLiveTimelineItem,
    findTurnTimings,
    readTimelineImagePaths,
    summarizeWork,
    TimelineEntryKind,
    type TimelineEntry,
    type TurnTiming,
} from '../../util/thread-timeline.js';
import {diffLineStyles, renderDiffLines} from './diff-lines.js';
import {chatMarkdownStyles, renderChatImages, renderChatMarkdown} from './markdown-styles.js';
import {
    listenToQuoteSelection,
    quotePopoverStyles,
    renderQuotePopover,
    type QuoteSelection,
} from './quote-selection.js';
import {workingIcon, workItemDisplays} from './thread-display.js';
import {findCommandMentionColor} from './vir-ai-chat-command-menu.element.js';
import {toLocalImageAttachment, VirAiChatLocalImage} from './vir-ai-chat-local-image.element.js';
import {VirAiChatSentAttachment} from './vir-ai-chat-sent-attachment.element.js';

const entryTimingsByItemTimings = new WeakMap<
    ReturnType<typeof findTurnTimings>,
    Array<ReadonlyArray<Readonly<TurnTiming>> | false>
>();
const timingLabelsByList = new WeakMap<
    ReadonlyArray<Readonly<TurnTiming>>,
    Readonly<{
        hourCycle: HourCycle | undefined;
        labels: ReadonlyArray<HtmlInterpolation>;
    }>
>();

const workSummaryMarkupByItems = new WeakMap<TimelineEntry['items'], HTMLTemplateResult>();
const workImagesByItems = new WeakMap<TimelineEntry['items'], HtmlInterpolation>();
const noticesByItems = new WeakMap<TimelineEntry['items'], HtmlInterpolation>();

function isFailedStatus(status: ThreadItemStatus) {
    return status === ThreadItemStatus.Failed || status === ThreadItemStatus.Declined;
}

function renderNotice(item: Readonly<ThreadItem>) {
    const message = item.title || item.text;
    const detail = item.title && item.text !== item.title ? item.text : '';

    return isFailedStatus(item.status)
        ? html`
              <div class="notice-error">
                  <div class="row">
                      <div class="work-line wrapped">
                          <span class="icon-cell">
                              <${ViraIcon.assign({
                                  icon: LucideCircleExclamationPointIcon,
                                  fitContainer: true,
                              })}
                                  class="row-icon destructive"
                              ></${ViraIcon}>
                          </span>
                          <span class="line-label">${message}</span>
                      </div>
                      ${detail
                          ? html`
                                <p class="notice-detail">${detail}</p>
                            `
                          : nothing}
                  </div>
              </div>
          `
        : html`
              <div class="notice-separator" role="separator" ${detail ? tooltip(detail) : nothing}>
                  <span class="rule"></span>
                  <span class="notice-text">${message}</span>
                  <span class="rule"></span>
              </div>
          `;
}

function renderNotices({items}: Readonly<TimelineEntry>) {
    const cached = noticesByItems.get(items);
    if (cached) {
        return cached;
    }
    const notices = guard([items], () => items.map(renderNotice));
    noticesByItems.set(items, notices);
    return notices;
}

function findTrimmedTextEnd(text: string) {
    const whitespace = /\s/;
    let end = text.length;
    while (whitespace.test(text.charAt(end - 1))) {
        end--;
    }
    return end;
}

function readFirstReasoningLine(text: string) {
    const start = text.search(/\S/);
    if (start < 0) {
        return '';
    }
    const end = findTrimmedTextEnd(text);
    const lineBreak = text.indexOf('\n', start);
    return text.slice(start, lineBreak < 0 ? end : Math.min(lineBreak, end));
}

function describeLiveWorkItem(item: Readonly<ThreadItem>) {
    if (item.kind === ThreadItemKind.Reasoning) {
        const text = item.text;
        const start = text.search(/\S/);
        if (start >= 0) {
            const end = findTrimmedTextEnd(text);
            return text.slice(Math.max(start, text.lastIndexOf('\n', end - 1) + 1), end);
        }
    }
    return workItemDisplays[item.kind].describe(item);
}

/** Reuses one rendered icon template per icon instead of rebuilding it for every row. */
const workIconTemplates = {
    normal: new WeakMap<Readonly<ViraIconSvg>, HTMLTemplateResult>(),
    failed: new WeakMap<Readonly<ViraIconSvg>, HTMLTemplateResult>(),
};

function renderIcon({icon, isFailed}: Readonly<{icon: ViraIconSvg; isFailed?: boolean}>) {
    return getOrSetFromMap(
        isFailed ? workIconTemplates.failed : workIconTemplates.normal,
        icon,
        () => {
            return html`
                <${ViraIcon.assign({
                    icon,
                    fitContainer: true,
                })}
                    class=${classMap({
                        'row-icon': true,
                        failed: !!isFailed,
                    })}
                ></${ViraIcon}>
            `;
        },
    );
}

const spinnerMarkup = html`
    <${ViraIcon.assign({
        icon: workingIcon,
    })}
        class="spinner"
    ></${ViraIcon}>
`;

function renderWorkLogLine({
    icon,
    label,
    trailing,
    isWorking,
}: Readonly<{
    icon: HtmlInterpolation;
    label: HtmlInterpolation;
    trailing: HtmlInterpolation;
    isWorking?: boolean | undefined;
}>) {
    return html`
        <div class="work-line">
            ${isWorking ? spinnerMarkup : nothing}
            <span class="icon-cell">${icon}</span>
            <span class="line-label">${label}</span>
            ${trailing}
        </div>
    `;
}

function readWorkSummaryMarkup(items: TimelineEntry['items']) {
    const cached = workSummaryMarkupByItems.get(items);
    if (cached) {
        return cached;
    }
    const markup = renderWorkLogLine({
        icon: renderIcon({
            icon: workItemDisplays[items[0]?.kind || ThreadItemKind.ToolCall].icon,
        }),
        label: summarizeWork(items),
        trailing: nothing,
    });
    workSummaryMarkupByItems.set(items, markup);
    return markup;
}

function renderWorkImages(items: TimelineEntry['items']) {
    const cached = workImagesByItems.get(items);
    if (cached) {
        return cached;
    }
    const images = guard([items], () => {
        const imagePaths = readTimelineImagePaths(items);
        return imagePaths.length
            ? guard(imagePaths, () => {
                  return html`
                      <div class="work-images">${renderChatImages(imagePaths)}</div>
                  `;
              })
            : nothing;
    });
    workImagesByItems.set(items, images);
    return images;
}

function renderChevron({
    isExpanded,
    isVisible,
}: Readonly<{isExpanded: boolean; isVisible: boolean}>) {
    return html`
        <span
            class=${classMap({
                chevron: true,
                expanded: isExpanded,
                hidden: !isVisible,
            })}
            aria-hidden="true"
        >
            <${ViraIcon.assign({
                icon: LucideChevronRightIcon,
                fitContainer: true,
            })}></${ViraIcon}>
        </span>
    `;
}

const workItemChevrons = {
    expanded: renderChevron({
        isExpanded: true,
        isVisible: true,
    }),
    collapsed: renderChevron({
        isExpanded: false,
        isVisible: true,
    }),
    hidden: renderChevron({
        isExpanded: false,
        isVisible: false,
    }),
};

function renderTurnTiming(timing: Readonly<TurnTiming>, hourCycle: HourCycle | undefined) {
    return guard(
        [
            timing.startedAt,
            timing.endedAt,
            hourCycle,
        ],
        () => {
            /** Rounding to whole seconds first keeps 59.7 seconds from showing as "60 sec". */
            const duration = formatDuration(
                convertDuration(
                    {
                        seconds: Math.round((timing.endedAt - timing.startedAt) / 1000),
                    },
                    {
                        hours: true,
                        minutes: true,
                        seconds: true,
                    },
                ),
                {
                    abbreviate: true,
                },
            );

            return html`
                <div class="turn-timing">
                    ${formatChatTime(timing.endedAt, hourCycle)} · ${duration || '0 sec'}
                </div>
            `;
        },
    );
}

function readTurnTimingLabels(
    timings: ReadonlyArray<Readonly<TurnTiming>>,
    hourCycle: HourCycle | undefined,
) {
    const cached = timingLabelsByList.get(timings);
    if (cached && cached.hourCycle === hourCycle) {
        return cached.labels;
    }
    const labels = timings.map((timing) => renderTurnTiming(timing, hourCycle));
    timingLabelsByList.set(timings, {
        hourCycle,
        labels,
    });
    return labels;
}

function formatChatTime(epochMilliseconds: number, hourCycle: HourCycle | undefined) {
    return formatLocalTime(epochMilliseconds, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hourCycle,
    });
}

function renderSentTime(item: Readonly<ThreadItem>, hourCycle: HourCycle | undefined) {
    return guard(
        [
            item.createdAt,
            hourCycle,
        ],
        () => {
            return html`
                <div class="sent-time">${formatChatTime(item.createdAt, hourCycle)}</div>
            `;
        },
    );
}

function renderSentAttachments(attachments: ReadonlyArray<Readonly<MessageAttachment>>) {
    return attachments.length
        ? html`
              <div class="sent-attachments">
                  ${attachments.map((attachment) => {
                      return html`
                          <${VirAiChatSentAttachment.assign({
                              attachment,
                          })}></${VirAiChatSentAttachment}>
                      `;
                  })}
              </div>
          `
        : nothing;
}

const questionAnswersByItems = new WeakMap<
    TimelineEntry['items'],
    Readonly<{hourCycle: HourCycle | undefined; binding: HtmlInterpolation}>
>();

function renderQuestionAnswers(items: TimelineEntry['items'], hourCycle: HourCycle | undefined) {
    const cached = questionAnswersByItems.get(items);
    if (cached && cached.hourCycle === hourCycle) {
        return cached.binding;
    }
    const binding = guard(
        [
            items,
            hourCycle,
        ],
        () => {
            return items.map((item) => {
                return html`
                    <div class="user-entry">
                        <h3 hidden>You</h3>
                        ${guard([item.text], () => {
                            /** Each question's answer ends with its own upload paths. */
                            const {attachments, text} = splitQuestionAnswerAttachments(item.text);
                            return html`
                                ${renderSentAttachments(attachments)}
                                <div class="user-bubble">
                                    ${renderChatMarkdown({
                                        hasLocalImages: true,
                                        text,
                                        hasLineBreaks: true,
                                    })}
                                </div>
                            `;
                        })}
                        ${renderSentTime(item, hourCycle)}
                    </div>
                `;
            });
        },
    );
    questionAnswersByItems.set(items, {
        hourCycle,
        binding,
    });
    return binding;
}

const shellCommandHeadersByItem = new WeakMap<
    Readonly<ThreadItem>,
    Readonly<{
        title: ThreadItem['title'];
        createdAt: ThreadItem['createdAt'];
        hourCycle: HourCycle | undefined;
        header: HtmlInterpolation;
    }>
>();

function renderShellCommandHeader(item: Readonly<ThreadItem>, hourCycle: HourCycle | undefined) {
    const cached = shellCommandHeadersByItem.get(item);
    if (
        cached?.title === item.title &&
        cached.createdAt === item.createdAt &&
        cached.hourCycle === hourCycle
    ) {
        return cached.header;
    }
    const header = guard(
        [
            item.title,
            item.createdAt,
            hourCycle,
        ],
        () => {
            return html`
                <div class="user-entry">
                    <h3 hidden>You</h3>
                    <div class="user-bubble shell-command">!&nbsp;${item.title}</div>
                    ${renderSentTime(item, hourCycle)}
                </div>
            `;
        },
    );
    shellCommandHeadersByItem.set(item, {
        title: item.title,
        createdAt: item.createdAt,
        hourCycle,
        header,
    });
    return header;
}

const assistantMessagesByItems = new WeakMap<TimelineEntry['items'], HtmlInterpolation>();

function renderAssistantMessages({items}: Readonly<TimelineEntry>) {
    const cached = assistantMessagesByItems.get(items);
    if (cached) {
        return cached;
    }
    const messages = guard([items], () => {
        return items.map(({imagePaths, text}) => {
            return html`
                <div class="assistant-entry">
                    ${text
                        ? renderChatMarkdown({
                              hasLocalImages: true,
                              text,
                          })
                        : nothing}
                    ${imagePaths.length
                        ? guard([imagePaths], () => renderChatImages(imagePaths))
                        : nothing}
                </div>
            `;
        });
    });
    assistantMessagesByItems.set(items, messages);
    return messages;
}

function collectCommandMarks(
    text: string,
    commands: ReadonlyArray<Readonly<ComposerCommand>> | undefined,
) {
    if (!commands?.length || !hasComposerCommandSign(text)) {
        return undefined;
    }
    return filterMap(
        splitComposerCommandMentions({
            text,
            commands,
        }),
        ({command, text: mention}) => {
            return command
                ? {
                      text: mention,
                      color: findCommandMentionColor(command).cssText,
                  }
                : undefined;
        },
        check.isDefined,
    );
}

function stopPropagation(event: Event) {
    event.stopPropagation();
}

/**
 * A thread's messages and work logs, in timeline order. Selecting any of its text shows a button
 * that emits it as `quoteRequested`.
 */
export const VirAiChatTimeline = defineAppElement<{
    items: ReadonlyArray<Readonly<ThreadItem>>;
    isRunning: boolean;
    /** The latest turn hasn't ended, so it shows no timing yet. */
    isTurnOpen: boolean;
    backgroundTaskCount: number;
    /** The commands and skills highlighted where a user message mentions them. */
    commands: ReadonlyArray<Readonly<ComposerCommand>> | undefined;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-ai-chat-timeline',
    events: {
        /** The selected timeline text. */
        quoteRequested: defineElementEvent<string>(),
        attachmentOpened: defineElementEvent<Readonly<AttachmentGallery>>(),
        /** The path of a file a link in the timeline points at, as `readFileLinkPath` reads it. */
        fileLinkOpened: defineElementEvent<string>(),
    },
    state() {
        return {
            expandedWorkLogs: {} as Readonly<Record<string, boolean>>,
            expandedItems: {} as Readonly<Record<string, boolean>>,
            entryBindings: new WeakMap<
                TimelineEntry,
                Readonly<{
                    body: HtmlInterpolation;
                    labels: ReadonlyArray<HtmlInterpolation> | undefined;
                    binding: HtmlInterpolation;
                }>
            >(),
            workLogBindings: new WeakMap<
                TimelineEntry,
                Readonly<{
                    isOpen: boolean;
                    isWorking: boolean;
                    liveItem: Readonly<ThreadItem> | undefined;
                    expandedItems: Readonly<Record<string, boolean>> | undefined;
                    binding: HtmlInterpolation;
                }>
            >(),
            workItemBindings: new WeakMap<
                Readonly<ThreadItem>,
                Readonly<{expanded: boolean | undefined; binding: HtmlInterpolation}>
            >(),
            shellCommandBindings: new WeakMap<
                TimelineEntry['items'],
                Readonly<{
                    hourCycle: HourCycle | undefined;
                    expandedItems: Readonly<Record<string, boolean>>;
                    binding: HtmlInterpolation;
                }>
            >(),
            userMessageBindings: new WeakMap<
                TimelineEntry['items'],
                Readonly<{
                    commands: ReadonlyArray<Readonly<ComposerCommand>> | undefined;
                    hourCycle: HourCycle | undefined;
                    binding: HtmlInterpolation;
                }>
            >(),
            quoteSelection: undefined as QuoteSelection | undefined,
            removeSelectionListener: (() => {}) as () => void,
        };
    },
    init({host, updateState}) {
        updateState({
            removeSelectionListener: listenToQuoteSelection({
                host,
                quotableSelector: '.timeline',
                onChange(quoteSelection) {
                    updateState({
                        quoteSelection,
                    });
                },
            }),
        });
    },
    cleanup({state}) {
        state.removeSelectionListener();
    },
    styles: css`
        ${chatMarkdownStyles}
        ${diffLineStyles}

        :host {
            display: block;
            position: relative;
            font-size: 16px;
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
        }

        ${quotePopoverStyles}

        ${spinKeyframesCss}

        .spinner {
            flex-shrink: 0;
            color: ${viraThemeByKeys.pink.foreground.body.foreground.value};
            ${spinAnimationCss}
        }

        @keyframes live-shine {
            from {
                background-position:
                    -4.5rem 0,
                    0 0;
            }

            to {
                background-position:
                    calc(100% + 4.5rem) 0,
                    0 0;
            }
        }

        .timeline {
            padding-bottom: 8px;
        }

        .empty {
            margin: 0;
            padding: 32px 0;
            text-align: center;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .user-entry {
            display: flex;
            flex-direction: column;
            align-items: flex-end;
            gap: 8px;
            padding-bottom: 16px;

            & .sent-attachments {
                display: flex;
                flex-wrap: wrap;
                justify-content: flex-end;
                gap: 8px;
                max-width: 80%;
            }

            & .user-bubble {
                min-width: 0;
                max-width: 80%;
                box-sizing: border-box;
                padding: 12px;
                border-radius: 16px;
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};

                &.shell-command {
                    font-family: monospace;
                    white-space: pre-wrap;
                    word-break: break-word;
                }
            }
        }

        .assistant-entry {
            display: flex;
            flex-direction: column;
            gap: 8px;
            min-width: 0;
            padding: 2px 4px 8px;
        }

        .work-images {
            padding: 0 4px 8px;
        }

        .button-reset {
            display: block;
            width: 100%;
            padding: 0;
            border: none;
            background: none;
            font: inherit;
            color: inherit;
            text-align: left;
        }

        .row {
            position: relative;
            box-sizing: border-box;
            width: 100%;
            min-width: 0;
            padding: 2px;
            border-radius: 6px;

            &.grouped {
                padding-block: 0;
            }

            &.interactive {
                cursor: pointer;

                &:hover {
                    background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                        .value};
                }
            }
        }

        .row:focus-visible,
        .button-reset:focus-visible,
        .tool-calls:focus-visible {
            outline: 2px solid ${viraThemeByKeys.blue.foreground.body.foreground.value};
            outline-offset: -2px;
        }

        .work-line {
            display: flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
            min-height: 24px;
            user-select: none;

            & .icon-cell {
                display: flex;
                flex-shrink: 0;
                align-items: center;
                justify-content: center;
                width: 24px;
                height: 24px;
            }

            & .line-label {
                flex-grow: 1;
                min-width: 0;
                overflow: hidden;
                white-space: nowrap;
                text-overflow: ellipsis;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }

            &.wrapped {
                align-items: flex-start;

                & .icon-cell {
                    height: 1lh;
                }

                & .line-label {
                    white-space: normal;
                }
            }
        }

        .row-icon {
            width: 16px;
            height: 16px;
            opacity: 0.7;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};

            &.failed {
                color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            }

            &.destructive {
                opacity: 1;
                color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            }
        }

        .chevron {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            justify-content: center;
            width: 12px;
            height: 12px;
            padding: 2px;
            opacity: 0.7;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            transition: transform 200ms;

            &.expanded {
                transform: rotate(90deg);
            }

            &.hidden {
                visibility: hidden;
            }
        }

        .live-row {
            width: fit-content;
            max-width: 100%;
            min-width: 0;
            overflow: hidden;
            border-radius: 6px;

            & .live-label {
                display: block;
                overflow: hidden;
                white-space: nowrap;
                text-overflow: ellipsis;
            }
        }

        @media (prefers-reduced-motion: no-preference) {
            & .live-label {
                color: transparent;
                background-image: linear-gradient(
                        to right,
                        transparent,
                        ${viraThemeByKeys.grey.foreground['highest-contrast'].foreground.value},
                        transparent
                    ),
                    linear-gradient(
                        ${viraThemeByKeys.grey.foreground['non-body'].foreground.value},
                        ${viraThemeByKeys.grey.foreground['non-body'].foreground.value}
                    );
                background-size:
                    4.5rem 100%,
                    100% 100%;
                background-repeat: no-repeat;
                background-clip: text;
                animation: live-shine 2.2s steps(30) infinite;
            }
        }

        .work-group-header {
            padding-bottom: 8px;

            &.open {
                padding-bottom: 0;
            }
        }

        .tool-calls {
            max-height: min(18rem, 50dvh);
            overflow-x: hidden;
            overflow-y: auto;
            border-radius: 6px;
        }

        .tool-calls-wrapper {
            padding-bottom: 4px;
        }

        .inspector {
            margin: 2px 0 6px;
            padding-bottom: 8px;
            cursor: auto;
            font-size: 12px;
            user-select: text;

            & .inspector-section {
                display: flex;
                flex-direction: column;
                gap: 8px;
            }

            & .file-header {
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                gap: 8px;

                & .file-title {
                    font-family: monospace;
                    color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
                }

                & .added {
                    color: ${viraThemeByKeys.green.foreground.body.foreground.value};
                }

                & .removed {
                    color: ${viraThemeByKeys.red.foreground.body.foreground.value};
                }
            }

            & .command {
                font-family: monospace;
                font-size: 11px;
                white-space: pre-wrap;
                word-break: break-word;
            }

            & .output.diff-block {
                white-space: normal;
            }

            & .output {
                max-height: 20rem;
                margin: 0;
                overflow: auto;
                font-family: monospace;
                font-size: 11px;
                white-space: pre-wrap;
                word-break: break-word;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }
        }

        .markdown-body {
            display: flex;
            flex-direction: column;
            gap: 12px;
            max-height: 24rem;
            margin-inline-start: 28px;
            padding: 4px 2px;
            overflow: auto;
            cursor: auto;
            user-select: text;
        }

        .notice-error {
            padding-bottom: 8px;

            & .line-label {
                font-weight: bold;
                color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            }

            & .notice-detail {
                margin: 0;
                margin-inline-start: 28px;
                padding-block: 4px;
                white-space: pre-wrap;
                word-break: break-word;
                color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
            }
        }

        .notice-separator {
            display: flex;
            align-items: center;
            gap: 12px;
            padding: 4px 0 20px;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};

            & .rule {
                flex-grow: 1;
                height: 1px;
                background-color: ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            }

            & .notice-text {
                min-width: 0;
                overflow: hidden;
            }
        }

        .turn-timing {
            padding-bottom: 16px;
        }

        .turn-timing,
        .sent-time {
            padding-inline: 4px;
            font-size: 12px;
            font-variant-numeric: tabular-nums;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .working {
            padding-bottom: 6px;

            & .working-inner {
                padding: 4px 0 8px;
            }

            & .working-text {
                display: flex;
                align-items: center;
                gap: 6px;
                height: 24px;
                padding-inline: 4px;
                white-space: nowrap;
                font-variant-numeric: tabular-nums;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }
        }
    `,
    render({
        host,
        inputs: {
            items: threadItems,
            isTurnOpen,
            isRunning,
            backgroundTaskCount,
            commands,
            hourCycle,
        },
        state,
        updateState,
        dispatch,
        events,
    }) {
        const timeline = buildTimeline(threadItems);
        const timingsByItem = findTurnTimings({
            items: threadItems,
            isLatestTurnOpen: isTurnOpen,
        });
        /** `applyItemDelta` carries the timing record to the new item list and keeps rows in place. */
        const timingsByEntryIndex =
            timingsByItem === emptyTurnTimings
                ? undefined
                : getOrSetFromMap(entryTimingsByItemTimings, timingsByItem, () => []);
        const lastEntryIndex = timeline.length - 1;
        const lastEntry = timeline[lastEntryIndex];
        /**
         * Like T3 Code, a running turn's trailing work log is one line that names the current step
         * or says it's working between steps. Swapping between that line and a separate
         * "Working..." row changes the timeline's height, which jumps everything above it.
         */
        const isLastEntryWorking = isRunning && lastEntry?.kind === TimelineEntryKind.Work;

        /** A link to a file would otherwise load its path as a page of this app. */
        function openFileLink(event: Event) {
            const link = event.target instanceof Element ? event.target.closest('a') : undefined;
            const path = readFileLinkPath(link?.getAttribute('href') || '');
            if (path) {
                event.preventDefault();
                dispatch(
                    new events.fileLinkOpened({
                        detail: path,
                    }),
                );
            }
        }

        function renderInspector(children: HtmlInterpolation) {
            return html`
                <div
                    class="inspector"
                    ${listen('click', stopPropagation)}
                    ${listen('pointerdown', stopPropagation)}
                >
                    ${children}
                </div>
            `;
        }

        function renderFileChangeBody({title, text}: Readonly<ThreadItem>) {
            return guard(
                [
                    title,
                    text,
                ],
                () => {
                    const diff = renderDiffLines(text);

                    return html`
                        <div class="inspector-section">
                            <div class="file-header">
                                <span class="file-title">${title}</span>
                                <span>
                                    <span class="added">+${diff.additions}</span>
                                    <span class="removed">-${diff.deletions}</span>
                                </span>
                            </div>
                            <div class="output diff-block">${diff.lines}</div>
                        </div>
                    `;
                },
            );
        }

        function renderToolCallBody(item: Readonly<ThreadItem>) {
            const command = item.kind === ThreadItemKind.Command ? item.title.trim() : '';

            return html`
                <div class="inspector-section">
                    ${command
                        ? html`
                              <div class="command">${command}</div>
                          `
                        : nothing}
                    <pre class="output">${item.text}</pre>
                </div>
            `;
        }

        function renderWorkItem(item: Readonly<ThreadItem>) {
            const display = workItemDisplays[item.kind];
            const isReasoning = item.kind === ThreadItemKind.Reasoning;
            const isFailed = isFailedStatus(item.status);
            /** The user ran a shell command to see its output. */
            const wantsExpanded = state.expandedItems[item.id] ?? display.isOpenByDefault;
            const reasoningPreview =
                isReasoning && !wantsExpanded ? readFirstReasoningLine(item.text) : undefined;
            const canExpand =
                reasoningPreview == undefined ? /\S/.test(item.text) : !!reasoningPreview;
            const isOpen = canExpand && wantsExpanded;

            function toggleItem() {
                updateState({
                    expandedItems: {
                        ...state.expandedItems,
                        [item.id]: !isOpen,
                    },
                });
            }

            const label = reasoningPreview || display.describe(item);

            const body = isOpen
                ? display.isMarkdown
                    ? html`
                          <div
                              class="markdown-body"
                              ${listen('click', (event) => {
                                  openFileLink(event);
                                  event.stopPropagation();
                              })}
                              ${listen('pointerdown', stopPropagation)}
                          >
                              ${renderChatMarkdown({
                                  hasLocalImages: true,
                                  text: item.text,
                              })}
                          </div>
                      `
                    : renderInspector(
                          item.kind === ThreadItemKind.FileChange
                              ? renderFileChangeBody(item)
                              : renderToolCallBody(item),
                      )
                : nothing;

            return html`
                <div
                    class=${classMap({
                        row: true,
                        grouped: true,
                        interactive: canExpand,
                    })}
                    role=${canExpand ? 'button' : nothing}
                    tabindex=${canExpand ? 0 : nothing}
                    aria-expanded=${canExpand ? String(isOpen) : nothing}
                    ${listen('click', () => {
                        if (canExpand) {
                            toggleItem();
                        }
                    })}
                    ${listen('keydown', (event) => {
                        if (
                            canExpand &&
                            event.target === event.currentTarget &&
                            (event.key === 'Enter' || event.key === ' ')
                        ) {
                            event.preventDefault();
                            toggleItem();
                        }
                    })}
                >
                    ${renderWorkLogLine({
                        icon: renderIcon({
                            icon: display.icon,
                            isFailed,
                        }),
                        label,
                        trailing: canExpand
                            ? isOpen
                                ? workItemChevrons.expanded
                                : workItemChevrons.collapsed
                            : workItemChevrons.hidden,
                        isWorking: item.status === ThreadItemStatus.InProgress,
                    })}
                    ${body}
                </div>
            `;
        }

        function renderGuardedWorkItem(item: Readonly<ThreadItem>) {
            const expanded = state.expandedItems[item.id];
            const cached = state.workItemBindings.get(item);
            if (cached && cached.expanded === expanded) {
                return cached.binding;
            }
            const binding = guard(
                [
                    item,
                    expanded,
                ],
                () => renderWorkItem(item),
            );
            state.workItemBindings.set(item, {
                expanded,
                binding,
            });
            return binding;
        }

        function renderWork(entry: Readonly<TimelineEntry>, isLastEntry: boolean) {
            /**
             * Only the last entry shows a spinner, so it stays under everything the turn has shown
             * so far, such as images `show_image` adds while its own tool call is still in
             * progress.
             */
            const liveItem = isLastEntry ? findLastLiveTimelineItem(entry.items) : undefined;
            /**
             * Like T3 Code, a group only opens when clicked. Opening it while a step runs and
             * closing it between steps makes the whole timeline jump.
             */
            const isOpen = state.expandedWorkLogs[entry.key] ?? false;
            const isWorking = !!liveItem || (isLastEntry && isLastEntryWorking);
            const expandedItems = isOpen ? state.expandedItems : undefined;
            const cached = state.workLogBindings.get(entry);
            if (
                cached &&
                cached.isOpen === isOpen &&
                cached.isWorking === isWorking &&
                cached.liveItem === liveItem &&
                cached.expandedItems === expandedItems
            ) {
                return cached.binding;
            }

            const binding = guard(
                [
                    entry,
                    isOpen,
                    liveItem,
                    isWorking,
                    expandedItems,
                ],
                () => {
                    const header = html`
                        <button
                            type="button"
                            class="button-reset row interactive"
                            aria-expanded=${String(isOpen)}
                            ${listen('click', () => {
                                updateState({
                                    expandedWorkLogs: {
                                        ...host.instanceState.expandedWorkLogs,
                                        [entry.key]: !isOpen,
                                    },
                                });
                            })}
                        >
                            ${isWorking
                                ? html`
                                      <div class="live-row">
                                          ${renderWorkLogLine({
                                              icon: renderIcon({
                                                  icon: workItemDisplays[
                                                      liveItem?.kind ||
                                                          entry.items[0]?.kind ||
                                                          ThreadItemKind.ToolCall
                                                  ].icon,
                                              }),
                                              label: html`
                                                  <span class="live-label">
                                                      ${liveItem
                                                          ? describeLiveWorkItem(liveItem)
                                                          : 'Working...'}
                                                  </span>
                                              `,
                                              trailing: nothing,
                                              isWorking: true,
                                          })}
                                      </div>
                                  `
                                : readWorkSummaryMarkup(entry.items)}
                        </button>
                    `;

                    return html`
                        ${renderWorkImages(entry.items)}
                        <div
                            class=${classMap({
                                'work-group-header': true,
                                open: isOpen,
                            })}
                        >
                            ${header}
                        </div>
                        ${isOpen
                            ? html`
                                  <div class="tool-calls-wrapper">
                                      <div
                                          class="tool-calls"
                                          tabindex="0"
                                          role="region"
                                          aria-label="Tool calls"
                                      >
                                          ${guard(
                                              [
                                                  entry.items,
                                                  expandedItems,
                                              ],
                                              () => entry.items.map(renderGuardedWorkItem),
                                          )}
                                      </div>
                                  </div>
                              `
                            : nothing}
                    `;
                },
            );
            state.workLogBindings.set(entry, {
                isOpen,
                isWorking,
                liveItem,
                expandedItems,
                binding,
            });
            return binding;
        }

        function renderUserMessageBody(textWithAttachments: string) {
            const message = splitMessageAttachments(textWithAttachments);
            return html`
                ${renderSentAttachments(message.attachments)}
                ${message.text
                    ? html`
                          <div class="user-bubble">
                              ${renderChatMarkdown({
                                  hasLocalImages: true,
                                  text: message.text,
                                  hasLineBreaks: true,
                                  marks: collectCommandMarks(message.text, commands),
                              })}
                          </div>
                      `
                    : nothing}
            `;
        }

        const entryRenderers: Record<
            TimelineEntryKind,
            (entry: Readonly<TimelineEntry>, isLastEntry: boolean) => HtmlInterpolation
        > = {
            [TimelineEntryKind.UserMessage]({items}) {
                const cached = state.userMessageBindings.get(items);
                if (cached && cached.commands === commands && cached.hourCycle === hourCycle) {
                    return cached.binding;
                }
                const binding = guard(
                    [
                        items,
                        commands,
                        hourCycle,
                    ],
                    () => {
                        return items.map((item) => {
                            return html`
                                <div class="user-entry user-turn" data-turn-id=${item.id}>
                                    <h3 hidden>You</h3>
                                    ${guard(
                                        [
                                            item.text,
                                            commands,
                                        ],
                                        () => renderUserMessageBody(item.text),
                                    )}
                                    ${renderSentTime(item, hourCycle)}
                                </div>
                            `;
                        });
                    },
                );
                state.userMessageBindings.set(items, {
                    commands,
                    hourCycle,
                    binding,
                });
                return binding;
            },
            [TimelineEntryKind.AssistantMessage]: renderAssistantMessages,
            [TimelineEntryKind.QuestionAnswer]({items}) {
                return renderQuestionAnswers(items, hourCycle);
            },
            [TimelineEntryKind.ShellCommand]({items}) {
                const expandedItems = state.expandedItems;
                const cached = state.shellCommandBindings.get(items);
                if (
                    cached &&
                    cached.hourCycle === hourCycle &&
                    cached.expandedItems === expandedItems
                ) {
                    return cached.binding;
                }
                const binding = guard(
                    [
                        items,
                        hourCycle,
                        expandedItems,
                    ],
                    () => {
                        return items.map((item) => {
                            return html`
                                ${renderShellCommandHeader(item, hourCycle)}
                                ${renderGuardedWorkItem(item)}
                            `;
                        });
                    },
                );
                state.shellCommandBindings.set(items, {
                    hourCycle,
                    expandedItems,
                    binding,
                });
                return binding;
            },
            [TimelineEntryKind.Work]: renderWork,
            [TimelineEntryKind.Notice]: renderNotices,
        };

        function readEntryTimings(items: TimelineEntry['items'], entryIndex: number) {
            if (!timingsByEntryIndex) {
                return undefined;
            }
            const cached = timingsByEntryIndex[entryIndex];
            if (cached != undefined) {
                return cached || undefined;
            }
            /** Stays undefined for entries without timings, so they allocate no array. */
            let timings: Readonly<TurnTiming>[] | undefined;
            items.forEach(({id}) => {
                const timing = timingsByItem[id];
                if (check.isDefined(timing)) {
                    timings ||= [];
                    timings.push(timing);
                }
            });
            timingsByEntryIndex[entryIndex] = timings || false;
            return timings;
        }

        function renderEntries() {
            /**
             * Keyed, so the entries an earlier page adds at the top don't refill every element
             * below them, which would also move what's in view.
             */
            return repeat(
                timeline,
                (entry) => entry.key,
                (entry, entryIndex) => {
                    const entryTimings = readEntryTimings(entry.items, entryIndex);
                    const body = entryRenderers[entry.kind](entry, entryIndex === lastEntryIndex);
                    const labels = entryTimings && readTurnTimingLabels(entryTimings, hourCycle);
                    const cached = state.entryBindings.get(entry);
                    if (cached && cached.body === body && cached.labels === labels) {
                        return cached.binding;
                    }
                    const binding = guard(
                        [
                            body,
                            labels,
                        ],
                        () => {
                            return html`
                                ${body} ${labels}
                            `;
                        },
                    );
                    state.entryBindings.set(entry, {
                        body,
                        labels,
                        binding,
                    });
                    return binding;
                },
            );
        }

        /**
         * Steps through every attachment and image the timeline shows, in page order. An image
         * inside a nested element, such as a question, isn't among them, so it opens alone.
         */
        function openAttachment({
            target,
            detail,
        }: Readonly<{
            target: EventTarget | null;
            detail: Readonly<MessageAttachment>;
        }>) {
            const selector = `${VirAiChatSentAttachment.tagName}, ${VirAiChatLocalImage.tagName}`;
            const canShowGallery =
                check.instanceOf(target, Element) &&
                target.getRootNode() === host.shadowRoot &&
                target.matches(selector);
            let index = 0;
            const attachments = canShowGallery
                ? Array.from(
                      host.shadowRoot.querySelectorAll(selector),
                      (element, galleryIndex) => {
                          if (element === target) {
                              index = galleryIndex;
                              return detail;
                          }
                          return element instanceof VirAiChatSentAttachment
                              ? element.instanceInputs.attachment
                              : toLocalImageAttachment(element);
                      },
                  )
                : [
                      detail,
                  ];
            dispatch(
                new events.attachmentOpened({
                    detail: {
                        attachments,
                        index,
                    },
                }),
            );
        }

        return html`
            <div
                class="timeline"
                ${listen(VirAiChatSentAttachment.events.opened, openAttachment)}
                ${listen(VirAiChatLocalImage.events.opened, openAttachment)}
                ${listen('click', openFileLink)}
            >
                ${timeline.length || isRunning
                    ? nothing
                    : html`
                          <p class="empty">Send a message to start the conversation.</p>
                      `}
                ${guard(
                    [
                        timeline,
                        timingsByItem,
                        isLastEntryWorking,
                        commands,
                        hourCycle,
                        state.expandedWorkLogs,
                        state.expandedItems,
                    ],
                    renderEntries,
                )}
                ${(isRunning &&
                    !isLastEntryWorking &&
                    !(lastEntry && findLastLiveTimelineItem(lastEntry.items))) ||
                (!isRunning && backgroundTaskCount)
                    ? html`
                          <div class="working">
                              <div class="working-inner">
                                  <div class="working-text">
                                      ${spinnerMarkup}
                                      ${backgroundTaskCount
                                          ? `Waiting on ${backgroundTaskCount} background ${backgroundTaskCount === 1 ? 'task' : 'tasks'}...`
                                          : 'Working...'}
                                  </div>
                              </div>
                          </div>
                      `
                    : nothing}
            </div>
            ${state.quoteSelection
                ? renderQuotePopover({
                      quoteSelection: state.quoteSelection,
                      onQuote(text) {
                          dispatch(
                              new events.quoteRequested({
                                  detail: text,
                              }),
                          );
                      },
                  })
                : nothing}
        `;
    },
});
