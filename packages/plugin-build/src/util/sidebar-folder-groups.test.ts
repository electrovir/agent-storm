import {SidebarGrouping} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {groupSidebarFolders, moveFolderToGroup} from './sidebar-folder-groups.js';
import {type ThreadRepoGroup} from './thread-timeline.js';

function createFolder(path: string): ThreadRepoGroup {
    return {
        repo: {
            path,
            name: path.split('/').at(-1) || '',
        },
        threads: [],
        latestThreadUpdate: 0,
    };
}

const folders = [
    '/repos/work/api',
    '/repos/solo/tool',
    '/repos/home/site',
    '/repos/work/web',
    '/repos/home/notes',
].map(createFolder);

function summarize(groups: ReturnType<typeof groupSidebarFolders>) {
    return groups?.map((group) => {
        return {
            name: group.name,
            folders: group.folders.map((folder) => folder.repo.name),
        };
    });
}

describe(groupSidebarFolders.name, () => {
    it('groups folders that share an immediate parent and puts the rest in Other', () => {
        assert.deepEquals(
            summarize(
                groupSidebarFolders({
                    folders,
                    allFolderPaths: folders.map(({repo}) => repo.path),
                    grouping: SidebarGrouping.Parent,
                    manualGroups: undefined,
                }),
            ),
            [
                {
                    name: 'home',
                    folders: [
                        'site',
                        'notes',
                    ],
                },
                {
                    name: 'work',
                    folders: [
                        'api',
                        'web',
                    ],
                },
                {
                    name: 'Other',
                    folders: [
                        'tool',
                    ],
                },
            ],
        );
    });
    it('keeps a parent group whose other folder is filtered out', () => {
        assert.deepEquals(
            summarize(
                groupSidebarFolders({
                    folders: folders.slice(0, 2),
                    allFolderPaths: folders.map(({repo}) => repo.path),
                    grouping: SidebarGrouping.Parent,
                    manualGroups: undefined,
                }),
            ),
            [
                {
                    name: 'work',
                    folders: [
                        'api',
                    ],
                },
                {
                    name: 'Other',
                    folders: [
                        'tool',
                    ],
                },
            ],
        );
    });
    it('lists manual groups in their saved order', () => {
        assert.deepEquals(
            summarize(
                groupSidebarFolders({
                    folders,
                    allFolderPaths: folders.map(({repo}) => repo.path),
                    grouping: SidebarGrouping.Manual,
                    manualGroups: [
                        {
                            id: 'b',
                            name: 'Personal',
                            folders: [
                                '/repos/home/notes',
                                '/repos/solo/tool',
                            ],
                        },
                        {
                            id: 'a',
                            name: 'Empty',
                            folders: [
                                '/repos/removed',
                            ],
                        },
                    ],
                }),
            ),
            [
                {
                    name: 'Personal',
                    folders: [
                        'tool',
                        'notes',
                    ],
                },
                {
                    name: 'Other',
                    folders: [
                        'api',
                        'site',
                        'web',
                    ],
                },
            ],
        );
    });
    it('shows no groups while grouping is off', () => {
        assert.isUndefined(
            groupSidebarFolders({
                folders,
                allFolderPaths: folders.map(({repo}) => repo.path),
                grouping: SidebarGrouping.Off,
                manualGroups: undefined,
            }),
        );
    });
});

describe(moveFolderToGroup.name, () => {
    const manualGroups = [
        {
            id: 'one',
            name: 'One',
            folders: [
                '/a',
                '/b',
            ],
        },
        {
            id: 'two',
            name: 'Two',
            folders: [
                '/c',
            ],
        },
    ];

    it('moves a folder into another group and drops the group it emptied', () => {
        assert.deepEquals(
            moveFolderToGroup({
                manualGroups,
                folder: '/c',
                target: {
                    groupId: 'one',
                },
            }),
            [
                {
                    id: 'one',
                    name: 'One',
                    folders: [
                        '/a',
                        '/b',
                        '/c',
                    ],
                },
            ],
        );
    });
    it('makes a new group and takes a folder out of every group', () => {
        assert.deepEquals(
            moveFolderToGroup({
                manualGroups: moveFolderToGroup({
                    manualGroups,
                    folder: '/a',
                    target: {
                        newGroup: {
                            id: 'three',
                            name: 'Three',
                            folders: [
                                '/d',
                                '/a',
                            ],
                        },
                    },
                }),
                folder: '/b',
                target: undefined,
            }),
            [
                {
                    id: 'two',
                    name: 'Two',
                    folders: [
                        '/c',
                    ],
                },
                {
                    id: 'three',
                    name: 'Three',
                    folders: [
                        '/d',
                        '/a',
                    ],
                },
            ],
        );
    });
});
