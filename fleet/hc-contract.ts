/**
 * Runtime contract for the `hc` (herdr-core) JSON this factory reads.
 *
 * TypeScript cannot type `JSON.parse()`, so every `hc ... --json` payload goes
 * through a decoder before the code reads a field. There are two layers.
 *
 * 1. The strict decoders state the whole contract this factory knows, and the
 *    fixtures in verification/factory-control-plane/fixtures/hc/ test them:
 *
 *   - `hc ls --json`          -> decodeHcLs        `{ terminals: [...], machines?: [...] }`
 *   - `hc get <t> --json`     -> decodeHcGet       one terminal, with `address` and `state`
 *   - `hc wait --json ...`    -> decodeHcWait      `{ state?, status?, reason? }`
 *   - `hc run --bg --json`    -> decodeHcRunResult `{ address?, first_message?: { sent, reason? } }`
 *
 *    They allow unknown extra fields (hc adds fields over time), and `null` counts
 *    as an absent optional field. A strict decoder never throws and never copies:
 *    it returns the same object, typed, or `{ ok: false, error }`.
 *
 * 2. The call sites do NOT use the strict decoders. Each one reads a reply
 *    through a per-site reader that names only the fields that site reads, so
 *    drift in a field it never reads changes nothing:
 *
 *   - `hc ls`        -> decodeHcLsFor   each entry is checked on the site's fields; the
 *                                       site decides what an entry with a broken read
 *                                       field means (the governor counts it as a live
 *                                       lane, the duplicate guard and reconcile stop,
 *                                       spec-review and the TUI skip it)
 *   - `hc get`/`wait`-> decodeHcFields  copies the site's fields, each kept `unknown`
 *   - `hc run`       -> readHcLaunch    hc's address, and whether hc failed to deliver
 *                                       the first message
 *
 * `status` comes in two shapes: `hc ls` gives a string ("blocked", "done",
 * "working"); `hc get` (and some `hc wait` payloads) give an object
 * `{ app, kind, msg, state }`. `normalizeHcStatus` turns either (or any other
 * value) into `{ state, kind, msg }`. Every call site reads `status` only through
 * it, so the per-site readers never reject a reply or an entry because of `status`.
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

const TERMINAL_FIELDS = {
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
} as const satisfies Record<string, FieldKind>;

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

/** One entry of `hc ls --json`'s `machines`. */
export function decodeHcMachine(value: unknown, where = "hc machine"): Decoded<HcMachine> {
  if (!isRecord(value)) return fail(`${where} must be an object, got ${describe(value)}`);
  const err = checkFields(value, MACHINE_FIELDS, where);
  return err ? fail(err) : { ok: true, value: value as HcMachine };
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
      const res = decodeHcMachine(m, `hc ls: machines[${i}]`);
      if (!res.ok) return res;
    }
  }
  return { ok: true, value: value as HcLs };
}

/** A terminal field that a call site can read (see `decodeHcLsFor`). */
export type HcTerminalField = Exclude<keyof typeof TERMINAL_FIELDS, "labels">;

/** What one call site reads from an `hc ls` entry: some terminal fields, and some label keys. */
export type HcTerminalReads<K extends HcTerminalField, L extends string> = { fields: readonly K[]; labels?: readonly L[] };

/**
 * An `hc ls` entry with only the fields one call site reads checked. Its other fields can hold anything, so
 * they are not typed. `status` stays `unknown`: it is read only through normalizeHcStatus, which takes any value.
 */
export type HcTerminalView<K extends HcTerminalField, L extends string> = {
  [P in K]?: P extends "status" ? unknown : HcTerminal[P];
} & {
  labels?: Partial<Record<L, string>> | null;
};

/** An `hc ls` entry that a call site could not read, and why. */
export type HcBadEntry = { index: number; error: string };

/** `hc ls --json` as one call site reads it (see `decodeHcLsFor`). */
export type HcLsView<T> = { terminals: T[]; bad: HcBadEntry[]; machines: HcMachine[]; badMachines: number };

/** Checks only the fields in `reads` of one `hc ls` entry. */
export function decodeHcTerminalFields<K extends HcTerminalField, L extends string = never>(
  value: unknown,
  reads: HcTerminalReads<K, L>,
  where = "hc terminal",
): Decoded<HcTerminalView<K, L>> {
  if (!isRecord(value)) return fail(`${where} must be an object, got ${describe(value)}`);
  for (const key of reads.fields) {
    if (key === "status") continue; // read only through normalizeHcStatus, which takes any value (see HcTerminalView)
    const err = checkField(value[key], TERMINAL_FIELDS[key], `${where}.${key}`);
    if (err) return fail(err);
  }
  const labels = value.labels;
  if (reads.labels?.length && labels !== undefined && labels !== null) {
    if (!isRecord(labels)) return fail(`${where}.labels must be an object of strings, got ${describe(labels)}`);
    for (const key of reads.labels) {
      const err = checkField(labels[key], "string", `${where}.labels.${key}`);
      if (err) return fail(err);
    }
  }
  return { ok: true, value: value as HcTerminalView<K, L> };
}

/**
 * `hc ls --json` for ONE call site, which names the fields it reads (`reads`).
 *   - The top-level shape is checked as in decodeHcLs: an object whose `terminals`
 *     is an array. Otherwise `{ ok: false }`, and the call site keeps its
 *     whole-payload fallback.
 *   - Each entry is checked only on the fields that call site reads, so a new or
 *     changed field it never reads (for example `where` as an object) changes
 *     nothing. An entry that breaks a field it does read goes to `bad`; the call
 *     site decides what that means (count it, skip it, or refuse). `status` is
 *     never checked (see HcTerminalView).
 *   - `null` entries are skipped: the governor, reconcile and findLiveReviewers
 *     skipped them before (`!t`); the TUI crashed on them (PR §5 #6). The duplicate
 *     guard checks for them itself and refuses (PR §5 #4).
 *   - `machines` entries are decoded one by one; each bad one (or a non-array
 *     `machines`) adds 1 to `badMachines`.
 * Unlike the strict decoders, this builds new arrays (it never copies an entry).
 */
export function decodeHcLsFor<K extends HcTerminalField, L extends string = never>(
  value: unknown,
  reads: HcTerminalReads<K, L>,
): Decoded<HcLsView<HcTerminalView<K, L>>> {
  const entries = decodeHcLsEntries(value);
  if (!entries.ok) return entries;
  const view: HcLsView<HcTerminalView<K, L>> = { terminals: [], bad: [], machines: [], badMachines: 0 };
  for (const [index, entry] of entries.value.entries()) {
    if (entry === null) continue;
    const res = decodeHcTerminalFields(entry, reads, `hc ls: terminals[${index}]`);
    if (res.ok) view.terminals.push(res.value);
    else view.bad.push({ index, error: res.error });
  }
  const machines = (value as Record<string, unknown>).machines; // decodeHcLsEntries checked that value is an object
  if (Array.isArray(machines)) {
    for (const [i, m] of machines.entries()) {
      const res = decodeHcMachine(m, `hc ls: machines[${i}]`);
      if (res.ok) view.machines.push(res.value);
      else view.badMachines += 1;
    }
  } else if (machines !== undefined && machines !== null) {
    view.badMachines += 1;
  }
  return { ok: true, value: view };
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

/** The fields one call site reads from a one-object `hc` reply (`hc get`, `hc wait`), each kept as hc sent it. */
export type HcReplyFields<K extends string> = Partial<Record<K, unknown>>;

/**
 * A decoder for a one-object `hc` reply (`hc get`, `hc wait`) as ONE call site reads it: `keys` are the
 * fields that site reads.
 *   - The reply must be an object. Otherwise `{ ok: false }`, and the site keeps its whole-reply fallback.
 *   - Only the named fields are copied, and each stays `unknown`. The sites compare them with strings
 *     (`state === "finished"`, `reason === "timeout"`) or pass them to normalizeHcStatus, and both take any
 *     value. So a field the site never names can hold anything, and a read field of another type gives the
 *     same decision as the untyped code did.
 */
export function decodeHcFields<K extends string>(keys: readonly K[]): (value: unknown) => Decoded<HcReplyFields<K>> {
  return (value) => {
    if (!isRecord(value)) return fail(`hc reply must be an object, got ${describe(value)}`);
    const picked: HcReplyFields<K> = {};
    for (const key of keys) if (Object.hasOwn(value, key)) picked[key] = value[key];
    return { ok: true, value: picked };
  };
}

/** `hc run --bg --json` as a launcher reads it (see readHcLaunch). */
export type HcLaunch = {
  /** hc's terminal address; null when hc gave none or not a string (the launcher then uses its `--name`). */
  address: string | null;
  /** Set when hc launched the terminal but did not deliver the first message. */
  undelivered: {
    /**
     * hc's reason, as hc sent it. It is message text only: turn it into text AFTER the cleanup, because that
     * can throw (an object whose `toString` is not a function), and a throw must not skip the cleanup.
     */
    reason: unknown;
  } | null;
};

/**
 * `hc run --bg --json` as both launchers (next-milestone, spec-review) read it. Only `address` and
 * `first_message` are read; `name` and any new field can hold anything.
 *   - `undelivered` is set exactly when `first_message` is an object whose `sent` is `false`, whatever the
 *     other fields hold: the old `first_message && first_message.sent === false`.
 *   - A reply that is not an object (empty, not JSON, `null`) reads as delivered with no address, as an
 *     empty or non-JSON reply always did.
 */
export function readHcLaunch(value: unknown): HcLaunch {
  const none: HcReplyFields<"address" | "first_message"> = {};
  const reply = decodeOr(value, decodeHcFields(["address", "first_message"]), none);
  const fm = reply.first_message;
  return {
    address: typeof reply.address === "string" && reply.address ? reply.address : null,
    undelivered: isRecord(fm) && fm.sent === false ? { reason: fm.reason } : null,
  };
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
