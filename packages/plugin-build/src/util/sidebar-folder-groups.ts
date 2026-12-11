import {SidebarGrouping, type Settings} from '@agent-storm/common';
import {getObjectTypedEntries, groupArrayBy} from '@augment-vir/common';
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
    return folderPath
        .split('/')
        .filter(Boolean)
        .slice(0, -1)
        .map((segment) => `/${segment}`)
        .join('');
}

type FolderGroupingParams = Readonly<{
    folders: ReadonlyArray<ThreadRepoGroup>;
    /**
     * Every sidebar folder, shown or not, so a filter that hides one of a parent's two folders
     * doesn't break up their group.
     */
    allFolderPaths: ReadonlyArray<string>;
    manualGroups: ReadonlyArray<Readonly<ManualFolderGroup>> | undefined;
}>;

const folderGroupers: Readonly<
    Record<
        SidebarGrouping,
        (params: FolderGroupingParams) => ReadonlyArray<SidebarFolderGroup> | undefined
    >
> = {
    [SidebarGrouping.Off]() {
        return undefined;
    },
    [SidebarGrouping.Parent]({folders, allFolderPaths}) {
        const pathsByParent = groupArrayBy(allFolderPaths, findParentPath);
        function isInParentGroup(folder: Readonly<ThreadRepoGroup>) {
            return (pathsByParent[findParentPath(folder.repo.path)]?.length ?? 0) > 1;
        }
        return finishGroups({
            groups: getObjectTypedEntries(
                groupArrayBy(folders.filter(isInParentGroup), (folder) => {
                    return findParentPath(folder.repo.path);
                }),
            )
                .map(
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
                )
                .toSorted((first, second) => groupNameCollator.compare(first.name, second.name)),
            otherFolders: folders.filter((folder) => !isInParentGroup(folder)),
        });
    },
    [SidebarGrouping.Manual]({folders, manualGroups}) {
        if (!manualGroups?.length) {
            return undefined;
        }
        /** A folder saved in more than one group shows in the first. */
        const groups = manualGroups.map((manualGroup, groupIndex) => {
            return {
                key: `group:manual:${manualGroup.id}`,
                name: manualGroup.name,
                manualGroup,
                folders: folders.filter((folder) => {
                    return (
                        manualGroup.folders.includes(folder.repo.path) &&
                        !manualGroups.slice(0, groupIndex).some((earlierGroup) => {
                            return earlierGroup.folders.includes(folder.repo.path);
                        })
                    );
                }),
            };
        });
        return finishGroups({
            groups: groups.filter((group) => group.folders.length),
            otherFolders: folders.filter((folder) => {
                return !manualGroups.some((group) => group.folders.includes(folder.repo.path));
            }),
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
