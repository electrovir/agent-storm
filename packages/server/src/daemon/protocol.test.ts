import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {Buffer} from 'node:buffer';
import {encodeControlFrame, encodeDataFrame, FrameDecoder, FrameType} from './protocol.js';

describe(encodeDataFrame.name, () => {
    it('writes the UTF-8 byte count and complete payload for multibyte text', () => {
        const text = '\0π🙂\uD800';
        const payload = Buffer.from(text);
        const frame = encodeDataFrame(text);
        assert.deepEquals(
            {
                type: frame.readUInt8(0),
                length: frame.readUInt32BE(1),
                payload: frame.subarray(5),
            },
            {
                type: FrameType.Data,
                length: payload.length,
                payload,
            },
        );
    });
});

describe(FrameDecoder.name, () => {
    it('waits for the payload while the partial frame buffer has spare capacity', () => {
        const decoder = new FrameDecoder();
        const payload = Buffer.from('0123456789');
        const frame = encodeDataFrame(payload);

        assert.isEmpty(decoder.push(frame.subarray(0, 8)));
        assert.isEmpty(decoder.push(frame.subarray(8, 11)));
        assert.deepEquals(decoder.push(frame.subarray(11)), [
            {
                type: FrameType.Data,
                payload,
            },
        ]);
        assert.isEmpty(decoder.push(Buffer.alloc(0)));
    });

    it('completes a buffered frame and keeps the partial frame that follows it', () => {
        const decoder = new FrameDecoder();
        const firstPayload = Buffer.from('first frame');
        const secondPayload = Buffer.from('second frame');
        const firstFrame = encodeDataFrame(firstPayload);
        const secondFrame = encodeDataFrame(secondPayload);
        const splitAt = 3;

        assert.isEmpty(decoder.push(firstFrame.subarray(0, 8)));
        assert.deepEquals(
            decoder.push(
                Buffer.concat([
                    firstFrame.subarray(8),
                    secondFrame.subarray(0, splitAt),
                ]),
            ),
            [
                {
                    type: FrameType.Data,
                    payload: firstPayload,
                },
            ],
        );
        assert.deepEquals(decoder.push(secondFrame.subarray(splitAt)), [
            {
                type: FrameType.Data,
                payload: secondPayload,
            },
        ]);
    });

    it('keeps a reassembled payload independent of reused chunks and later frames', () => {
        const decoder = new FrameDecoder();
        const payload = Buffer.from('fragmented scrollback');
        const frame = encodeDataFrame(payload);

        assert.isEmpty(decoder.push(frame.subarray(0, 4)));
        frame.fill(0, 0, 4);
        assert.isEmpty(decoder.push(frame.subarray(4, 13)));
        frame.fill(0, 4, 13);
        const completed = decoder.push(frame.subarray(13));
        frame.fill(0);
        decoder.push(encodeDataFrame('next frame'));

        assert.deepEquals(completed, [
            {
                type: FrameType.Data,
                payload,
            },
        ]);
    });

    it('keeps complete payloads and partial headers independent of their input chunk', () => {
        const decoder = new FrameDecoder();
        const output = 'Shell ready';
        const reply = {
            ok: true,
        };
        const replyFrame = encodeControlFrame(reply);
        const splitAt = 2;
        const chunk = Buffer.concat([
            encodeDataFrame(output),
            replyFrame.subarray(0, splitAt),
        ]);
        const firstFrames = decoder.push(chunk);
        chunk.fill(0);

        assert.deepEquals(firstFrames, [
            {
                type: FrameType.Data,
                payload: Buffer.from(output),
            },
        ]);
        assert.deepEquals(decoder.push(replyFrame.subarray(splitAt)), [
            {
                type: FrameType.Control,
                payload: Buffer.from(JSON.stringify(reply)),
            },
        ]);
    });
});
