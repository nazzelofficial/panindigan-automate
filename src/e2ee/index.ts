/**
 * End-to-End Encryption (E2EE) for 1:1 Facebook Messenger threads.
 *
 * Implements Messenger's Signal Protocol (X3DH + Double Ratchet) + Noise XX
 * encrypted WebSocket channel with proxy tunneling, auto-reconnect, verified
 * prekey management, 1:1 messages/replies/reactions/edits/unsends, typing
 * indicators, read receipts, and call signaling.
 *
 * Scope limits: group E2EE (sender keys) and encrypted CDN media attachments
 * are not implemented and throw `NotImplementedError` rather than being faked.
 */

export {
  E2EEClient,
  normalizeThreadJid,
  encodeClientPayload,
  encodeTextMessage,
  encodeReplyMessage,
  encodeReactionMessage,
  encodeEditMessage,
  encodeRevokeKey,
  decodeConsumerContent,
} from "./client.js";
export type {
  E2EEClientDeps,
  E2EEIncomingEvent,
  E2EETextMessageEvent,
  E2EEReactionEvent,
  E2EEEditEvent,
  E2EEUnsendEvent,
  E2EECallEvent,
  DecodedConsumerContent,
} from "./client.js";

export { DeviceStore } from "./store.js";
export type { E2EEHistoryMessage, SignedPreKeyRecord } from "./store.js";

export {
  parseJid,
  addressKey,
  hasSession,
  establishSession,
  encrypt,
  decryptMessage,
  decryptPreKey,
  MESSAGE_VERSION,
} from "./signal.js";
export type { PreKeyBundle, SessionState } from "./signal.js";

export { connectNoiseSocket, EncryptedFrameSocket } from "./noise.js";
export { marshal, unmarshal, encodeNode, findChild, findDescendant } from "./wa-binary.js";
export type { WANode } from "./wa-binary.js";
export { singleByteTokens, doubleByteTokens } from "./tokens.js";
export { ProtoWriter, ProtoReader, decodeFields, encodeVarint } from "./proto.js";
