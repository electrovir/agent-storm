// cspell:words forgejo, gitea
import {
    SettingsGroup,
    SettingsSection,
    type AnySettingsSectionContribution,
    type SettingsPlacement,
} from '@agent-storm/core/frontend';
import {getObjectTypedEntries, getOrSetFromMap} from '@augment-vir/common';
import {
    LucideBellIcon,
    LucideBotIcon,
    LucideFolderGitIcon,
    LucideGitBranchIcon,
    LucideKeyboardIcon,
    LucideMessagesSquareIcon,
    LucidePaletteIcon,
    LucidePanelLeftIcon,
    LucidePuzzleIcon,
    LucideServerIcon,
    LucideTerminalIcon,
    LucideUserRoundIcon,
    LucideUsersIcon,
} from 'vira';

type CoreSectionDefinition = Omit<
    AnySettingsSectionContribution,
    'id' | 'pluginId' | 'render' | keyof SettingsPlacement
> &
    SettingsPlacement &
    Readonly<{
        requiresPlugin?: boolean | undefined;
    }>;

type CoreSection = CoreSectionDefinition &
    Readonly<{
        id: SettingsSection;
        pluginId: undefined;
    }>;

export type SettingsPageSection = CoreSection | AnySettingsSectionContribution;

const coreSectionDefinitions: Readonly<Record<SettingsSection, CoreSectionDefinition>> = {
    [SettingsSection.General]: {
        label: 'Appearance',
        navigation: {
            group: SettingsGroup.Preferences,
            icon: LucidePaletteIcon,
        },
        isPerAccount: true,
        searchTerms: [
            'general',
        ],
    },
    [SettingsSection.Typography]: {
        label: 'Fonts',
        coreSection: SettingsSection.General,
        isPerAccount: true,
        searchTerms: [
            'font',
            'family',
            'size',
            'monospace',
            'smoothing',
            'typography',
            'code',
            'prompt',
            'interface',
        ],
    },
    [SettingsSection.Activities]: {
        label: 'Activity tabs',
        navigation: {
            group: SettingsGroup.Preferences,
            icon: LucidePanelLeftIcon,
        },
        searchTerms: [
            'activities',
            'plugin',
            'show',
            'hide',
            'vertical tab',
            'dashboard',
            'debug',
        ],
    },
    [SettingsSection.KeyboardShortcuts]: {
        label: 'Keyboard shortcuts',
        navigation: {
            group: SettingsGroup.Preferences,
            icon: LucideKeyboardIcon,
        },
        isPerAccount: true,
        searchTerms: [
            'keyboard',
            'shortcut',
            'hotkey',
            'keybinding',
        ],
    },
    [SettingsSection.Notifications]: {
        label: 'Notifications',
        navigation: {
            group: SettingsGroup.Preferences,
            icon: LucideBellIcon,
        },
        searchTerms: [
            'notification',
            'push',
            'alert',
            'toast',
        ],
    },
    [SettingsSection.Account]: {
        label: 'Your account',
        navigation: {
            group: SettingsGroup.Preferences,
            icon: LucideUserRoundIcon,
        },
        isPerAccount: true,
        searchTerms: [
            'password',
            'log out',
            'logout',
            'sign out',
        ],
    },
    [SettingsSection.Ai]: {
        label: 'Chat & models',
        navigation: {
            group: SettingsGroup.Automation,
            icon: LucideMessagesSquareIcon,
        },
        requiresPlugin: true,
        searchTerms: [
            'model',
        ],
    },
    [SettingsSection.Bots]: {
        label: 'Bots',
        navigation: {
            group: SettingsGroup.Automation,
            icon: LucideBotIcon,
        },
        requiresPlugin: true,
        searchTerms: [
            'bot',
            'schedule',
        ],
    },
    [SettingsSection.Folders]: {
        label: 'Folders & worktrees',
        navigation: {
            group: SettingsGroup.Workspace,
            icon: LucideFolderGitIcon,
        },
        schemaCardTitle: 'Defaults',
        searchTerms: [
            'repo',
            'worktree',
            'post-worktree',
            'init command',
            'review skill',
            'override',
            'trust',
            'settings files',
        ],
        schemaKeys: [
            'postWorktreeCmd',
            'reviewSkill',
            'allowPlainCheckoutWorktrees',
            'askToPushPrChanges',
        ],
    },
    [SettingsSection.Terminal]: {
        label: 'Terminal',
        navigation: {
            group: SettingsGroup.Workspace,
            icon: LucideTerminalIcon,
        },
        searchTerms: [
            'scrollback',
            'shell',
        ],
        schemaCardTitle: 'Shared settings',
        schemaKeys: [
            'useWebgl',
        ],
    },
    [SettingsSection.Forges]: {
        label: 'GitHub',
        navigation: {
            group: SettingsGroup.Connections,
            icon: LucideGitBranchIcon,
        },
        searchTerms: [
            'git forges',
            'gitea',
            'forgejo',
            'gitlab',
            'bot',
            'polling',
        ],
    },
    [SettingsSection.Plugins]: {
        label: 'Plugins',
        navigation: {
            group: SettingsGroup.System,
            icon: LucidePuzzleIcon,
        },
        searchTerms: [
            'extension',
            'approve',
            'block',
            'trust',
        ],
    },
    [SettingsSection.Users]: {
        label: 'Users',
        navigation: {
            group: SettingsGroup.System,
            icon: LucideUsersIcon,
        },
        searchTerms: [
            'account',
            'login',
            'member',
            'admin',
            'password',
        ],
    },
    [SettingsSection.Maintenance]: {
        label: 'Server & updates',
        navigation: {
            group: SettingsGroup.System,
            icon: LucideServerIcon,
        },
        searchTerms: [
            'daemon',
            'pty',
            'restart',
            'https',
            'logs',
            'maintenance',
        ],
        schemaKeys: [
            'disableUpdateCheck',
            'tlsCertPath',
            'enableDebugLogs',
        ],
    },
};

const coreSections: ReadonlyArray<CoreSection> = getObjectTypedEntries(coreSectionDefinitions).map(
    ([
        id,
        section,
    ]) => {
        return {
            ...section,
            id,
            pluginId: undefined,
        };
    },
);

export type SettingsPage = Readonly<{
    id: string;
    label: string;
    navigation: SettingsPlacement['navigation'];
    searchTerms: ReadonlyArray<string>;
    sections: ReadonlyArray<SettingsPageSection>;
}>;

const settingsPagesByPluginSections = new WeakMap<
    ReadonlyArray<AnySettingsSectionContribution>,
    Readonly<{
        isAdmin: boolean;
        pages: ReadonlyArray<SettingsPage>;
    }>
>();

/**
 * Returns the pages the settings modal shows. A section with a `coreSection` is folded into that
 * page instead of getting its own, and a page with no visible sections is omitted.
 */
export function listSettingsPages(
    pluginSections: ReadonlyArray<AnySettingsSectionContribution>,
    isAdmin: boolean,
) {
    const cached = settingsPagesByPluginSections.get(pluginSections);
    if (cached && cached.isAdmin === isAdmin) {
        return cached.pages;
    }
    const sections = [
        ...coreSections,
        ...pluginSections,
    ];
    /** A per-account section with no placement is reachable only through the Plugins page. */
    const needsDirectory =
        !isAdmin &&
        pluginSections.some((section) => {
            return section.isPerAccount && !section.coreSection && !section.navigation;
        });
    const visibleSectionsByPage = Map.groupBy(
        isAdmin
            ? sections
            : sections.filter((section) => {
                  return (
                      section.isPerAccount ||
                      (section.id === SettingsSection.Plugins && needsDirectory)
                  );
              }),
        ({id, coreSection}) => {
            /** A core section hosted by another core section (Typography) belongs to the outer host. */
            return coreSection
                ? coreSectionDefinitions[coreSection].coreSection || coreSection
                : id;
        },
    );
    const pages = sections.flatMap((page) => {
        if (page.coreSection || (!isAdmin && page.id === SettingsSection.Users)) {
            return [];
        }
        const content = visibleSectionsByPage.get(page.id)?.filter((section) => {
            if (section === page) {
                return section.pluginId != undefined || !section.requiresPlugin;
            }
            return section.coreSection != undefined;
        });
        if (!content?.length) {
            return [];
        }
        return [
            {
                id: page.id,
                label: page.label,
                navigation: page.navigation,
                searchTerms: page.searchTerms,
                sections: content,
            },
        ];
    });
    settingsPagesByPluginSections.set(pluginSections, {
        isAdmin,
        pages,
    });
    return pages;
}

const settingsPageIndexByCatalog = new WeakMap<
    ReadonlyArray<SettingsPage>,
    ReadonlyMap<string, SettingsPage>
>();

/** Accepts a page id or any section id. Falls back to the first page when none match. */
export function findSettingsPage(pages: ReadonlyArray<SettingsPage>, id: string) {
    const firstPage = pages[0];
    if (firstPage?.id === id) {
        return firstPage;
    }
    const byId = getOrSetFromMap(settingsPageIndexByCatalog, pages, () => {
        const index = new Map<string, SettingsPage>();
        pages.forEach((page) => {
            getOrSetFromMap(index, page.id, () => page);
            page.sections.forEach(({id}) => {
                getOrSetFromMap(index, id, () => page);
            });
        });
        return index;
    });
    return byId.get(id) || firstPage;
}
