import {type MaybePromise} from '@augment-vir/common';
import {css, html, listen} from 'element-vir';
import {
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    type ViraIconSvg,
    ViraSize,
    viraThemeByKeys,
} from 'vira';

/** Colors for the `.empty` and `.error` messages. Each element sets its own padding. */
export const linearMessageStyles = css`
    .empty,
    .error {
        color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
    }

    .error {
        color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        white-space: pre-wrap;
    }
`;

/** The small icon-only button the Linear toolbars share. `label` is its tooltip. */
export function renderIconButton({
    icon,
    label,
    onClick,
}: Readonly<{
    icon: ViraIconSvg;
    label: string;
    /** Omit when a surrounding link handles the click. */
    onClick?: (() => MaybePromise<void>) | undefined;
}>) {
    return html`
        <${ViraButton.assign({
            icon,
            buttonSize: ViraSize.Small,
            buttonEmphasis: ViraEmphasis.Subtle,
            color: ViraColorVariant.Neutral,
        })}
            ${tooltip(label)}
            ${listen('click', async () => {
                await onClick?.();
            })}
        ></${ViraButton}>
    `;
}
