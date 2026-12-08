import {type FolderInfo, type PullRequestBranch} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {filterMap} from '@augment-vir/common';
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
    deps: Readonly<{
        listFolders(): Promise<ReadonlyArray<Readonly<FolderInfo>>>;
    }>;
    branches: ReadonlyArray<Readonly<PullRequestBranch>>;
}>) {
    if (!branches.length) {
        return [];
    }
    const branchNames = new Set(branches.map((branch) => branch.branchName));
    async function readCheckoutSlug(folder: Readonly<FolderInfo>) {
        return {
            folder,
            slug: await readReviewHost().getRepoSlug(folder.path),
        };
    }

    const candidates = await Promise.all(
        filterMap(
            await deps.listFolders(),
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
    const branchKeys = branches.map(toReviewedCheckoutKey);
    const remainingKeys = new Set(branchKeys);
    const checkoutsByBranch = new Map<string, Readonly<FolderInfo>>();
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
            checkoutsByBranch.set(key, folder);
            if (!remainingKeys.size) {
                break;
            }
        }
    }
    return branchKeys.map((key) => checkoutsByBranch.get(key)?.path);
}
