import {type PullRequestBranch} from '@agent-storm/common';
import {type PluginServerHost} from '@agent-storm/core/server';
import {check} from '@augment-vir/assert';
import {filterMap, type SelectFrom} from '@augment-vir/common';
import {isReviewFolder} from 'agent-storm-util';
import {readReviewHost} from './review-host.js';

export function toReviewedCheckoutKey({owner, repoName, branchName}: Readonly<PullRequestBranch>) {
    return JSON.stringify([
        owner.toLowerCase(),
        repoName.toLowerCase(),
        branchName,
    ]);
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
    const branchNames = new Set<string>();
    branches.forEach(({branchName}) => {
        branchNames.add(branchName);
    });
    async function readCheckoutSlug(
        folder: ReturnType<PluginServerHost['listFolderPrStatuses']>[number],
    ) {
        return {
            folder,
            slug: await readReviewHost().getRepoSlug(folder.path),
        };
    }

    const candidates = await Promise.all(
        filterMap(
            deps.listFolderPrStatuses(),
            (folder) => {
                return folder.branch != undefined &&
                    branchNames.has(folder.branch) &&
                    !isReviewFolder(folder.path)
                    ? readCheckoutSlug(folder)
                    : undefined;
            },
            check.isDefined,
        ),
    );
    const remainingKeys = new Set<string>();
    const branchKeys = branches.map((branch) => {
        const key = toReviewedCheckoutKey(branch);
        remainingKeys.add(key);
        return key;
    });
    const checkoutsByBranch = new Map<string, string>();
    /** Stops scanning once every branch has its checkout; the first folder for a branch wins. */
    for (const {folder, slug} of candidates) {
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
