// The desktop deadline includes Node/tsx startup, handshake, the five sequential
// checks (auth, subscription, model, inputs, optional expressions) and socket close.
export const vtsHandshakeMs = 3_000
export const vtsRequestMs = 2_500
export const vtsCloseMs = 300
export const vtsPreflightMs = 3_000 + vtsHandshakeMs + 5 * vtsRequestMs + vtsCloseMs
// Resume also waits for the stage handshake, initial health, first write and possible cleanup.
export const vtsChangeMs = vtsPreflightMs + vtsHandshakeMs + 4000 + 600 + 2 * vtsRequestMs
