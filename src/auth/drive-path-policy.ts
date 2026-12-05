/**
 * Per-persona OneDrive path policy (H19a-F1b) — upload-side core.
 *
 * Trimmed copy of `ms-mcp/src/auth/drive-path-policy.ts` (separate repo, no shared
 * package): same normalization and prefix matching, without the subtree/join helpers
 * only ms-mcp needs. Keep the normalization rules in sync with ms-mcp.
 *
 * `driveAllow` / `driveDeny` are lists of drive-relative path prefixes. A destination
 * is judged after normalization:
 *  - leading/trailing `/` are irrelevant; interior empty segments are rejected;
 *  - `.` / `..` segments (also `...`, `.. `, or percent-encoded such as `%2e%2e`,
 *    also double-encoded), backslashes, `:` and control characters are rejected;
 *  - segments compare Unicode-NFC, case-insensitive (OneDrive is case-insensitive),
 *    trailing dots/spaces stripped (Windows semantics);
 *  - a prefix only matches on a segment boundary (`99_Forth` covers `99_Forth/x`,
 *    not `99_Forth2/x`).
 * The destination is cut out of a URL-bound string, so it is decoded layer by layer
 * and EVERY reading must satisfy the policy.
 */

const MAX_DECODE_ROUNDS = 3;

/** Comparison-ready segment list (NFC, lower-cased, trailing dots/spaces stripped). */
export type PathSegments = readonly string[];

/** One decoded reading of a path. A wire path yields several; a logical path one. */
export type PathVariants = readonly PathSegments[];

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) <= 0x1f || value.charCodeAt(i) === 0x7f) return true;
  }
  return false;
}

/**
 * Percent-decodes `value`, tolerating a lone `%` that does not start a valid
 * escape (legitimate in OneDrive names such as "Umsatz 100%.xlsx").
 */
export function lenientPercentDecode(value: string): string {
  let out = "";
  let i = 0;
  while (i < value.length) {
    if (value[i] !== "%") {
      out += value[i];
      i += 1;
      continue;
    }
    let run = "";
    let j = i;
    while (value[j] === "%" && /^[0-9A-Fa-f]{2}$/.test(value.slice(j + 1, j + 3))) {
      run += value.slice(j, j + 3);
      j += 3;
    }
    if (run.length === 0) {
      out += "%";
      i += 1;
      continue;
    }
    try {
      out += decodeURIComponent(run);
    } catch {
      out += run;
    }
    i = j;
  }
  return out;
}

/** Normalizes one segment; `null` when it is not a usable name. */
export function normalizeSegment(segment: string): string | null {
  const nfc = segment.normalize("NFC");
  if (nfc.includes("/") || nfc.includes("\\") || nfc.includes(":")) return null;
  const stripped = nfc.replace(/[ .]+$/u, "");
  // "", ".", "..", "...", ". " … all collapse to empty here: traversal or nothing.
  if (stripped === "") return null;
  return stripped.toLowerCase();
}

function segmentsOfForm(form: string): PathSegments | null {
  if (form.includes("\\") || hasControlChar(form)) return null;
  const trimmed = form.replace(/^\/+/u, "").replace(/\/+$/u, "");
  if (trimmed === "") return [];
  const out: string[] = [];
  for (const raw of trimmed.split("/")) {
    const seg = normalizeSegment(raw);
    if (seg === null) return null;
    out.push(seg);
  }
  return out;
}

/**
 * Parses a path into comparison variants, or `null` when it must be rejected.
 *
 * @param wire true when `raw` was cut out of a URL (still percent-encoded); the
 *   undecoded form is then NOT a variant, but every decode round is.
 */
export function parseDrivePath(raw: string, wire: boolean): PathVariants | null {
  const forms: string[] = [];
  if (wire) {
    let current = raw;
    for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
      const next = lenientPercentDecode(current);
      if (next === current) break;
      forms.push(next);
      current = next;
    }
    if (forms.length === 0) forms.push(raw);
    // Still decoding after the last round: more hidden layers than we follow.
    const last = forms[forms.length - 1] as string;
    if (lenientPercentDecode(last) !== last) return null;
  } else {
    forms.push(raw);
  }
  const variants: PathSegments[] = [];
  for (const form of forms) {
    const segs = segmentsOfForm(form);
    if (segs === null) return null;
    variants.push(segs);
  }
  return variants;
}

/** A single logical prefix from configuration (not wire-encoded). Throws on invalid. */
export function parsePrefix(raw: string): PathSegments {
  const variants = parseDrivePath(raw, false);
  const segs = variants?.[0];
  if (segs === undefined || segs.length === 0) {
    throw new Error(`invalid drive path prefix ${JSON.stringify(raw)}`);
  }
  return segs;
}

/** True when `prefix` is a (non-strict) segment-boundary prefix of `path`. */
function isPrefixOf(prefix: PathSegments, path: PathSegments): boolean {
  if (prefix.length > path.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== path[i]) return false;
  }
  return true;
}

export interface DrivePolicyInput {
  driveAllow?: readonly string[] | undefined;
  driveDeny?: readonly string[] | undefined;
}

export class DrivePolicy {
  private readonly allow: PathSegments[] | undefined;
  private readonly deny: PathSegments[];

  constructor(input: DrivePolicyInput) {
    this.allow = input.driveAllow === undefined ? undefined : input.driveAllow.map(parsePrefix);
    this.deny = (input.driveDeny ?? []).map(parsePrefix);
  }

  /** True when the scope restricts the drive at all. */
  get restricts(): boolean {
    return this.allow !== undefined || this.deny.length > 0;
  }

  private itemOk(path: PathSegments): boolean {
    if (this.allow !== undefined && !this.allow.some((p) => isPrefixOf(p, path))) return false;
    return !this.deny.some((p) => isPrefixOf(p, path));
  }

  /** May the persona touch this single item (read, write, list its children)? */
  canAccessItem(variants: PathVariants): boolean {
    return variants.length > 0 && variants.every((v) => this.itemOk(v));
  }
}
