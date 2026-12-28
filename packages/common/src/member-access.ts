import {type UserAccess} from './auth-api.js';

/**
 * These take the member's access, which is `undefined` for anyone not restricted (see
 * `getMemberAccess`) and who therefore may use everything. A restricted member's list that is
 * omitted allows everything of its kind, except `folders`, which is always required.
 */
export function canAccessFolder({
    access,
    repoPath,
}: Readonly<{
    access: Readonly<UserAccess> | undefined;
    /** The repo's path, not one of its worktrees'. */
    repoPath: string;
}>) {
    return !access || access.folders.includes(repoPath);
}

export function canAccessPane({
    access,
    paneId,
}: Readonly<{
    access: Readonly<UserAccess> | undefined;
    paneId: string;
}>) {
    return !access?.panes || access.panes.includes(paneId);
}

export function canAccessActivity({
    access,
    activityId,
}: Readonly<{
    access: Readonly<UserAccess> | undefined;
    activityId: string;
}>) {
    return !access?.activities || access.activities.includes(activityId);
}
