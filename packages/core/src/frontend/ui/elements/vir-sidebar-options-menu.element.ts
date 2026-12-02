import {css, defineElementEvent, html} from 'element-vir';
import {
    createSizedIcon,
    LucideEllipsisIcon,
    renderMenuItemEntries,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraMenuTrigger,
    ViraSize,
    type ViraThemeClient,
    ViraThemeSwitcher,
} from 'vira';
import {sidebarTooltipOptions} from '../../util/sidebar-display.js';
import {defineAppElement} from '../define-app-element.js';

/** Paired with `ViraSize.Large` so mobile tap targets land near Apple's recommended 44px. */
const mobileEllipsisIcon = createSizedIcon(LucideEllipsisIcon, 24);

/**
 * A sidebar header's ellipsis menu: the theme switcher and a Settings item. The parent picks which
 * Settings section `settingsRequest` opens.
 */
export const VirSidebarOptionsMenu = defineAppElement<{
    themeClient: Readonly<ViraThemeClient>;
    mobileModal?: boolean | undefined;
}>()({
    tagName: 'vir-sidebar-options-menu',
    events: {
        settingsRequest: defineElementEvent<void>(),
    },
    styles: css`
        :host {
            display: flex;
        }

        .theme-switcher-menu-row {
            display: flex;
            justify-content: center;
            padding: 8px 10px;
        }
    `,
    render({inputs, dispatch, events}) {
        return html`
            <${ViraMenuTrigger}>
                <${ViraButton.assign({
                    icon: inputs.mobileModal ? mobileEllipsisIcon : LucideEllipsisIcon,
                    buttonSize: inputs.mobileModal ? ViraSize.Large : ViraSize.Small,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    color: ViraColorVariant.Neutral,
                })}
                    slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                    ${tooltip('More options', sidebarTooltipOptions)}
                ></${ViraButton}>
                <div class="theme-switcher-menu-row">
                    <${ViraThemeSwitcher.assign({
                        themeClient: inputs.themeClient,
                    })}></${ViraThemeSwitcher}>
                </div>
                ${renderMenuItemEntries([
                    {
                        content: 'Settings…',
                        onClick() {
                            dispatch(
                                new events.settingsRequest({
                                    detail: undefined,
                                }),
                            );
                        },
                    },
                ])}
            </${ViraMenuTrigger}>
        `;
    },
});
