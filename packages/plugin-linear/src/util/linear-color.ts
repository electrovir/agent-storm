import {unsafeCSS} from 'element-vir';

/**
 * A color Linear sent, as CSS. Anything but a hex color becomes the text color, since it's
 * Linear's.
 */
export function toLinearCssColor(color: string) {
    return unsafeCSS(/^#[\da-f]{3,8}$/i.test(color) ? color : 'currentColor');
}
