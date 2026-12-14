export const title = "Automatic Verification Gate & Bounded Peer Messaging";
export const colors = { init: "blue", verifying: "yellow", ready: "teal" };
export const state = (v) =>
  `${v.prKind} sha=${v.headSha} gates(s:${v.specPassSha},d:${v.designPassSha},f:${v.formalPassSha},r:${v.reviewPassSha}) peer=${v.peerState}(${v.peerTurns})`;
export const group = (v) => (v.readyToMerge ? "ready" : v.headSha === 1 && v.specPassSha === 0 ? "init" : "verifying");
export const step = (a) => a;
