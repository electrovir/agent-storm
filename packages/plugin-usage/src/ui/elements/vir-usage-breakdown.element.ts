import {type ThreadOrigin} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {type PartialWithUndefined} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
import {tooltip, ViraButton, viraColorPalette, ViraEmphasis, ViraSize, viraThemeByKeys} from 'vira';
import {
    type AuthMethodColor,
    threadOriginPluginLabels,
    type UsageGroup,
    type UsageProvider,
    usageProviderLabels,
    type UsageTotals,
} from '../../usage-api.js';
import {
    findPathName,
    formatTokenCount,
    formatUsd,
    shortenPrUrl,
    UsageMeasure,
    usageMeasureReaders,
} from '../../util/usage-chart.js';

const collapsedRowCount = 10;

/** What a group's row names it by: its own label, else its PR, else its folder. */
function findGroupName(group: Readonly<UsageGroup>) {
    return group.label || (group.prUrl ? shortenPrUrl(group.prUrl) : findPathName(group.folder));
}

function findGroupLocation(group: Readonly<UsageGroup>) {
    const repoName = findPathName(group.repoPath);
    return group.folder === group.repoPath
        ? repoName
        : [
              repoName,
              findPathName(group.folder),
          ].join(' / ');
}

/** One row of a `VirUsageBreakdown` table. */
export type UsageBreakdownRow = Readonly<
    {
        name: string;
        provider: UsageProvider;
        totals: Readonly<UsageTotals>;
    } & PartialWithUndefined<{
        /** Shown under `name`. */
        location: string;
        /** The table shows a Plugin column when any row sets this. */
        origin: ThreadOrigin;
        /** Drawn as a dot before `name` when the table `hasColorDots`. */
        color: AuthMethodColor;
        /** The part of `totals` spent at a faster speed. */
        fastTotals: Readonly<UsageTotals>;
    }>
>;

function toGroupBreakdownRow(group: Readonly<UsageGroup>): UsageBreakdownRow {
    return {
        name: findGroupName(group),
        location: findGroupLocation(group),
        provider: group.provider,
        origin: group.origin || undefined,
        totals: group.totals,
        fastTotals: group.fastTotals || undefined,
    };
}

/** A cost, marked when some tokens couldn't be priced. */
export function renderCost(
    totals: Readonly<UsageTotals>,
    measure: UsageMeasure.Cost | UsageMeasure.RealCost = UsageMeasure.Cost,
) {
    const notes = [
        totals.hasUnpricedTokens ? 'Some tokens used a model without a known price.' : '',
    ].filter(Boolean);
    const cost = formatUsd(usageMeasureReaders[measure](totals));
    return notes.length
        ? html`
              <span ${tooltip(notes.join(' '))}>${cost}*</span>
          `
        : cost;
}

/** A table of usage rows, in the order given. Only the top rows show until the user asks for all. */
export const VirUsageBreakdown = defineAppElement<{
    /** Heads the column of each row's `name`. */
    nameHeader: string;
    rows: ReadonlyArray<UsageBreakdownRow | Readonly<UsageGroup>>;
    /** Leaves room for a dot before every row's `name`, so names line up whether or not one shows. */
    hasColorDots?: boolean | undefined;
}>()({
    tagName: 'vir-usage-breakdown',
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            align-items: flex-start;
            gap: 8px;
            overflow-x: auto;
        }

        table {
            width: 100%;
            border-collapse: collapse;
            font-size: 13px;
        }

        th {
            text-align: left;
            font-weight: normal;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        th,
        td {
            padding: 6px 8px;
            border-bottom: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
        }

        .number {
            text-align: right;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
        }

        .name {
            display: inline-flex;
            align-items: center;
            gap: 6px;
        }

        .dot {
            flex-shrink: 0;
            width: 8px;
            height: 8px;
            border-radius: 50%;
        }

        .location {
            display: block;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .empty {
            font-size: 13px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }
    `,
    state() {
        return {
            isShowingAll: false,
        };
    },
    render({inputs, state, updateState}) {
        if (!inputs.rows.length) {
            return html`
                <span class="empty">No AI usage was recorded in this range.</span>
            `;
        }
        const isCollapsed = !state.isShowingAll && inputs.rows.length > collapsedRowCount;
        const hasSourceColumn = inputs.rows.some((row) => row.origin);
        return html`
            <table>
                <thead>
                    <tr>
                        ${hasSourceColumn
                            ? html`
                                  <th>Plugin</th>
                              `
                            : nothing}
                        <th>${inputs.nameHeader}</th>
                        <th>Provider</th>
                        <th class="number">Tokens</th>
                        <th class="number">Token cost</th>
                        <th class="number">Real cost</th>
                        <th class="number">Fast cost</th>
                    </tr>
                </thead>
                <tbody>
                    ${(isCollapsed ? inputs.rows.slice(0, collapsedRowCount) : inputs.rows).map(
                        (entry) => {
                            const row = 'repoPath' in entry ? toGroupBreakdownRow(entry) : entry;
                            return html`
                                <tr>
                                    ${hasSourceColumn
                                        ? html`
                                              <td>
                                                  ${row.origin
                                                      ? threadOriginPluginLabels[row.origin]
                                                      : ''}
                                              </td>
                                          `
                                        : nothing}
                                    <td>
                                        <span class="name">
                                            ${inputs.hasColorDots
                                                ? html`
                                                      <span
                                                          class="dot"
                                                          style=${row.color
                                                              ? css`
                                                                    background-color: ${viraColorPalette[
                                                                        `vira-${row.color}-500`
                                                                    ].value};
                                                                `
                                                              : nothing}
                                                      ></span>
                                                  `
                                                : nothing}
                                            ${row.name}
                                        </span>
                                        ${row.location
                                            ? html`
                                                  <span class="location">${row.location}</span>
                                              `
                                            : nothing}
                                    </td>
                                    <td>${usageProviderLabels[row.provider]}</td>
                                    <td class="number">
                                        ${formatTokenCount(
                                            usageMeasureReaders[UsageMeasure.Tokens](row.totals),
                                        )}
                                    </td>
                                    <td class="number">${renderCost(row.totals)}</td>
                                    <td class="number">
                                        ${renderCost(row.totals, UsageMeasure.RealCost)}
                                    </td>
                                    <td class="number">
                                        ${row.fastTotals ? renderCost(row.fastTotals) : '–'}
                                    </td>
                                </tr>
                            `;
                        },
                    )}
                </tbody>
            </table>
            ${isCollapsed
                ? html`
                      <${ViraButton.assign({
                          text: 'Show all',
                          buttonSize: ViraSize.Small,
                          buttonEmphasis: ViraEmphasis.Subtle,
                      })}
                          ${listen('click', () => {
                              updateState({
                                  isShowingAll: true,
                              });
                          })}
                      ></${ViraButton}>
                  `
                : nothing}
        `;
    },
});
