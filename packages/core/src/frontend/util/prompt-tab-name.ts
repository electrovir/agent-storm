import {check} from '@augment-vir/assert';

/**
 * Asks for a tab's new name. Undefined when the user cancels.
 *
 * A native prompt rather than a modal: it's the smallest thing that does the job, and
 * `vir-terminal` already uses `window.prompt` for its paste fallback.
 */
export function promptTabName(label: string) {
    const name = window.prompt('Tab name (empty to use its type):', label);
    return check.isDefined(name) ? name : undefined;
}
