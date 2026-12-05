/** Encode and decode a string representation at a storage boundary. */
export interface TextCodec {
    /** Encode plaintext for storage using this codec. */
    encode(text: string): Promise<string>;
    /** Recover plaintext from a value stored with this codec. */
    decode(text: string): Promise<string>;
}

/** Plain-text users have no reversible transformation to apply. */
export const PASS_THROUGH_TEXT_CODEC: TextCodec = {
    encode: async (text) => text,
    decode: async (text) => text,
};
