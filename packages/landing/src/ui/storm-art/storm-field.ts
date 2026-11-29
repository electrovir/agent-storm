import {assertWrap, check} from '@augment-vir/assert';
import {createArray, getObjectTypedValues} from '@augment-vir/common';
import {ViraThemeSelection} from 'vira';
import {type SiteTheme, siteColorValues} from '../styles/site-theme.js';

/** One short wind streak, placed in the storm's polar coordinates before its elliptical warp. */
type Streak = {
    radius: number;
    angle: number;
    length: number;
};

/** Streaks that share a stroke style, so a whole batch draws with one `stroke()` call. */
type StreakBatch = {
    tintIndex: TintIndex;
    opacity: number;
    lineWidth: number;
    streaks: ReadonlyArray<Readonly<Streak>>;
};

export type StormField = {
    width: number;
    height: number;
    centerX: number;
    centerY: number;
    batches: ReadonlyArray<Readonly<StreakBatch>>;
};

type TintIndex = 0 | 1 | 2;

export type StormPalette = {
    sky: string;
    grid: string;
    /** RGB channels, so the eye can fade out to transparent. */
    eyeTint: string;
    eyeOpacity: number;
    /** RGB channels, so each batch can add its own opacity. */
    streakTints: Readonly<Record<TintIndex, string>>;
};

export const stormPalettes = {
    [ViraThemeSelection.Light]: {
        sky: siteColorValues.stormSky[ViraThemeSelection.Light],
        grid: 'rgba(16,45,65,.12)',
        eyeTint: '255,255,255',
        eyeOpacity: 0.45,
        streakTints: {
            0: '31,79,112',
            1: '43,192,220',
            2: '12,101,120',
        },
    },
    [ViraThemeSelection.Dark]: {
        sky: siteColorValues.stormSky[ViraThemeSelection.Dark],
        grid: 'rgba(214,236,242,.1)',
        eyeTint: '214,236,242',
        eyeOpacity: 0.12,
        streakTints: {
            0: '166,229,240',
            1: '43,192,220',
            2: '110,160,180',
        },
    },
} as const satisfies Record<SiteTheme, StormPalette>;

/** The storm is laid out in this space and scaled to cover whatever canvas draws it. */
const fieldSize = {
    width: 1080,
    height: 760,
} as const;

const eyeRadius = 90;

/** How the storm's circles are squashed into tilted ellipses. */
const stormStretch = {
    x: 1.14,
    y: 0.82,
    tilt: 0.25,
} as const;

/**
 * Canvas stroke state changes cost far more than the strokes themselves, so each streak's opacity
 * and width snap to a few levels and streaks sharing both draw together.
 */
const opacityLevelCount = 8;
const lineWidthStep = 0.25;

const streakPointIndexes = createArray(5, (index) => index);

const logoShapes = [
    {
        points: [
            [
                4,
                34,
            ],
            [
                22,
                2,
            ],
            [
                30,
                22,
            ],
            [
                62,
                14,
            ],
            [
                42,
                32,
            ],
            [
                26,
                30,
            ],
        ],
        color: '#2BC0DC',
    },
    {
        points: [
            [
                60,
                30,
            ],
            [
                42,
                62,
            ],
            [
                34,
                42,
            ],
            [
                2,
                50,
            ],
            [
                22,
                32,
            ],
            [
                38,
                34,
            ],
        ],
        color: '#1F4F70',
    },
] as const;

/** A fixed seed keeps the storm identical on every load. */
function createSeededRandom(seed: number) {
    const state = {
        value: seed,
    };
    return () => {
        state.value = (Math.imul(1_664_525, state.value) + 1_013_904_223) >>> 0;
        return state.value / 4_294_967_296;
    };
}

type PlacedStreak = Streak & {
    tintIndex: TintIndex;
    opacity: number;
    lineWidth: number;
};

/**
 * Calls `random` in a fixed order so the seed always produces the same storm. Uneven spiral bands
 * leave channels of clear air between them.
 */
function placeStreak(random: () => number): PlacedStreak | undefined {
    const radius = 44 + Math.sqrt(random()) * 665;
    const angle = random() * 2 * Math.PI;
    const ripple = Math.sin(angle * 4 - radius * 0.019 + Math.sin(angle * 2) * 0.9);
    const density =
        0.5 + 0.48 * Math.sin(radius * 0.09 + 2.6 * ripple + Math.sin(radius * 0.028 - angle * 2));
    if (random() > density * 0.84 + 0.1) {
        return undefined;
    }
    const intensity =
        Math.max(0, Math.min(1, (radius - 50) / 75)) * Math.min(1, (720 - radius) / 180);
    const tint = random();
    const opacity = (0.2 + random() * 0.78) * intensity;
    const lineWidth = 0.65 + random() * 1.9;
    const length = (3 + random() * 26) * (1.3 - 0.0007 * radius);

    return {
        radius,
        angle,
        length,
        tintIndex: tint < 0.46 ? 0 : tint < 0.78 ? 1 : 2,
        opacity: Math.round(opacity * opacityLevelCount) / opacityLevelCount,
        lineWidth: Math.round(lineWidth / lineWidthStep) * lineWidthStep,
    };
}

export function createStormField() {
    const random = createSeededRandom(61_007);
    const placedStreaks = createArray(18_000, () => placeStreak(random)).filter(
        (streak): streak is PlacedStreak => check.isDefined(streak) && streak.opacity > 0,
    );
    const groupedStreaks = Object.groupBy(
        placedStreaks,
        (streak) => `${streak.tintIndex}|${streak.opacity}|${streak.lineWidth}`,
    );

    return {
        ...fieldSize,
        centerX: fieldSize.width * 0.53,
        centerY: fieldSize.height * 0.5,
        batches: getObjectTypedValues(groupedStreaks)
            .filter(check.isDefined)
            .map((streaks): StreakBatch => {
                const {tintIndex, opacity, lineWidth} = assertWrap.isLengthAtLeast(streaks, 1)[0];
                return {
                    tintIndex,
                    opacity,
                    lineWidth,
                    streaks,
                };
            }),
    } satisfies StormField;
}

function traceStreak({
    context,
    field,
    streak,
    rotation,
}: Readonly<{
    context: CanvasRenderingContext2D;
    field: Readonly<StormField>;
    streak: Readonly<Streak>;
    rotation: number;
}>) {
    streakPointIndexes.forEach((pointIndex) => {
        const theta = streak.angle + rotation + (pointIndex * 0.25 * streak.length) / streak.radius;
        const pointRadius = streak.radius + pointIndex * 0.25 * streak.length * 0.22;
        const warp =
            pointRadius *
            (1 +
                0.1 * Math.sin(theta * 2 + pointRadius * 0.008) +
                0.045 * Math.sin(theta * 3 - pointRadius * 0.011));
        const x = field.centerX + stormStretch.x * warp * Math.cos(theta);
        const y =
            field.centerY +
            stormStretch.y * warp * Math.sin(theta) -
            stormStretch.tilt * (x - field.centerX);
        if (pointIndex) {
            context.lineTo(x, y);
        } else {
            context.moveTo(x, y);
        }
    });
}

function drawGrid({
    context,
    field,
    palette,
}: Readonly<{
    context: CanvasRenderingContext2D;
    field: Readonly<StormField>;
    palette: Readonly<StormPalette>;
}>) {
    context.strokeStyle = palette.grid;
    context.lineWidth = 1;
    context.beginPath();
    createArray(Math.ceil(field.width / 64), (column) => column * 64).forEach((x) => {
        createArray(Math.ceil(field.height / 64), (row) => row * 64).forEach((y) => {
            context.moveTo(x - 3, y);
            context.lineTo(x + 3, y);
            context.moveTo(x, y - 3);
            context.lineTo(x, y + 3);
        });
    });
    context.stroke();
}

/** Fills the calm eye with the same stretch and tilt that `traceStreak` gives the wind. */
function drawEye({
    context,
    field,
    palette,
}: Readonly<{
    context: CanvasRenderingContext2D;
    field: Readonly<StormField>;
    palette: Readonly<StormPalette>;
}>) {
    context.save();
    context.transform(
        stormStretch.x,
        -stormStretch.tilt * stormStretch.x,
        0,
        stormStretch.y,
        field.centerX,
        field.centerY,
    );
    const gradient = context.createRadialGradient(0, 0, 0, 0, 0, eyeRadius);
    gradient.addColorStop(0.45, `rgba(${palette.eyeTint},${palette.eyeOpacity})`);
    gradient.addColorStop(0.75, `rgba(${palette.eyeTint},${palette.eyeOpacity * 0.35})`);
    gradient.addColorStop(1, `rgba(${palette.eyeTint},0)`);
    context.fillStyle = gradient;
    context.fillRect(-eyeRadius, -eyeRadius, eyeRadius * 2, eyeRadius * 2);
    context.restore();
}

function drawLogo(context: CanvasRenderingContext2D, field: Readonly<StormField>) {
    context.save();
    context.translate(field.centerX - 36, field.centerY - 36);
    context.scale(1.125, 1.125);
    logoShapes.forEach((shape) => {
        context.beginPath();
        shape.points.forEach(
            (
                [
                    x,
                    y,
                ],
                index,
            ) => {
                if (index) {
                    context.lineTo(x, y);
                } else {
                    context.moveTo(x, y);
                }
            },
        );
        context.closePath();
        context.fillStyle = shape.color;
        context.fill();
    });
    context.restore();
}

/**
 * Draws the storm turned by `rotation` radians, scaled to cover the whole canvas and centered like
 * `object-fit: cover`. The logo and the background grid stay put while the wind turns around them.
 */
export function drawStormFrame({
    context,
    field,
    rotation,
    palette,
}: Readonly<{
    context: CanvasRenderingContext2D;
    field: Readonly<StormField>;
    rotation: number;
    palette: Readonly<StormPalette>;
}>) {
    const scale = Math.max(
        context.canvas.width / field.width,
        context.canvas.height / field.height,
    );
    context.setTransform(
        scale,
        0,
        0,
        scale,
        (context.canvas.width - field.width * scale) / 2,
        (context.canvas.height - field.height * scale) / 2,
    );
    context.fillStyle = palette.sky;
    context.fillRect(0, 0, field.width, field.height);
    drawGrid({
        context,
        field,
        palette,
    });
    context.lineCap = 'round';
    field.batches.forEach((batch) => {
        context.strokeStyle = `rgba(${palette.streakTints[batch.tintIndex]},${batch.opacity})`;
        context.lineWidth = batch.lineWidth;
        context.beginPath();
        batch.streaks.forEach((streak) => {
            traceStreak({
                context,
                field,
                streak,
                rotation,
            });
        });
        context.stroke();
    });
    drawEye({
        context,
        field,
        palette,
    });
    drawLogo(context, field);
}
