import {type PriorityReasonSource} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {filterMap, getOrSetFromMap} from '@augment-vir/common';
import {type LinearPriorityIssue} from '../linear-api.js';
import {findLinearState} from './linear-state.js';
import {findTicketIds} from './ticket-ids.js';

const priorityTicketIdsByTeamKeys = new WeakMap<
    ReadonlyArray<string>,
    WeakMap<ReadonlyArray<string>, ReadonlyArray<string>>
>();

const priorityLookupsByIssueList = new WeakMap<
    ReadonlyArray<LinearPriorityIssue>,
    Readonly<{
        issuesByIdentifier: ReadonlyMap<
            LinearPriorityIssue['identifier'],
            Readonly<LinearPriorityIssue>
        >;
        reasonsByTicketIds: WeakMap<ReadonlyArray<string>, ReadonlyArray<string>>;
    }>
>();

/** Spares each pass from rebuilding the reason text of an issue it already described. */
const priorityReasonsByIssue = new WeakMap<Readonly<LinearPriorityIssue>, string>();

/**
 * Flags each Build thread whose title, folder, branch, or PR title names a ticket in a priority
 * view.
 */
export const linearPriorityReasons: PriorityReasonSource = {
    findReasons({names, context}) {
        const linearState = findLinearState(context);
        const workspace = linearState?.workspace.value;
        const priority = linearState?.priority.value;
        if (!workspace || !priority?.issues.length) {
            return [];
        }
        const priorityTicketIdsByNames = getOrSetFromMap(
            priorityTicketIdsByTeamKeys,
            workspace.teamKeys,
            () => new WeakMap(),
        );
        const ticketIds = getOrSetFromMap(priorityTicketIdsByNames, names, () => {
            return findTicketIds({
                names,
                teamKeys: workspace.teamKeys,
            });
        });
        if (!ticketIds.length) {
            return [];
        }
        const {issuesByIdentifier, reasonsByTicketIds} = getOrSetFromMap(
            priorityLookupsByIssueList,
            priority.issues,
            () => {
                const firstIssueByIdentifier = new Map<
                    LinearPriorityIssue['identifier'],
                    Readonly<LinearPriorityIssue>
                >();
                priority.issues.forEach((issue) => {
                    if (!firstIssueByIdentifier.has(issue.identifier)) {
                        firstIssueByIdentifier.set(issue.identifier, issue);
                    }
                });
                return {
                    issuesByIdentifier: firstIssueByIdentifier,
                    reasonsByTicketIds: new WeakMap(),
                };
            },
        );
        return getOrSetFromMap(reasonsByTicketIds, ticketIds, () => {
            return filterMap(
                ticketIds,
                (ticketId) => {
                    const issue = issuesByIdentifier.get(ticketId);
                    if (!issue) {
                        return undefined;
                    }
                    return getOrSetFromMap(priorityReasonsByIssue, issue, () => {
                        const viewNames = issue.viewNames
                            .map((viewName) => `"${viewName}"`)
                            .join(', ');
                        return `${ticketId} is in the Linear ${issue.viewNames.length === 1 ? 'view' : 'views'} ${viewNames}.`;
                    });
                },
                check.isDefined,
            );
        });
    },
};
