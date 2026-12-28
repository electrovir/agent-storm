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
                    allFolders: folders,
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
    it('groups alternate spellings of the same parent path', () => {
        const alternateFolders = [
            '/repos//work///api///',
            'repos/work/web',
        ].map(createFolder);
        assert.deepEquals(
            groupSidebarFolders({
                folders: alternateFolders,
                allFolders: alternateFolders,
                grouping: SidebarGrouping.Parent,
                manualGroups: undefined,
            }),
            [
                {
                    key: 'group:parent:/repos/work',
                    name: 'work',
                    manualGroup: undefined,
                    folders: alternateFolders,
                },
            ],
        );
    });
    it('keeps a parent group whose other folder is filtered out', () => {
        assert.deepEquals(
            summarize(
                groupSidebarFolders({
                    folders: folders.slice(0, 2),
                    allFolders: folders,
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
    it('drops a parent group after its hidden sibling leaves the full list', () => {
        const api = createFolder('/repos/work/api');
        const visibleFolders = [api];
        const params = {
            folders: visibleFolders,
            grouping: SidebarGrouping.Parent,
            manualGroups: undefined,
        };
        assert.deepEquals(
            summarize(
                groupSidebarFolders({
                    ...params,
                    allFolders: [
                        api,
                        createFolder('/repos/work/web'),
                    ],
                }),
            ),
            [
                {
                    name: 'work',
                    folders: ['api'],
                },
            ],
        );
        assert.isUndefined(
            groupSidebarFolders({
                ...params,
                allFolders: visibleFolders,
            }),
        );
    });
    it('groups a newly shown top-level folder with other top-level folders', () => {
        assert.deepEquals(
            summarize(
                groupSidebarFolders({
                    folders: [
                        createFolder('/new'),
                    ],
                    allFolders: [
                        createFolder('/first'),
                        createFolder('/second'),
                    ],
                    grouping: SidebarGrouping.Parent,
                    manualGroups: undefined,
                }),
            ),
            [
                {
                    name: '/',
                    folders: [
                        'new',
                    ],
                },
            ],
        );
    });
    it('uses saved group order and puts duplicate memberships in the first group', () => {
        assert.deepEquals(
            summarize(
                groupSidebarFolders({
                    folders,
                    allFolders: folders,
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
                            name: 'Work',
                            folders: [
                                '/repos/home/notes',
                                '/repos/work/web',
                            ],
                        },
                        {
                            id: 'c',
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
                    name: 'Work',
                    folders: [
                        'web',
                    ],
                },
                {
                    name: 'Other',
                    folders: [
                        'api',
                        'site',
                    ],
                },
            ],
        );
    });
    it('uses the new saved order when a folder belongs to both manual groups', () => {
        const manualGroups = [
            {
                id: 'first',
                name: 'First',
                folders: ['/repos/work/api'],
            },
            {
                id: 'second',
                name: 'Second',
                folders: ['/repos/work/api'],
            },
        ];
        assert.deepEquals(
            [
                manualGroups,
                manualGroups.toReversed(),
                manualGroups,
            ].map((savedGroups) => {
                return groupSidebarFolders({
                    folders,
                    allFolders: folders,
                    grouping: SidebarGrouping.Manual,
                    manualGroups: savedGroups,
                })?.[0]?.manualGroup?.id;
            }),
            [
                'first',
                'second',
                'first',
            ],
        );
    });
    it('shows no groups while grouping is off', () => {
        assert.isUndefined(
            groupSidebarFolders({
                folders,
                allFolders: folders,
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
