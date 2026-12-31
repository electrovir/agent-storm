import {type PriorityReasonSource} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {filterMap, getObjectTypedValues, getOrSetFromMap} from '@augment-vir/common';
import {type LinearPriorityIssue, type LinearWorkspace} from '../linear-api.js';
import {findLinearState} from './linear-state.js';
import {findTicketIds} from './ticket-ids.js';

const teamKeysByWorkspaces = new WeakMap<
    Readonly<Partial<Record<string, LinearWorkspace>>>,
    ReadonlyArray<string>
>();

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
 * view across any connected Linear workspace.
 */
export const linearPriorityReasons: PriorityReasonSource = {
    findReasons({names, context}) {
        const linearState = findLinearState(context);
        const workspaces = linearState?.workspaces.value;
        const priority = linearState?.priority.value;
        if (!workspaces || !priority?.issues.length) {
            return [];
        }
        const teamKeys = getOrSetFromMap(teamKeysByWorkspaces, workspaces, () => {
            const keys = new Set<string>();
            getObjectTypedValues(workspaces).forEach((workspace) => {
                workspace.teamKeys.forEach((key) => {
                    keys.add(key);
                });
            });
            return [
                ...keys,
            ];
        });
        if (!teamKeys.length) {
            return [];
        }
        const priorityTicketIdsByNames = getOrSetFromMap(
            priorityTicketIdsByTeamKeys,
            teamKeys,
            () => new WeakMap(),
        );
        const ticketIds = getOrSetFromMap(priorityTicketIdsByNames, names, () => {
            return findTicketIds({
                names,
                teamKeys,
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
