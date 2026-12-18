import {SidebarGrouping, type Settings} from '@agent-storm/common';
import {getOrSetFromMap} from '@augment-vir/common';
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

type FolderGroupingParams = Readonly<{
    folders: ReadonlyArray<ThreadRepoGroup>;
    /**
     * Every sidebar folder, shown or not, so a filter that hides one of a parent's two folders
     * doesn't break up their group.
     */
    allFolders: ReadonlyArray<ThreadRepoGroup>;
    manualGroups: ReadonlyArray<Readonly<ManualFolderGroup>> | undefined;
}>;

const parentIndexesByFolderList = new WeakMap<
    FolderGroupingParams['allFolders'],
    Readonly<{
        parentsByPath: Map<string, string>;
        countsByParent: ReadonlyMap<string, number>;
    }>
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
        const {parentsByPath, countsByParent} = getOrSetFromMap(
            parentIndexesByFolderList,
            allFolders,
            () => {
                const parentsByPath = new Map<string, string>();
                const countsByParent = new Map<string, number>();
                allFolders.forEach(({repo}) => {
                    const path = repo.path;
                    const parentPath = getOrSetFromMap(parentsByPath, path, () => {
                        return findParentPath(path);
                    });
                    countsByParent.set(parentPath, (countsByParent.get(parentPath) ?? 0) + 1);
                });
                return {
                    parentsByPath,
                    countsByParent,
                };
            },
        );
        const foldersByParent = new Map<string, ThreadRepoGroup[]>();
        const otherFolders: ThreadRepoGroup[] = [];
        folders.forEach((folder) => {
            const path = folder.repo.path;
            const parentPath = getOrSetFromMap(parentsByPath, path, () => findParentPath(path));
            const groupFolders =
                (countsByParent.get(parentPath) ?? 0) > 1
                    ? getOrSetFromMap(foldersByParent, parentPath, () => [])
                    : otherFolders;
            groupFolders.push(folder);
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
    const newGroupFolders = target && 'newGroup' in target ? target.newGroup.folders : [];
    const withoutFolder = manualGroups.map((group) => {
        return {
            ...group,
            folders: group.folders.filter((path) => {
                return path !== folder && !newGroupFolders.includes(path);
            }),
        };
    });
    const moved = target
        ? 'newGroup' in target
            ? [
                  ...withoutFolder,
                  target.newGroup,
              ]
            : withoutFolder.map((group) => {
                  return group.id === target.groupId
                      ? {
                            ...group,
                            folders: [
                                ...group.folders,
                                folder,
                            ],
                        }
                      : group;
              })
        : withoutFolder;
    return moved.filter((group) => group.folders.length);
}
