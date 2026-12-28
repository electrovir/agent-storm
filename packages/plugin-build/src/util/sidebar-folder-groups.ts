import {SidebarGrouping, type Settings} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {filterMap, getOrSetFromMap} from '@augment-vir/common';
import {findPathName, type ThreadRepoGroup} from './thread-timeline.js';

/** One of the groups "manual" sidebar grouping shows. */
export type ManualFolderGroup = NonNullable<Settings['sidebarFolderGroups']>[number];

/** A group header in the Build sidebar and the folders listed under it. */
export type SidebarFolderGroup = Readonly<{
    /** Never a folder path, so it can share the sidebar's collapsed list with folders. */
    key: string;
    name: string;
    /** Undefined for a parent folder's group and for Other. */
    manualGroup: Readonly<ManualFolderGroup> | undefined;
    folders: ReadonlyArray<ThreadRepoGroup>;
}>;

export const otherFolderGroupKey = 'group:other';

const groupNameCollator = new Intl.Collator(undefined, {
    sensitivity: 'base',
});

/** Frontend code has no `node:path`, and every saved folder path is absolute. */
function findParentPath(folderPath: string) {
    let nameEnd = folderPath.length;
    while (nameEnd > 0 && folderPath.charAt(nameEnd - 1) === '/') {
        nameEnd--;
    }
    let parentEnd = folderPath.lastIndexOf('/', nameEnd - 1);
    while (parentEnd > 0 && folderPath.charAt(parentEnd - 1) === '/') {
        parentEnd--;
    }
    if (parentEnd <= 0) {
        return '';
    }
    const parent = folderPath.slice(0, parentEnd).replace(/\/{2,}/g, '/');
    return parent.startsWith('/') ? parent : `/${parent}`;
}

const parentPathsByRepo = new WeakMap<ThreadRepoGroup['repo'], string>();

function readParentPath(repo: ThreadRepoGroup['repo']) {
    const cached = parentPathsByRepo.get(repo);
    if (cached != undefined) {
        return cached;
    }
    const parentPath = findParentPath(repo.path);
    parentPathsByRepo.set(repo, parentPath);
    return parentPath;
}

type FolderGroupingParams = Readonly<{
    folders: ReadonlyArray<ThreadRepoGroup>;
    /**
     * Every sidebar folder, shown or not, so a filter that hides one of a parent's two folders
     * doesn't break up their group.
     */
    allFolders: ReadonlyArray<ThreadRepoGroup>;
    manualGroups: ReadonlyArray<Readonly<ManualFolderGroup>> | undefined;
}>;

const parentCountsByFolderList = new WeakMap<
    FolderGroupingParams['allFolders'],
    ReadonlyMap<string, number>
>();
const manualGroupIndexesByList = new WeakMap<
    NonNullable<FolderGroupingParams['manualGroups']>,
    ReadonlyMap<string, number>
>();

const folderGroupers: Readonly<
    Record<
        SidebarGrouping,
        (params: FolderGroupingParams) => ReadonlyArray<SidebarFolderGroup> | undefined
    >
> = {
    [SidebarGrouping.Off]() {
        return undefined;
    },
    [SidebarGrouping.Parent]({folders, allFolders}) {
        if (!folders.length) {
            return undefined;
        }
        const countsByParent = getOrSetFromMap(parentCountsByFolderList, allFolders, () => {
            const counts = new Map<string, number>();
            allFolders.forEach(({repo}) => {
                const parentPath = readParentPath(repo);
                counts.set(parentPath, (counts.get(parentPath) ?? 0) + 1);
            });
            return counts;
        });
        const foldersByParent = new Map<string, ThreadRepoGroup[]>();
        const otherFolders: ThreadRepoGroup[] = [];
        folders.forEach((folder) => {
            const parentPath = readParentPath(folder.repo);
            if ((countsByParent.get(parentPath) ?? 0) <= 1) {
                otherFolders.push(folder);
                return;
            }
            const groupFolders = foldersByParent.get(parentPath);
            if (groupFolders) {
                groupFolders.push(folder);
            } else {
                foldersByParent.set(parentPath, [
                    folder,
                ]);
            }
        });
        return finishGroups({
            groups: Array.from(
                foldersByParent,
                ([
                    parentPath,
                    parentFolders,
                ]) => {
                    return {
                        key: `group:parent:${parentPath}`,
                        name: findPathName(parentPath) || '/',
                        manualGroup: undefined,
                        folders: parentFolders,
                    };
                },
            ).sort((first, second) => groupNameCollator.compare(first.name, second.name)),
            otherFolders,
        });
    },
    [SidebarGrouping.Manual]({folders, manualGroups}) {
        if (!manualGroups?.length || !folders.length) {
            return undefined;
        }
        const groupIndexByPath = getOrSetFromMap(manualGroupIndexesByList, manualGroups, () => {
            const groupIndexByPath = new Map<string, number>();
            manualGroups.forEach((group, index) => {
                group.folders.forEach((path) => {
                    /** A folder saved in more than one group shows in the first. */
                    if (!groupIndexByPath.has(path)) {
                        groupIndexByPath.set(path, index);
                    }
                });
            });
            return groupIndexByPath;
        });
        const foldersByGroup: (ThreadRepoGroup[] | undefined)[] = [];
        const otherFolders: ThreadRepoGroup[] = [];
        folders.forEach((folder) => {
            const groupIndex = groupIndexByPath.get(folder.repo.path);
            if (groupIndex == undefined) {
                otherFolders.push(folder);
            } else {
                foldersByGroup[groupIndex] ||= [];
                foldersByGroup[groupIndex].push(folder);
            }
        });
        const groups: SidebarFolderGroup[] = [];
        manualGroups.forEach((manualGroup, index) => {
            const groupFolders = foldersByGroup[index];
            if (groupFolders) {
                groups.push({
                    key: `group:manual:${manualGroup.id}`,
                    name: manualGroup.name,
                    manualGroup,
                    folders: groupFolders,
                });
            }
        });
        return finishGroups({
            groups,
            otherFolders,
        });
    },
};

/**
 * Splits `folders`, already in the sidebar's order, into the groups `grouping` asks for, keeping
 * that order within each group. Undefined while grouping is off or when no folder would be in a
 * group other than Other, so the sidebar lists its folders without headers.
 */
export function groupSidebarFolders({
    grouping,
    ...params
}: FolderGroupingParams &
    Readonly<{
        grouping: SidebarGrouping | undefined;
    }>) {
    return folderGroupers[grouping || SidebarGrouping.Off](params);
}

function finishGroups({
    groups,
    otherFolders,
}: Readonly<{
    groups: ReadonlyArray<SidebarFolderGroup>;
    otherFolders: ReadonlyArray<ThreadRepoGroup>;
}>) {
    if (!groups.length) {
        return undefined;
    }
    return otherFolders.length
        ? [
              ...groups,
              {
                  key: otherFolderGroupKey,
                  name: 'Other',
                  manualGroup: undefined,
                  folders: otherFolders,
              },
          ]
        : groups;
}

/**
 * `manualGroups` after `folder` was dropped on `target`: into that group, into a new group with
 * that other folder when it has no group yet, or out of every group for `undefined`. Groups left
 * without folders drop out.
 */
export function moveFolderToGroup({
    manualGroups,
    folder,
    target,
}: Readonly<{
    manualGroups: ReadonlyArray<Readonly<ManualFolderGroup>>;
    folder: string;
    target:
        | Readonly<{
              groupId: ManualFolderGroup['id'];
          }>
        | Readonly<{
              newGroup: Readonly<ManualFolderGroup>;
          }>
        | undefined;
}>) {
    const newGroup = target && 'newGroup' in target ? target.newGroup : undefined;
    const targetGroupId = target && !('newGroup' in target) ? target.groupId : undefined;
    const moved = filterMap(
        manualGroups,
        (group) => {
            const folders = group.folders.filter((path) => {
                return path !== folder && !newGroup?.folders.includes(path);
            });
            if (targetGroupId != undefined && group.id === targetGroupId) {
                folders.push(folder);
            }
            return folders.length
                ? {
                      ...group,
                      folders,
                  }
                : undefined;
        },
        check.isDefined,
    );
    if (newGroup?.folders.length) {
        moved.push(newGroup);
    }
    return moved;
}
