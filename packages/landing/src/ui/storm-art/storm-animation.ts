import {assertWrap} from '@augment-vir/assert';
import {type AnyDuration, convertDuration} from 'date-vir';
import {type ViraThemeClient, ViraThemeAppliedEvent} from 'vira';
import {createStormField, drawStormFrame, stormPalettes} from './storm-field.js';

const maxFrameGap = {
    milliseconds: 100,
} as const satisfies AnyDuration;

/** Every canvas pixel is filled again on every frame, so denser screens get no extra pixels. */
const maxPixelRatio = 2;

/**
 * Turns the storm on a canvas, counterclockwise like a northern hemisphere storm. It pauses while
 * the canvas is off screen. Nothing draws until the first {@link StormAnimation.resize} call.
 */
export class StormAnimation {
    protected readonly context: CanvasRenderingContext2D;
    protected readonly themeClient: Readonly<ViraThemeClient>;
    protected readonly field = createStormField();
    protected readonly radiansPerMillisecond: number;
    protected readonly removeThemeListener: () => void;
    protected rotation = 0;
    protected isVisible = true;
    protected isPaused = false;
    protected lastFrameTime: number | undefined;
    protected frameRequestId: number | undefined;

    constructor({
        canvas,
        themeClient,
        revolutionDuration,
    }: Readonly<{
        canvas: HTMLCanvasElement;
        themeClient: ViraThemeClient;
        /** How long the storm takes to turn all the way around once. */
        revolutionDuration: Readonly<AnyDuration>;
    }>) {
        this.context = assertWrap.isDefined(canvas.getContext('2d'));
        this.themeClient = themeClient;
        this.radiansPerMillisecond =
            (-2 * Math.PI) /
            convertDuration(revolutionDuration, {
                milliseconds: true,
            }).milliseconds;
        this.removeThemeListener = themeClient.listen(ViraThemeAppliedEvent, this.restart);
        this.restart();
    }

    /** Matches the canvas's pixels to its displayed size, in CSS pixels. */
    public resize({width, height}: Readonly<{width: number; height: number}>) {
        const pixelRatio = Math.min(globalThis.devicePixelRatio, maxPixelRatio);
        this.context.canvas.width = Math.round(width * pixelRatio);
        this.context.canvas.height = Math.round(height * pixelRatio);
        this.draw();
    }

    public setIsVisible(isVisible: boolean) {
        this.isVisible = isVisible;
        this.restart();
    }

    public setIsPaused(isPaused: boolean) {
        if (isPaused === this.isPaused) {
            return;
        }
        this.isPaused = isPaused;
        this.restart();
    }

    public destroy() {
        this.removeThemeListener();
        this.cancelFrame();
    }

    protected readonly restart = () => {
        this.cancelFrame();
        this.lastFrameTime = undefined;
        if (this.isVisible && !this.isPaused) {
            this.frameRequestId = requestAnimationFrame(this.renderFrame);
        } else {
            this.draw();
        }
    };

    protected cancelFrame() {
        if (this.frameRequestId != undefined) {
            cancelAnimationFrame(this.frameRequestId);
            this.frameRequestId = undefined;
        }
    }

    protected draw() {
        drawStormFrame({
            context: this.context,
            field: this.field,
            rotation: this.rotation,
            palette: stormPalettes[this.themeClient.getAppliedTheme()],
        });
    }

    protected readonly renderFrame = (frameTime: number) => {
        /**
         * Browsers stop sending frames to a background tab, so the first frame back would jump the
         * storm by however long the tab was hidden.
         */
        if (this.lastFrameTime != undefined) {
            this.rotation +=
                Math.min(frameTime - this.lastFrameTime, maxFrameGap.milliseconds) *
                this.radiansPerMillisecond;
        }
        this.lastFrameTime = frameTime;
        this.draw();
        this.frameRequestId = requestAnimationFrame(this.renderFrame);
    };
}
