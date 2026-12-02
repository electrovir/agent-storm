import {type PriorityReasonSource} from '@agent-storm/core/frontend';
import {findLinearState} from './linear-state.js';
import {findTicketIds} from './ticket-ids.js';

/** Flags each Build thread whose title, folder, or branch names a ticket in a priority view. */
export const linearPriorityReasons: PriorityReasonSource = {
    findReasons({names, context}) {
        const priority = findLinearState(context)?.priority.value;
        if (!priority?.issues.length) {
            return [];
        }
        return findTicketIds({
            names,
            teamKeys: priority.teamKeys,
        }).flatMap((ticketId) => {
            const issue = priority.issues.find((entry) => entry.identifier === ticketId);
            if (!issue) {
                return [];
            }
            const viewNames = issue.viewNames.map((viewName) => `"${viewName}"`).join(', ');
            return [
                `${ticketId} is in the Linear ${issue.viewNames.length === 1 ? 'view' : 'views'} ${viewNames}.`,
            ];
        });
    },
};
