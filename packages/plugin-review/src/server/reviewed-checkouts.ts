import {type PullRequestBranch} from '@agent-storm/common';
import {type PluginServerHost} from '@agent-storm/core/server';
import {type SelectFrom} from '@augment-vir/common';
import {isReviewFolder} from 'agent-storm-util';
import {isAbsolute} from 'node:path';
import {readReviewHost} from './review-host.js';

type CheckoutFolders = ReturnType<PluginServerHost['listFolderPrStatuses']>;

const candidatesByFolders = new WeakMap<
    CheckoutFolders,
    Readonly<{branchNames: ReadonlySet<string>; folders: CheckoutFolders}>
>();

export function toReviewedCheckoutKey({owner, repoName, branchName}: Readonly<PullRequestBranch>) {
    return JSON.stringify([
        owner.toLowerCase(),
        repoName.toLowerCase(),
        branchName,
    ]);
}

function findCandidateFolders(
    folders: CheckoutFolders,
    branches: ReadonlyArray<Readonly<PullRequestBranch>>,
) {
    const branchNames = new Set<string>();
    branches.forEach(({branchName}) => {
        branchNames.add(branchName);
    });
    /**
     * Cached by array identity, so only a frozen snapshot can be cached. A relative path would make
     * `isReviewFolder` depend on the working directory. An existing entry already passed this.
     */
    const cached = candidatesByFolders.get(folders);
    if (
        cached?.branchNames.size === branchNames.size &&
        branches.every(({branchName}) => cached.branchNames.has(branchName))
    ) {
        return cached.folders;
    }
    const candidates = folders.filter(({branch, path}) => {
        return branch != undefined && branchNames.has(branch) && !isReviewFolder(path);
    });
    if (
        cached ||
        (Object.isFrozen(folders) &&
            folders.every((folder) => Object.isFrozen(folder) && isAbsolute(folder.path)))
    ) {
        candidatesByFolders.set(folders, {
            branchNames,
            folders: candidates,
        });
    }
    return candidates;
}

export async function findReviewedCheckouts({
    deps,
    branches,
}: Readonly<{
    deps: SelectFrom<PluginServerHost, {listFolderPrStatuses: true}>;
    branches: ReadonlyArray<Readonly<PullRequestBranch>>;
}>) {
    if (!branches.length) {
        return [];
    }
    const folders = findCandidateFolders(deps.listFolderPrStatuses(), branches);
    if (!folders.length) {
        return branches.map(() => undefined);
    }
    const slugs = await Promise.all(
        folders.map(async ({path}) => await readReviewHost().getRepoSlug(path)),
    );
    const remainingKeys = new Set<string>();
    const branchKeys = branches.map((branch) => {
        const key = toReviewedCheckoutKey(branch);
        remainingKeys.add(key);
        return key;
    });
    const checkoutsByBranch = new Map<string, string>();
    /** Stops scanning once every branch has its checkout; the first folder for a branch wins. */
    for (const [
        index,
        folder,
    ] of folders.entries()) {
        const slug = slugs[index];
        if (!slug || folder.branch == undefined) {
            continue;
        }
        const key = toReviewedCheckoutKey({
            owner: slug.owner,
            repoName: slug.name,
            branchName: folder.branch,
        });
        if (remainingKeys.delete(key)) {
            checkoutsByBranch.set(key, folder.path);
            if (!remainingKeys.size) {
                break;
            }
        }
    }
    return branchKeys.map((key) => checkoutsByBranch.get(key));
}
