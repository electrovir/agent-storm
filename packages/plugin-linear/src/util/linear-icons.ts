// cspell:word unstarted
import {mapObjectValues, type SelectFrom} from '@augment-vir/common';
import {css, html, svg, type HtmlInterpolation} from 'element-vir';
import {viraThemeByKeys} from 'vira';
import {
    LinearPriority,
    LinearStateType,
    type LinearUser,
    type LinearWorkflowState,
} from '../linear-api.js';
import {toLinearCssColor} from './linear-color.js';

/** Shared by every icon here so they line up in rows and menus. */
export const linearIconStyles = css`
    .linear-icon {
        flex-shrink: 0;
        width: 14px;
        height: 14px;
    }

    .linear-avatar {
        display: inline-flex;
        flex-shrink: 0;
        justify-content: center;
        align-items: center;
        width: 18px;
        height: 18px;
        overflow: hidden;
        border-radius: 50%;
        font-size: 9px;
        font-weight: 600;
        background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background.value};

        & img {
            width: 100%;
            height: 100%;
            object-fit: cover;
        }

        &.unassigned {
            border: 1px dashed currentColor;
            background: none;
            box-sizing: border-box;
            opacity: 0.6;
        }
    }
`;

const stateIcons: Readonly<Record<LinearStateType, () => HtmlInterpolation>> = {
    [LinearStateType.Triage]() {
        return svg`
            <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5" />
            <path d="M4.5 7h5M7.5 5l2 2-2 2" fill="none" stroke="currentColor" stroke-width="1.2" />
        `;
    },
    [LinearStateType.Backlog]() {
        return svg`
            <circle
                cx="7"
                cy="7"
                r="5.5"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-dasharray="2 1.6"
            />
        `;
    },
    [LinearStateType.Unstarted]() {
        return svg`
            <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5" />
        `;
    },
    [LinearStateType.Started]() {
        return svg`
            <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5" />
            <path d="M7 3.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" />
        `;
    },
    [LinearStateType.Completed]() {
        return svg`
            <circle cx="7" cy="7" r="6.25" fill="currentColor" />
            <path
                d="M4.5 7.2l1.7 1.7 3.4-3.6"
                fill="none"
                stroke="white"
                stroke-width="1.4"
                stroke-linecap="round"
                stroke-linejoin="round"
            />
        `;
    },
    [LinearStateType.Canceled]() {
        return svg`
            <circle cx="7" cy="7" r="6.25" fill="currentColor" />
            <path
                d="M5 5l4 4M9 5l-4 4"
                fill="none"
                stroke="white"
                stroke-width="1.4"
                stroke-linecap="round"
            />
        `;
    },
    [LinearStateType.Duplicate]() {
        return stateIcons[LinearStateType.Canceled]();
    },
};

/** A workflow state's icon in its color, as Linear draws it. */
export function renderStateIcon(
    state: Readonly<SelectFrom<LinearWorkflowState, {type: true; color: true}>>,
) {
    return html`
        <svg
            class="linear-icon"
            viewBox="0 0 14 14"
            style=${css`
                color: ${toLinearCssColor(state.color)};
            `}
        >
            ${stateIcons[state.type]()}
        </svg>
    `;
}

/** How many of a priority icon's three bars are filled. */
function renderPriorityBars(filledCount: number) {
    return [
        0,
        1,
        2,
    ].map((index) => {
        const height = 4 + index * 3;
        return svg`
            <rect
                x=${1.5 + index * 4}
                y=${12 - height}
                width="3"
                height=${height}
                rx="1"
                fill="currentColor"
                opacity=${index < filledCount ? 1 : 0.3}
            />
        `;
    });
}

const priorityIcons = mapObjectValues(
    {
        [LinearPriority.None]: svg`
            <path
                d="M2.5 7h2M6 7h2M9.5 7h2"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                opacity="0.6"
            />
        `,
        [LinearPriority.Urgent]: svg`
            <rect
                x="1"
                y="1"
                width="12"
                height="12"
                rx="3"
                style=${css`
                    fill: ${viraThemeByKeys.red.foreground.body.foreground.value};
                `}
            />
            <path d="M7 3.8v4" stroke="white" stroke-width="1.6" stroke-linecap="round" />
            <circle cx="7" cy="10.2" r="0.9" fill="white" />
        `,
        [LinearPriority.High]: renderPriorityBars(3),
        [LinearPriority.Medium]: renderPriorityBars(2),
        [LinearPriority.Low]: renderPriorityBars(1),
    } satisfies Record<LinearPriority, HtmlInterpolation>,
    (_priority, contents) => {
        return html`
            <svg class="linear-icon" viewBox="0 0 14 14">${contents}</svg>
        `;
    },
);

export function renderPriorityIcon(priority: LinearPriority) {
    return priorityIcons[priority];
}

/** The user's picture, or their initial when they have none. A dashed circle for nobody. */
export function renderAvatar(
    user: Readonly<SelectFrom<LinearUser, {name: true; avatarUrl: true}>> | undefined,
) {
    if (!user) {
        return html`
            <span class="linear-avatar unassigned"></span>
        `;
    }
    return html`
        <span class="linear-avatar">
            ${user.avatarUrl
                ? html`
                      <img src=${user.avatarUrl} alt="" referrerpolicy="no-referrer" />
                  `
                : user.name.slice(0, 1).toUpperCase()}
        </span>
    `;
}

/** A small swatch in a project's, label's, or view's color. */
export function renderColorDot(color: string) {
    return html`
        <svg class="linear-icon" viewBox="0 0 14 14">
            <circle
                cx="7"
                cy="7"
                r="4"
                style=${css`
                    fill: ${toLinearCssColor(color)};
                `}
            />
        </svg>
    `;
}
