import {AntigravityLogoIcon, ClaudeLogoIcon, OpenAiLogoIcon} from '@agent-storm/core/frontend';
import {createSizedIcon, LucideServerIcon, type ViraIconSvg} from 'vira';
import {AiProvider} from '../../build-api.js';

/** Provider logos sized for a model row and the button. The Codex logo takes the text color. */
export const providerIcons: Record<AiProvider, ViraIconSvg> = {
    [AiProvider.Claude]: createSizedIcon(ClaudeLogoIcon, 16),
    [AiProvider.Codex]: createSizedIcon(OpenAiLogoIcon, 16),
    [AiProvider.Antigravity]: createSizedIcon(AntigravityLogoIcon, 16),
    [AiProvider.Custom]: createSizedIcon(LucideServerIcon, 16),
};

/** Provider logos sized for the picker's provider rail. */
export const railProviderIcons: Record<AiProvider, ViraIconSvg> = {
    [AiProvider.Claude]: createSizedIcon(ClaudeLogoIcon, 20),
    [AiProvider.Codex]: createSizedIcon(OpenAiLogoIcon, 20),
    [AiProvider.Antigravity]: createSizedIcon(AntigravityLogoIcon, 20),
    [AiProvider.Custom]: createSizedIcon(LucideServerIcon, 20),
};
