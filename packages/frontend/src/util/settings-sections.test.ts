import {
    createPluginSettingsSection,
    definePlugin,
    definePluginSettings,
    defineSettingsSection,
    PluginSettingKind,
    SettingsGroup,
    SettingsSection,
} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {LucidePuzzleIcon} from 'vira';
import {findSettingsPage, listSettingsPages} from './settings-sections.js';

const section = {
    pluginId: 'example',
    name: 'settings',
    label: 'Example',
    searchTerms: [],
};
const hosted = defineSettingsSection({
    ...section,
    name: 'hosted',
    coreSection: SettingsSection.Ai,
});
const personal = defineSettingsSection({
    ...section,
    name: 'personal',
    coreSection: SettingsSection.Ai,
    isPerAccount: true,
});

describe(listSettingsPages.name, () => {
    it('shows only the editable contributions on a shared page', () => {
        const pluginSections = [
            hosted,
            personal,
        ];
        assert.deepEquals(
            [
                true,
                false,
            ].map((isAdmin) => {
                return listSettingsPages(pluginSections, isAdmin)
                    .find((page) => page.id === SettingsSection.Ai)
                    ?.sections.map((entry) => entry.id);
            }),
            [
                [
                    hosted.id,
                    personal.id,
                ],
                [personal.id],
            ],
        );
    });
    it('removes empty hosts when their plugin disappears', () => {
        const ids = listSettingsPages([], true).map((page) => page.id);
        assert.isFalse(ids.includes(SettingsSection.Bots));
        assert.isFalse(ids.includes(SettingsSection.Ai));
    });
    it('keeps account-only plugin settings reachable without showing privileged pages', () => {
        const fallback = defineSettingsSection({
            ...section,
            isPerAccount: true,
        });
        const pages = listSettingsPages([fallback], false);
        assert.deepEquals(
            pages
                .filter((page) => page.navigation?.group === SettingsGroup.System)
                .map((page) => page.id),
            [SettingsSection.Plugins],
        );
        assert.strictEquals(findSettingsPage(pages, fallback.id)?.id, fallback.id);
    });
    it('puts a standalone plugin page directly in its group and omits an unused directory', () => {
        const standalone = defineSettingsSection({
            ...section,
            navigation: {
                group: SettingsGroup.Workspace,
                icon: LucidePuzzleIcon,
            },
            isPerAccount: true,
        });
        const pages = listSettingsPages([standalone], false);
        assert.deepEquals(
            pages
                .filter((page) => {
                    return (
                        page.navigation?.group === SettingsGroup.Workspace ||
                        page.id === SettingsSection.Plugins
                    );
                })
                .map((page) => page.id),
            [standalone.id],
        );
    });
    it('places an automatically generated settings form on its host exactly once', () => {
        const form = createPluginSettingsSection(
            definePlugin({
                id: 'shell',
                name: 'Shell',
                description: '',
                settings: {
                    ...definePluginSettings({
                        links: {
                            kind: PluginSettingKind.Boolean,
                            label: 'Links',
                            description: '',
                            default: true,
                        },
                    }),
                    coreSection: SettingsSection.Terminal,
                },
            }),
        );
        assert.deepEquals(
            listSettingsPages([form], true)
                .filter((page) => page.sections.includes(form))
                .map((page) => page.id),
            [SettingsSection.Terminal],
        );
    });
});

describe(findSettingsPage.name, () => {
    it('resolves hosted sections and old font targets to their containing pages', () => {
        const pages = listSettingsPages([hosted], true);
        assert.deepEquals(
            [
                hosted.id,
                SettingsSection.Typography,
            ].map((id) => findSettingsPage(pages, id)?.id),
            [
                SettingsSection.Ai,
                SettingsSection.General,
            ],
        );
    });
    it('falls back to the first visible destination after a plugin is turned off', () => {
        const pages = listSettingsPages([], false);
        assert.strictEquals(findSettingsPage(pages, hosted.id), pages[0]);
    });
    it('opens the first containing page when a later page shares its section id', () => {
        const standalone = defineSettingsSection({
            ...section,
            name: 'hosted',
        });
        const pages = listSettingsPages(
            [
                hosted,
                standalone,
            ],
            true,
        );
        assert.deepEquals(
            {
                standalonePage: pages.find(({id}) => id === standalone.id)?.id,
                selectedPage: findSettingsPage(pages, standalone.id)?.id,
            },
            {
                standalonePage: standalone.id,
                selectedPage: SettingsSection.Ai,
            },
        );
    });
});
