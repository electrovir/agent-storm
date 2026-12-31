import {PaneStatus} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {mapObjectValues} from '@augment-vir/common';
import {css, guard, html, type HtmlInterpolation} from 'element-vir';
import {
    createSizedIcon,
    LucideHourglassIcon,
    LucideLoaderIcon,
    tooltip,
    ViraIcon,
    viraThemeByKeys,
    type ViraIconSvg,
} from 'vira';
import {defineAppElement} from '../define-app-element.js';
import {spinAnimationCss, spinKeyframesCss} from './spin-styles.js';

/** The status a label shows an activity indicator for. */
export function toPaneTabLabelStatus(status: PaneStatus | undefined) {
    return !status || status === PaneStatus.Idle || status === PaneStatus.Exited
        ? PaneStatus.None
        : status;
}

const activityIndicators = mapObjectValues(
    {
        [PaneStatus.None]: undefined,
        [PaneStatus.Busy]: {
            icon: createSizedIcon(LucideLoaderIcon, 14),
            title: 'Working',
        },
        [PaneStatus.Stalled]: {
            icon: createSizedIcon(LucideHourglassIcon, 14),
            title: 'Unfinished work, but no sign of activity for a while. It may be stuck.',
        },
    } satisfies Record<
        ReturnType<typeof toPaneTabLabelStatus>,
        Readonly<{icon: ViraIconSvg; title: string}> | undefined
    >,
    (status, indicator) => {
        if (!indicator) {
            return undefined;
        }
        const template = html`
            <span
                class="activity"
                ${tooltip(indicator.title)}
                ?data-busy=${status === PaneStatus.Busy}
                ?data-stalled=${status === PaneStatus.Stalled}
            >
                <${ViraIcon.assign({
                    icon: indicator.icon,
                })}></${ViraIcon}>
            </span>
        `;
        return guard([status], () => template);
    },
);

const defaultIconBindings = new WeakMap<ViraIconSvg, HtmlInterpolation>();

function createDefaultIconBinding(icon: ViraIconSvg | undefined) {
    const binding = guard([icon], () => {
        return html`
            <${ViraIcon.assign({
                icon,
            })}></${ViraIcon}>
        `;
    });
    if (icon) {
        defaultIconBindings.set(icon, binding);
    }
    return binding;
}

const missingIconBinding = createDefaultIconBinding(undefined);

/**
 * A pane tab's label: its kind's icon, its name, and what its session is doing. It renders inside
 * `ViraTabs`' shadow DOM, so it carries its own styles.
 */
export const VirPaneTabLabel = defineAppElement<{
    label: string;
    icon: ViraIconSvg;
    /** Shown instead of `icon`. */
    iconContent?: HtmlInterpolation | undefined;
    /** Shown instead of `label`. */
    labelContent?: HtmlInterpolation | undefined;
    /** An active status shows its activity indicator instead of the icon. */
    status?: PaneStatus | undefined;
}>()({
    tagName: 'vir-pane-tab-label',
    styles: css`
        :host {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            /*
             * ViraTabs turns off pointer events on the selected tab's link, which would keep the
             * selected tab's tooltip from ever opening. Clicking the selected tab still does
             * nothing: staticTabRouter cancels the link and ViraTabs skips selecting it again.
             */
            pointer-events: auto;
        }

        .activity {
            display: inline-flex;
            color: ${viraThemeByKeys.pink.foreground.header.foreground.value};
        }

        .activity[data-busy] ${ViraIcon} {
            ${spinAnimationCss}
        }

        .activity[data-stalled] {
            color: ${viraThemeByKeys.yellow.foreground.header.foreground.value};
        }

        ${spinKeyframesCss}
    `,
    render({inputs}) {
        const iconContent = inputs.iconContent;
        const icon = iconContent == undefined ? inputs.icon : undefined;
        return html`
            ${activityIndicators[toPaneTabLabelStatus(inputs.status)] ||
            (iconContent ??
                (check.isDefined(icon)
                    ? (defaultIconBindings.get(icon) ?? createDefaultIconBinding(icon))
                    : missingIconBinding))}
            <span>${inputs.labelContent ?? inputs.label}</span>
        `;
    },
});
