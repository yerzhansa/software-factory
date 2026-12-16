/** Variables of VerificationGateAndMessaging.tla that this view reads (one TLC state). */
export type VerificationGateVars = {
  prKind: string;
  headSha: number;
  specPassSha: number;
  designPassSha: number;
  formalPassSha: number;
  reviewPassSha: number;
  peerState: string;
  peerTurns: number;
  readyToMerge: boolean;
};

export const title = "Automatic Verification Gate & Bounded Peer Messaging";
export const colors: Record<string, string> = { init: "blue", verifying: "yellow", ready: "teal" };
export const state = (v: VerificationGateVars): string =>
  `${v.prKind} sha=${v.headSha} gates(s:${v.specPassSha},d:${v.designPassSha},f:${v.formalPassSha},r:${v.reviewPassSha}) peer=${v.peerState}(${v.peerTurns})`;
export const group = (v: VerificationGateVars): string => (v.readyToMerge ? "ready" : v.headSha === 1 && v.specPassSha === 0 ? "init" : "verifying");
export const step = (a: string): string => a;
