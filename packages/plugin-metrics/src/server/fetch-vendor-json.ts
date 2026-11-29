import {convertDuration} from 'date-vir';
import {assertWrapValidShape, checkValidShape, defineShape, type Shape} from 'object-shape-tester';
import {parseUrl} from 'url-vir';

/** The error body both Anthropic's and OpenAI's APIs respond with. */
const vendorErrorShape = defineShape({
    error: {
        message: '',
    },
});

/**
 * GETs JSON from a vendor's admin API and checks it against `shape`. An error response throws with
 * the vendor's own explanation, when it gives one.
 */
export async function fetchVendorJson<const ResponseShape extends Shape>({
    url,
    headers,
    shape,
    signal,
}: Readonly<{
    url: string;
    headers: Readonly<Record<string, string>>;
    shape: ResponseShape;
    signal: AbortSignal | undefined;
}>) {
    const timeout = AbortSignal.timeout(
        convertDuration(
            {
                minutes: 1,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
    const response = await fetch(url, {
        headers: {
            ...headers,
            /** Generic on purpose: requests must not carry anything that identifies the user. */
            'user-agent': 'agent-storm-metrics',
        },
        signal: signal
            ? AbortSignal.any([
                  signal,
                  timeout,
              ])
            : timeout,
    });
    const body: unknown = await response.json().catch(() => undefined);
    const hostname = parseUrl(url).hostname;
    if (!response.ok) {
        const detail = checkValidShape(body, vendorErrorShape) ? `: ${body.error.message}` : '.';
        throw new Error(`${hostname} responded ${response.status}${detail}`);
    }
    return assertWrapValidShape(body, shape, undefined, `Unexpected response from ${hostname}.`);
}
