// The desktop deadline includes Node/tsx startup, handshake, the five sequential
// checks (auth, subscription, model, inputs, optional expressions) and socket close.
export const vtsHandshakeMs = 3_000
export const vtsRequestMs = 2_500
export const vtsCloseMs = 300
export const vtsPreflightMs = 3_000 + vtsHandshakeMs + 5 * vtsRequestMs + vtsCloseMs
