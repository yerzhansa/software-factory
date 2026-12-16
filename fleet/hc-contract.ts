/**
 * Runtime contract for the `hc` (herdr-core) JSON this factory reads.
 *
 * TypeScript cannot type `JSON.parse()`, so every `hc ... --json` payload goes
 * through one of these decoders before the code reads a field:
 *
 *   - `hc ls --json`          -> decodeHcLs        `{ terminals: [...], machines?: [...] }`
 *   - `hc get <t> --json`     -> decodeHcGet       one terminal, with `address` and `state`
 *   - `hc wait --json ...`    -> decodeHcWait      `{ state?, status?, reason? }`
 *   - `hc run --bg --json`    -> decodeHcRunResult `{ address?, first_message?: { sent, reason? } }`
 *
 * `status` comes in two shapes: `hc ls` gives a string ("blocked", "done",
 * "working"); `hc get` (and some `hc wait` payloads) give an object
 * `{ app, kind, msg, state }`. Both are accepted; `normalizeHcStatus` turns
 * either into `{ state, kind, msg }`.
 *
 * The decoders check only the fields this factory reads (types list a few more,
 * such as `turn`, for documentation; those are not checked). Unknown extra
 * fields are allowed (hc adds fields over time). `null` counts as an absent optional
 * field. A decoder never throws and never copies: on success it returns the
 * same object it was given, typed; on a contract violation it returns
 * `{ ok: false, error }` and each call site keeps its old parse-error fallback.
 */

export type Decoded<T> = { ok: true; value: T } | { ok: false; error: string };

export type HcStatusObject = {
  app?: string | null;
  state?: string | null;
  status?: string | null;
  kind?: string | null;
  msg?: string | null;
};
export type HcRawStatus = string | HcStatusObject | null;

export type HcTerminal = {
  address?: string | null;
  name?: string | null;
  state?: string | null;
  status?: HcRawStatus;
  agent?: string | null;
  template?: string | null;
  parent?: string | null;
  cwd?: string | null;
  where?: string | null;
  turn?: number | null;
  labels?: Record<string, string> | null;
};
export type HcMachine = { name?: string | null; state?: string | null };
export type HcLs = { terminals: HcTerminal[]; machines?: HcMachine[] | null };
export type HcGet = HcTerminal & { address: string; state: string; reason?: string | null; exit_code?: number | null };
export type HcWait = { address?: string | null; state?: string | null; status?: HcRawStatus; reason?: string | null };
export type HcRunResult = {
  address?: string | null;
  name?: string | null;
  first_message?: { sent: boolean; reason?: string | null } | null;
};

/** Normalized `hc` status: `state` is null when hc gave none. */
export type HcStatus = { state: string | null; kind: string; msg: string };

/**
 * `hc ls --json` returns `status` as a string ("blocked", "done", "working"),
 * whereas `hc get <addr> --json` (and some `hc wait --json` payloads) return
 * `status` as an object: `{ app, kind, msg, state: "blocked" }`.
 * Accepts any value (it is also called on undecoded data) and never throws.
 */
export function normalizeHcStatus(raw: unknown): HcStatus {
  if (!raw) return { state: null, kind: "", msg: "" };
  if (typeof raw === "string") return { state: raw, kind: "", msg: "" };
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const st = typeof rec.state === "string" ? rec.state : typeof rec.status === "string" ? rec.status : null;
    return {
      state: st,
      kind: typeof rec.kind === "string" ? rec.kind : "",
      msg: typeof rec.msg === "string" ? rec.msg : "",
    };
  }
  return { state: null, kind: "", msg: "" };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type FieldKind = "string" | "number" | "boolean" | "status" | "labels";

const STATUS_OBJECT_FIELDS: Record<string, FieldKind> = {
  app: "string",
  state: "string",
  status: "string",
  kind: "string",
  msg: "string",
};

const TERMINAL_FIELDS: Record<string, FieldKind> = {
  address: "string",
  name: "string",
  state: "string",
  status: "status",
  agent: "string",
  template: "string",
  parent: "string",
  cwd: "string",
  where: "string",
  labels: "labels",
};

const MACHINE_FIELDS: Record<string, FieldKind> = { name: "string", state: "string" };

const GET_FIELDS: Record<string, FieldKind> = { ...TERMINAL_FIELDS, reason: "string" };

const WAIT_FIELDS: Record<string, FieldKind> = { address: "string", state: "string", status: "status", reason: "string" };

const RUN_FIELDS: Record<string, FieldKind> = { address: "string", name: "string" };

/** Returns an error message, or null when `value` fits `kind` (null/undefined always fit: absent). */
function checkField(value: unknown, kind: FieldKind, where: string): string | null {
  if (value === undefined || value === null) return null;
  switch (kind) {
    case "string":
    case "number":
    case "boolean":
      return typeof value === kind ? null : `${where} must be a ${kind}, got ${describe(value)}`;
    case "status":
      if (typeof value === "string") return null;
      if (!isRecord(value)) return `${where} must be a string or a { state, kind, msg } object, got ${describe(value)}`;
      return checkFields(value, STATUS_OBJECT_FIELDS, where);
    case "labels":
      if (!isRecord(value)) return `${where} must be an object of strings, got ${describe(value)}`;
      for (const [k, v] of Object.entries(value)) {
        if (typeof v !== "string") return `${where}.${k} must be a string, got ${describe(v)}`;
      }
      return null;
  }
}

function checkFields(rec: Record<string, unknown>, fields: Record<string, FieldKind>, where: string): string | null {
  for (const [key, kind] of Object.entries(fields)) {
    const err = checkField(rec[key], kind, `${where}.${key}`);
    if (err) return err;
  }
  return null;
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `${typeof value} ${JSON.stringify(value)}`.slice(0, 60);
}

function fail<T>(error: string): Decoded<T> {
  return { ok: false, error };
}

/** One entry of `hc ls --json`'s `terminals`. */
export function decodeHcTerminal(value: unknown, where = "hc terminal"): Decoded<HcTerminal> {
  if (!isRecord(value)) return fail(`${where} must be an object, got ${describe(value)}`);
  const err = checkFields(value, TERMINAL_FIELDS, where);
  return err ? fail(err) : { ok: true, value: value as HcTerminal };
}

/**
 * Only the top-level shape of `hc ls --json`: an object whose `terminals` is an
 * array. The entries are left undecoded, for callers that decode (and skip)
 * them one by one, such as the governor's lane count.
 */
export function decodeHcLsEntries(value: unknown): Decoded<unknown[]> {
  if (!isRecord(value)) return fail(`hc ls: payload must be an object, got ${describe(value)}`);
  if (!Array.isArray(value.terminals)) return fail(`hc ls: terminals must be an array, got ${describe(value.terminals)}`);
  return { ok: true, value: value.terminals };
}

/** `hc ls --json`: `{ terminals: HcTerminal[], machines?: HcMachine[] }`. Any bad entry rejects the whole payload. */
export function decodeHcLs(value: unknown): Decoded<HcLs> {
  const entries = decodeHcLsEntries(value);
  if (!entries.ok) return entries;
  for (const [i, t] of entries.value.entries()) {
    const res = decodeHcTerminal(t, `hc ls: terminals[${i}]`);
    if (!res.ok) return res;
  }
  const machines = (value as Record<string, unknown>).machines; // decodeHcLsEntries checked that value is an object
  if (machines !== undefined && machines !== null) {
    if (!Array.isArray(machines)) return fail(`hc ls: machines must be an array, got ${describe(machines)}`);
    for (const [i, m] of machines.entries()) {
      if (!isRecord(m)) return fail(`hc ls: machines[${i}] must be an object, got ${describe(m)}`);
      const err = checkFields(m, MACHINE_FIELDS, `hc ls: machines[${i}]`);
      if (err) return fail(err);
    }
  }
  return { ok: true, value: value as HcLs };
}

/** `hc get <terminal> --json`: one terminal; `address` and `state` are required. */
export function decodeHcGet(value: unknown): Decoded<HcGet> {
  if (!isRecord(value)) return fail(`hc get: payload must be an object, got ${describe(value)}`);
  if (typeof value.address !== "string") return fail(`hc get: address must be a string, got ${describe(value.address)}`);
  if (typeof value.state !== "string") return fail(`hc get: state must be a string, got ${describe(value.state)}`);
  const err = checkFields(value, GET_FIELDS, "hc get");
  return err ? fail(err) : { ok: true, value: value as HcGet };
}

/** `hc wait --json`: every field is optional; `reason` is for example "timeout" or "blocked". */
export function decodeHcWait(value: unknown): Decoded<HcWait> {
  if (!isRecord(value)) return fail(`hc wait: payload must be an object, got ${describe(value)}`);
  const err = checkFields(value, WAIT_FIELDS, "hc wait");
  return err ? fail(err) : { ok: true, value: value as HcWait };
}

/** `hc run --bg --json`: `first_message.sent === false` means the launch task was not delivered. */
export function decodeHcRunResult(value: unknown): Decoded<HcRunResult> {
  if (!isRecord(value)) return fail(`hc run: payload must be an object, got ${describe(value)}`);
  const err = checkFields(value, RUN_FIELDS, "hc run");
  if (err) return fail(err);
  const fm = value.first_message;
  if (fm !== undefined && fm !== null) {
    if (!isRecord(fm)) return fail(`hc run: first_message must be an object, got ${describe(fm)}`);
    if (typeof fm.sent !== "boolean") return fail(`hc run: first_message.sent must be a boolean, got ${describe(fm.sent)}`);
    const reasonErr = checkField(fm.reason, "string", "hc run: first_message.reason");
    if (reasonErr) return fail(reasonErr);
  }
  return { ok: true, value: value as HcRunResult };
}

/** Parses raw `hc` stdout and decodes it, saying why when it cannot (empty, not JSON, or a contract violation). */
export function parseHcOutput<T>(raw: string, decode: (value: unknown) => Decoded<T>): Decoded<T> {
  const trimmed = raw.trim();
  if (!trimmed) return fail("empty output");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return fail(`not JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  return decode(parsed);
}

/** Parses raw `hc` stdout and decodes it. Returns null for empty, non-JSON or malformed output. */
export function parseHcJson<T>(raw: string, decode: (value: unknown) => Decoded<T>): T | null {
  const res = parseHcOutput(raw, decode);
  return res.ok ? res.value : null;
}

/** Decodes an already-parsed payload, or returns `fallback` on a contract violation. */
export function decodeOr<T, F>(value: unknown, decode: (value: unknown) => Decoded<T>, fallback: F): T | F {
  const res = decode(value);
  return res.ok ? res.value : fallback;
}
