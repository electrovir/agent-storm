import {type PriorityReasonSource} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {filterMap, getOrSetFromMap} from '@augment-vir/common';
import {type LinearPriorityIssue} from '../linear-api.js';
import {findLinearState} from './linear-state.js';
import {findTicketIds} from './ticket-ids.js';

/** Spares each pass from regrouping the same priority issue list by identifier. */
const priorityIssueIndexes = new WeakMap<
    ReadonlyArray<LinearPriorityIssue>,
    ReadonlyMap<LinearPriorityIssue['identifier'], ReadonlyArray<LinearPriorityIssue>>
>();

/** Spares each pass from rebuilding the reason text of an issue it already described. */
const priorityReasonsByIssue = new WeakMap<Readonly<LinearPriorityIssue>, string>();

/** Flags each Build thread whose title, folder, or branch names a ticket in a priority view. */
export const linearPriorityReasons: PriorityReasonSource = {
    findReasons({names, context}) {
        const linearState = findLinearState(context);
        const workspace = linearState?.workspace.value;
        const priority = linearState?.priority.value;
        if (!workspace || !priority?.issues.length) {
            return [];
        }
        const ticketIds = findTicketIds({
            names,
            teamKeys: workspace.teamKeys,
        });
        if (!ticketIds.length) {
            return [];
        }
        const issuesByIdentifier = getOrSetFromMap(priorityIssueIndexes, priority.issues, () => {
            return Map.groupBy(priority.issues, ({identifier}) => identifier);
        });
        return filterMap(
            ticketIds,
            (ticketId) => {
                const issue = issuesByIdentifier.get(ticketId)?.[0];
                if (!issue) {
                    return undefined;
                }
                return getOrSetFromMap(priorityReasonsByIssue, issue, () => {
                    const viewNames = issue.viewNames.map((viewName) => `"${viewName}"`).join(', ');
                    return `${ticketId} is in the Linear ${issue.viewNames.length === 1 ? 'view' : 'views'} ${viewNames}.`;
                });
            },
            check.isDefined,
        );
    },
};
