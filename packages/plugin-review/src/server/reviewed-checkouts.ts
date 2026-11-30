import {type FolderInfo, type PullRequestBranch} from '@agent-storm/common';
import {doesPathContain} from '@augment-vir/node';
import {manualReviewSkillDir} from 'agent-storm-util';
import {readReviewHost} from './review-host.js';

/** Any folder a PR is reviewed in, whether `/manual-review here` or the Review tab made it. */
export function isReviewFolder(folder: string) {
    return doesPathContain({
        potentialParentPath: manualReviewSkillDir,
        potentialChildPath: folder,
    });
}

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
    const folders = await deps.listFolders();
    const candidates = await Promise.all(
        folders
            .filter((folder) => {
                return (
                    folder.branch != undefined &&
                    branchNames.has(folder.branch) &&
                    !isReviewFolder(folder.path)
                );
            })
            .map(async (folder) => {
                return {
                    folder,
                    slug: await readReviewHost().getRepoSlug(folder.path),
                };
            }),
    );
    const candidatesByBranch = Map.groupBy(candidates, ({folder, slug}) => {
        return slug && folder.branch != undefined
            ? toReviewedCheckoutKey({
                  owner: slug.owner,
                  repoName: slug.name,
                  branchName: folder.branch,
              })
            : undefined;
    });
    return branches.map((branch) => {
        return candidatesByBranch.get(toReviewedCheckoutKey(branch))?.at(0)?.folder.path;
    });
}
