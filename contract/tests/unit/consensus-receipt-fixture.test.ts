// The pinned Project Fusion consensus receipt (issue #775).
//
// WHAT THIS FILE IS. The receipt is the signed, publicly-anchored artifact
// robotmoney-core anchors and issue #754 assembles. Its one real property is
// that anyone holding the payload can recompute the bytes and the digest, so
// this file is the PIN: the golden `consensus-receipt.valid.canonical.txt` is
// the cross-repo target, and every assertion below exists so that changing
// field order, the domain prefix, number formatting, string escaping, or the
// timestamp form turns this file red instead of silently reshaping an artifact
// that has already been signed.
//
// THE REFERENCE ITSELF LIVES IN `contract/src/consensus-receipt.js`, not here.
// A cross-repo pin whose only executable form is inside a test file cannot be
// imported by the assembler that has to reproduce it. This file holds the
// published spec JSON to that module, so the two can never drift apart.
//
// ZERO DEPENDENCIES, ON PURPOSE. contract/ has no runtime deps and CI runs it
// with nothing but a root `bun install`. The JSON Schema validator is a
// deliberately small subset covering exactly the keywords the receipt schema
// uses — pulling ajv in to validate one schema would add a dependency to the
// package whose whole selling point is not having any.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RECEIPT_CANONICAL_BUCKET_ORDER,
  RECEIPT_HARD_ASSETS_BUCKET_ORDER,
  bucketOrderForAsOf,
  receiptSessionAsOf,
  RECEIPT_DOMAIN_SEPARATOR,
  RECEIPT_SCHEMA_VERSION,
  RECEIPT_STANCE_KEYS,
  RECEIPT_TRAILING_NEWLINE,
  LOW_ORDER_ED25519_POINT_ENCODINGS,
  bucketSharesToBps,
  canonicalizeReceipt,
  compareCodePoints,
  isLowOrderEd25519PublicKey,
  isLowOrderEd25519PublicKeyBytes,
  participationBps,
  receiptSemanticErrors,
  validateReceipt,
} from "../../src/consensus-receipt.js";

const FIXTURES = join(import.meta.dir, "../../src/__fixtures__");

function readJson(name: string): any {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
}
function readText(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

/** Key order of the object at JSON path `pointer` inside `canonicalJson`. */
function keyOrderAt(canonicalJson: string, pointer: string[]): string[] {
  let node: any = JSON.parse(canonicalJson);
  for (const step of pointer) node = Array.isArray(node) ? node[Number(step)] : node[step];
  return Object.keys(node);
}

/** Apply a refused-variant `patch` ({json pointer: value}, null = delete). */
function applyPatch(receipt: any, patch: Record<string, unknown>): any {
  const next = structuredClone(receipt);
  for (const [pointer, value] of Object.entries(patch)) {
    const steps = pointer.split("/").filter(Boolean);
    const last = steps.pop()!;
    let node: any = next;
    for (const step of steps) node = node[step];
    if (value === null) delete node[last];
    else node[last] = value;
  }
  return next;
}

async function verifiesEd25519(signature: any): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.from(signature.public_key, "base64"),
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    Buffer.from(signature.signature, "base64"),
    new TextEncoder().encode(signature.canonical_submission),
  );
}

describe("Project Fusion consensus-receipt shared fixture", () => {
  const spec = readJson("consensus-receipt.canonicalization.json");
  const valid = readJson("consensus-receipt.valid.json");
  const validNoWeights = readJson("consensus-receipt.valid-no-weights.json");
  const invalid = readJson("consensus-receipt.invalid.json");
  const escaping = readJson("consensus-receipt.escaping.json");
  const refused = readJson("consensus-receipt.refused-variants.json");
  const mapping = readJson("consensus-receipt.bucket-vault-map.json");
  const schema = readJson("consensus-receipt.schema.json");
  const golden = readText("consensus-receipt.valid.canonical.txt");
  const escapingGolden = readText("consensus-receipt.escaping.canonical.txt");

  // ── the byte pin ──────────────────────────────────────────────────────────

  test("fixed-order JavaScript bytes match the cross-repo golden", () => {
    expect(canonicalizeReceipt(valid, spec)).toBe(golden);
    expect(canonicalizeReceipt(Object.fromEntries(Object.entries(valid).reverse()) as any, spec)).toBe(golden);
  });

  test("the domain prefix is pinned, and it is the first thing hashed", () => {
    expect(spec.domain_separator).toBe("robotmoney:consensus-receipt:v1\n");
    expect(golden.startsWith("robotmoney:consensus-receipt:v1\n")).toBe(true);
    // A receipt without the prefix must not be mistakable for one with it.
    expect(golden.slice(spec.domain_separator.length).startsWith("{")).toBe(true);
    expect(golden.endsWith("}\n")).toBe(true);
  });

  test("the canonicalizer's field order is exactly what the spec file publishes", () => {
    const body = golden.slice(spec.domain_separator.length);
    expect(keyOrderAt(body, [])).toEqual(spec.field_order);
    for (const [pointer, expected] of Object.entries(spec.nested_field_order as Record<string, string[]>)) {
      // "judge.disagreements[].positions[]" -> ["judge","disagreements","0","positions","0"]
      const path = pointer.replace(/\[\]/g, ".0").split(".").filter(Boolean);
      expect(keyOrderAt(body, path)).toEqual(expected);
    }
  });

  test("every number in the canonical bytes is a bare integer", () => {
    // Cross-repo number formatting: an assembler emitting 1250.0 or 1.25e3
    // produces different bytes for the same receipt. Every v1 number is an
    // integer, so the pin is that no number literal ever carries a decimal
    // point, an exponent, or a leading zero.
    for (const text of [golden, escapingGolden]) {
      const body = text.slice(spec.domain_separator.length);
      const withoutStrings = body.replace(/"(?:[^"\\]|\\.)*"/g, '""');
      const numbers = withoutStrings.match(/-?\d[\d.eE+-]*/g) ?? [];
      expect(numbers.length).toBeGreaterThan(0);
      for (const literal of numbers) expect(literal).toMatch(/^(0|-?[1-9]\d*)$/);
    }
  });

  test("number_serialization is published PROSE, and states two SEPARATE guarantees, output form and input value (issue #823)", () => {
    // WHY THIS IS STATED SEPARATELY FROM THE BYTE-LEVEL TEST ABOVE. That test
    // proves every number CURRENTLY IN A GOLDEN is a bare integer; it says
    // nothing about what happens to an input that is not one, and the spec
    // itself had no clause naming the rule at all — json_serialization covers
    // whitespace, string_escaping covers strings, and nothing covered numbers.
    expect(spec.number_serialization).toContain("bare decimal integer");
    expect(spec.number_serialization).toContain("no exponent");
    expect(spec.number_serialization).toContain("negative zero");
    expect(spec.number_serialization).toContain("assertIntegers");
    expect(spec.number_serialization).toMatch(/\^\(0\|-\?\[1-9\]\\d\*\)\$/);

    // GUARANTEE 1 (input VALUE, not textual form): the reference refuses a
    // field whose parsed value is not a safe integer at all, by name,
    // wherever a number appears in the receipt — not only participation_bps.
    const nonIntegerParticipation = applyPatch(valid, { "/quorum/participation_bps": 6666.5 });
    expect(() => canonicalizeReceipt(nonIntegerParticipation, spec)).toThrow(/safe integer/);

    const nonIntegerWeight = structuredClone(valid);
    nonIntegerWeight.weights[0].weight_bps = 1250.5;
    expect(() => canonicalizeReceipt(nonIntegerWeight, spec)).toThrow(/safe integer/);

    const nonIntegerRevision = structuredClone(valid);
    nonIntegerRevision.analyst_signatures[0].revision = 1.5;
    expect(() => canonicalizeReceipt(nonIntegerRevision, spec)).toThrow(/safe integer/);

    // GUARANTEE 2 (output FORM, not input refusal), and the boundary the two
    // are NOT the same thing: RFC 8259 treats 1250, 1250.0 and 1.25e3 as the
    // identical number, and JSON.parse has already collapsed all three to the
    // identical JavaScript Number 1250 before this module ever sees the
    // value — so a receipt whose source JSON text spelled the field as
    // "1250.0" or "1.25e3" is NOT refused (Number.isSafeInteger(1.25e3) is
    // true, same as Number.isSafeInteger(1250)); it canonicalizes cleanly,
    // and identically, to the bare form "1250". The guarantee this contract
    // actually makes about those spellings is that they are indistinguishable
    // downstream and the output is always the bare form — never that the
    // input spelling itself is checked or refused, which is impossible at
    // this JSON-parse boundary.
    const dotForm = JSON.parse(JSON.stringify(valid).replace('"weight_bps":1250', '"weight_bps":1250.0'));
    const expForm = JSON.parse(JSON.stringify(valid).replace('"weight_bps":1250', '"weight_bps":1.25e3'));
    expect(canonicalizeReceipt(dotForm, spec)).toBe(canonicalizeReceipt(valid, spec));
    expect(canonicalizeReceipt(expForm, spec)).toBe(canonicalizeReceipt(valid, spec));
    expect(canonicalizeReceipt(valid, spec)).toContain('"weight_bps":1250');
  });

  test("weights is the last v1 field and omission preserves the old byte shape", () => {
    expect(spec.field_order.at(-1)).toBe("weights");
    expect(spec.optional_append_only_fields).toEqual(["weights"]);
    const withoutWeights = canonicalizeReceipt(validNoWeights, spec);
    expect(withoutWeights).not.toContain('"weights":');
    expect(withoutWeights.startsWith(spec.domain_separator)).toBe(true);
    // A judged-but-unweighted receipt is legal, and it is still a full receipt.
    expect(validNoWeights.judge.release_safety.release).toBe("hold");
    expect(validateReceipt(validNoWeights, schema)).toEqual([]);
    expect(receiptSemanticErrors(validNoWeights, spec)).toEqual([]);
  });

  // ── the exported constants are the same pin, not a second authority ───────

  test("every exported constant equals the published spec, and drives the bytes when the spec omits it", () => {
    // WHY THIS TEST EXISTS. The pin was spelled twice — once as these
    // constants, exported for #754 and robotmoney-core to import, and once in
    // consensus-receipt.canonicalization.json, which is what canonicalizeReceipt
    // actually read. NOTHING read the constants, so changing
    // RECEIPT_DOMAIN_SEPARATOR to a wrong prefix left every test in this repo
    // green while a consumer that built its spec from the constant anchored
    // keccak256 over a differently-prefixed payload. Each assertion below binds
    // one constant to the published document AND to the golden bytes.
    expect(RECEIPT_DOMAIN_SEPARATOR).toBe(spec.domain_separator);
    expect(golden.startsWith(RECEIPT_DOMAIN_SEPARATOR)).toBe(true);
    expect(escapingGolden.startsWith(RECEIPT_DOMAIN_SEPARATOR)).toBe(true);

    expect(RECEIPT_SCHEMA_VERSION).toBe(spec.schema_version);
    expect(RECEIPT_SCHEMA_VERSION).toBe(schema.properties.schema_version.const);
    expect(golden).toContain(`"schema_version":"${RECEIPT_SCHEMA_VERSION}"`);

    expect(RECEIPT_TRAILING_NEWLINE).toBe(spec.trailing_newline);
    expect(golden.endsWith("\n")).toBe(RECEIPT_TRAILING_NEWLINE);

    // The stance keys: milder — a wrong list is a spurious refusal rather than
    // a wrong digest — but every fixture carries all five at some count, so
    // dropping one from the list alone changed nothing before this line.
    expect([...RECEIPT_STANCE_KEYS]).toEqual(spec.nested_field_order.stances);
    expect(keyOrderAt(golden.slice(spec.domain_separator.length), ["stances"])).toEqual([...RECEIPT_STANCE_KEYS]);

    expect([...RECEIPT_CANONICAL_BUCKET_ORDER]).toEqual(spec.canonical_bucket_order);
    expect([...RECEIPT_CANONICAL_BUCKET_ORDER]).toEqual(mapping.canonical_bucket_order);

    // AND THEY ARE ON THE LIVE PATH. With NO spec at all the constants alone
    // must reproduce both goldens exactly, and drive the recomputations — which
    // is what makes a wrong constant a red test rather than a wrong digest at a
    // consumer. (A caller that hand-built a PARTIAL spec is now refused outright
    // rather than completed from these; see the all-or-nothing test below.)
    expect(canonicalizeReceipt(valid)).toBe(golden);
    expect(canonicalizeReceipt(escaping)).toBe(escapingGolden);
    expect(receiptSemanticErrors(valid)).toEqual([]);
    const misordered = structuredClone(valid);
    misordered.weights.reverse();
    expect(receiptSemanticErrors(misordered)).toContain("weights: not in canonical bucket order");
  });

  // ── a supplied spec is all-or-nothing ─────────────────────────────────────

  test("a partial or null spec is refused by name; an omitted one is the pin and a complete one is verbatim", () => {
    // WHY THIS TEST EXISTS. The spec fields used to be read as
    // `spec.domain_separator ?? RECEIPT_DOMAIN_SEPARATOR`, one `??` per key, so
    // any key a caller omitted was filled from THIS repo's pin. That is two
    // authorities inside one call: a spec that renamed `domain_separator` (as a
    // major bump would) and carried a five-bucket `canonical_bucket_order`
    // produced bytes byte-IDENTICAL to the golden below while
    // receiptSemanticErrors judged bucket order by the caller's list. A supplied
    // spec can disagree with the fallback only when the caller's authority has
    // already diverged from ours — exactly the drift the pin exists to catch —
    // so the gap is a refusal now, and this test is what keeps it one.
    const named = (fn: () => unknown, key: string) => {
      let caught: any;
      try { fn(); } catch (error) { caught = error; }
      expect(caught).toBeDefined();
      // The TYPED error, not the bare TypeError a null spec used to produce on
      // its first property access.
      expect(caught.name).toBe("ReceiptCanonicalizationError");
      expect(caught.message).toContain(key);
      return caught.message as string;
    };

    // A partial spec — including `{}`, the emptiest partial there is — names the
    // key it is missing rather than silently borrowing it.
    named(() => canonicalizeReceipt(valid, {} as any), "schema_version");
    named(() => canonicalizeReceipt(valid, { schema_version: "1.0" } as any), "domain_separator");
    named(
      () => canonicalizeReceipt(valid, { schema_version: "1.0", domain_separator: spec.domain_separator } as any),
      "trailing_newline",
    );
    named(() => receiptSemanticErrors(valid, {} as any), "canonical_bucket_order");
    // `weights` is optional, and canonical_bucket_order is only consulted for a
    // receipt that carries them — so it is read up front, or a partial spec
    // would slip through unnoticed for every no-weights receipt.
    named(() => receiptSemanticErrors(validNoWeights, {} as any), "canonical_bucket_order");
    // An explicit null FIELD is a gap too: `??` fired on null as well.
    named(() => canonicalizeReceipt(valid, { ...spec, domain_separator: null } as any), "domain_separator");

    // A null SPEC used to throw a bare TypeError while `undefined` worked; both
    // spellings of "no spec" now behave alike — one is the pin, one is refused
    // with the same typed error.
    expect(named(() => canonicalizeReceipt(valid, null as any), "spec")).toContain("omit it entirely");
    named(() => receiptSemanticErrors(valid, null as any), "spec");
    expect(canonicalizeReceipt(valid, undefined)).toBe(golden);
    expect(receiptSemanticErrors(valid, undefined)).toEqual([]);

    // A COMPLETE spec is still honoured VERBATIM, wrong or not — that is
    // deliberate, and it is how a consumer holding another version's spec finds
    // out that the bytes disagree instead of being handed ours.
    const renamed = { ...spec, domain_separator: "robotmoney:consensus-receipt:v2\n" };
    const theirBytes = canonicalizeReceipt(valid, renamed);
    expect(theirBytes).not.toBe(golden);
    expect(theirBytes.startsWith("robotmoney:consensus-receipt:v2\n")).toBe(true);
    expect(canonicalizeReceipt(valid, { ...spec, trailing_newline: false }).endsWith("\n")).toBe(false);
    expect(
      receiptSemanticErrors(valid, { ...spec, canonical_bucket_order: [...spec.canonical_bucket_order].reverse() }),
    ).toContain("weights: not in canonical bucket order");

    // And the whole point: the mixed-authority combination that used to emit
    // OUR golden bytes now cannot be expressed at all.
    named(
      () => canonicalizeReceipt(valid, {
        domain_separator: "robotmoney:consensus-receipt:v2\n",
        canonical_bucket_order: [...spec.canonical_bucket_order, "fifth_bucket"],
      } as any),
      "schema_version",
    );
  });

  test("the package's exports map resolves the canonicalizer AND the data it takes", async () => {
    // THE PROMOTION INTO contract/src IS ONLY HALF A FIX WITHOUT THIS. All three
    // functions take their data as arguments — canonicalizeReceipt reads
    // spec.domain_separator and spec.trailing_newline, receiptSemanticErrors
    // reads spec.canonical_bucket_order, validateReceipt needs the schema
    // document — so an exports map naming only "." and "./routes" left a
    // consumer able to import the code and forced to VENDOR the JSON, with
    // nothing holding the vendored copy to this repo's. Every specifier below
    // failed with ERR_PACKAGE_PATH_NOT_EXPORTED before the map grew
    // "./consensus-receipt" and the fixtures subpath.
    const throughPackage = (specifier: string): string =>
      readFileSync(fileURLToPath(import.meta.resolve(specifier)), "utf8");

    // THE WHOLE CONFORMANCE CORPUS, one specifier each — this is the list the
    // "./fixtures/consensus-receipt.*" pattern is obliged to keep resolving.
    for (const name of [
      "consensus-receipt.canonicalization.json",
      "consensus-receipt.schema.json",
      "consensus-receipt.valid.json",
      "consensus-receipt.valid-no-weights.json",
      "consensus-receipt.escaping.json",
      "consensus-receipt.invalid.json",
      "consensus-receipt.refused-variants.json",
      "consensus-receipt.bucket-vault-map.json",
      "consensus-receipt.bps-conversion.conformance.json",
      "consensus-receipt.valid.canonical.txt",
      "consensus-receipt.escaping.canonical.txt",
    ]) {
      expect(throughPackage(`@robotmoney/contract/fixtures/${name}`)).toBe(readText(name));
    }

    // AND NOTHING ELSE IN THE DIRECTORY. The map used to be
    // "./fixtures/*": "./src/__fixtures__/*", which published every file in a
    // directory that is a TEST-FIXTURE directory by name and convention —
    // including swarm-application.json, an unrelated module's fixture read by
    // two in-repo tests through relative paths — and committed the package to
    // keeping the filename of every future file dropped in there stable as
    // public API. Narrowing was free while nothing depended on it (#754 had not
    // started, robotmoney-core#1280 was unimplemented) and a breaking change
    // afterwards, so this negative case is the thing that keeps the boundary at
    // the corpus rather than at the directory.
    // The file IS on disk beside the corpus — so the refusal below is the
    // exports map talking, not a missing file.
    expect(readText("swarm-application.json").length).toBeGreaterThan(0);
    let refusal: any;
    try { throughPackage("@robotmoney/contract/fixtures/swarm-application.json"); }
    catch (error) { refusal = error; }
    expect(refusal).toBeDefined();
    // The message wording is the runtime's, not ours: bun 1.3.x names the
    // subpath ("Cannot find module '@robotmoney/contract/fixtures/...'"), bun
    // 1.4.x names only the package ("Cannot find package '@robotmoney/contract'
    // imported from ..."). Both name the package, and the positive cases above
    // already prove the package itself resolves, so the code below is the
    // assertion that the subpath is the thing refused.
    expect(String(refusal.message)).toContain("@robotmoney/contract");
    // node reports ERR_PACKAGE_PATH_NOT_EXPORTED, bun ERR_MODULE_NOT_FOUND;
    // both mean "the package does not publish this subpath".
    expect(["ERR_PACKAGE_PATH_NOT_EXPORTED", "ERR_MODULE_NOT_FOUND"]).toContain(refusal.code);

    // The module subpath resolves to the same module, and it canonicalizes the
    // spec resolved through the package to the golden resolved through the
    // package — the whole cross-repo round trip, using no path this repo knows.
    const viaPackage = await import("@robotmoney/contract/consensus-receipt");
    expect(viaPackage.RECEIPT_DOMAIN_SEPARATOR).toBe(RECEIPT_DOMAIN_SEPARATOR);
    expect(
      viaPackage.canonicalizeReceipt(
        JSON.parse(throughPackage("@robotmoney/contract/fixtures/consensus-receipt.valid.json")),
        JSON.parse(throughPackage("@robotmoney/contract/fixtures/consensus-receipt.canonicalization.json")),
      ),
    ).toBe(throughPackage("@robotmoney/contract/fixtures/consensus-receipt.valid.canonical.txt"));
  });

  // ── string escaping, exercised rather than asserted ───────────────────────

  test("the escaping golden reproduces byte-for-byte, and it carries every dialect-splitting character", () => {
    // A GOLDEN OF ALL-ASCII TEXT CANNOT DISCRIMINATE. Go's encoding/json
    // escapes < > & U+2028 U+2029 by default; Python's json.dumps escapes
    // every non-ASCII code point by default. Both reproduce an ASCII golden
    // exactly and then diverge on the first real receipt — and every text
    // field in this payload is model- or member-authored free text.
    expect(canonicalizeReceipt(escaping, spec)).toBe(escapingGolden);
    expect(validateReceipt(escaping, schema)).toEqual([]);
    expect(receiptSemanticErrors(escaping, spec)).toEqual([]);

    // Raw, never escaped: every one of these is a byte a defaulting
    // implementation would have written as \uXXXX.
    for (const raw of ["—", "保守的な運用", "через", "&", "<", ">", " ", " ", "\u{1F680}", " ", "é"]) {
      expect(escapingGolden).toContain(raw);
    }
    // Escaped, and only these: quote, backslash, and the C0 short forms.
    expect(escapingGolden).toContain('\\"');
    expect(escapingGolden).toContain("\\\\");
    expect(escapingGolden).toContain("\\n");
    expect(escapingGolden).toContain("\\t");
    // THE WHOLE RULE IN ONE ASSERTION: no \uXXXX form appears anywhere. Every
    // escaping dialect that reaches for one — for non-ASCII, for the HTML
    // trio, for the line separators, or for an astral-plane surrogate pair —
    // fails here rather than in production.
    expect(escapingGolden).not.toContain("\\u");
    // The astral-plane character is 4 bytes of UTF-8, not a surrogate pair.
    expect(Buffer.from(escapingGolden, "utf8").includes(Buffer.from("\u{1F680}", "utf8"))).toBe(true);

    // And the rule is published normatively, not by naming a JS function.
    expect(spec.string_escaping.escaped).toContain("U+0022");
    expect(spec.string_escaping.escaped).toContain("U+005C");
    expect(spec.string_escaping.escaped).toContain("U+0000-U+001F");
    expect(spec.string_escaping.raw).toContain("raw UTF-8");
    expect(spec.string_escaping.raw).toContain("U+2028");
    expect(spec.string_escaping.raw).toContain("U+2029");
    expect(spec.json_serialization).not.toContain("JSON.stringify");
  });

  test("both line-terminator separators are in the escaping fixture, not only U+2028 (issue #823)", () => {
    // WHY BOTH ARE NEEDED, NOT JUST ONE. Go's encoding/json escapes U+2028 AND
    // U+2029 by default, so a fixture carrying only U+2028 would already catch
    // Go — but it would NOT catch a hypothetical implementation that escaped
    // only U+2029 and left U+2028 raw: that implementation reproduces a
    // U+2028-only golden byte-for-byte and diverges on the first receipt whose
    // free text carries a U+2029. Both are raw UTF-8 here, never \\u-escaped.
    expect(escaping.judge.rationale).toContain("\u2028");
    expect(escaping.judge.rationale).toContain("\u2029");
    expect(escapingGolden).toContain("\u2028");
    expect(escapingGolden).toContain("\u2029");
    expect(escapingGolden).not.toContain("\\u2028");
    expect(escapingGolden).not.toContain("\\u2029");
  });

  test("the lone-surrogate clause and the reference agree on which guarantee is doing the work (issue #823)", () => {
    // THE GAP THIS CLOSES. The clause used to say "an assembler must refuse
    // rather than escape" a lone surrogate, but canonicalizeReceipt() never
    // enforced that — JSON.stringify silently ESCAPES an unpaired surrogate as
    // \udXXX, bytes no other language reproduces. Rather than make the
    // reference refuse (a behavior change to shipped code this issue does not
    // ask for), the clause is restated to say which guarantee actually holds:
    // it is a caller obligation, met upstream by Postgres jsonb rejecting a
    // lone surrogate before the value ever reaches this module.
    expect(spec.string_escaping.well_formed_input).toContain("does NOT enforce this itself");
    expect(spec.string_escaping.well_formed_input).toContain("jsonb");
    expect(spec.string_escaping.well_formed_input).toContain("22P02");
    expect(spec.string_escaping.well_formed_input).toContain("CALLER obligation");

    // The behavior the clause now documents, exercised rather than merely
    // asserted: a lone surrogate reaching canonicalizeReceipt is escaped, not
    // refused, exactly as the clause now says.
    const loneSurrogate = structuredClone(valid);
    loneSurrogate.judge.rationale = "lone \ud800 surrogate";
    const bytes = canonicalizeReceipt(loneSurrogate, spec);
    expect(bytes).toContain("\\ud800");
  });

  // ── canonical bytes are a function of the session ─────────────────────────

  test("every near-miss representation of the same session is refused, each by a named error", () => {
    // Loud-skip-never: the case list is data, so it is asserted non-empty and
    // every case must both fail and fail for the reason it names.
    expect(refused.base).toBe("consensus-receipt.valid.json");
    expect(refused.cases.length).toBeGreaterThanOrEqual(9);
    for (const testCase of refused.cases) {
      const mutated = applyPatch(valid, testCase.patch);
      const errors = validateReceipt(mutated, schema);
      expect({ name: testCase.name, errors }).toEqual({ name: testCase.name, errors: [testCase.expect_schema_error] });
    }
  });

  test("the timestamp form is pinned to one spelling, and the spec says which", () => {
    const pattern = new RegExp(schema.properties.created_at.pattern);
    expect(pattern.test("2026-08-26T16:00:00Z")).toBe(true);
    for (const rejected of [
      "2026-08-26T16:00:00.000Z", "2026-08-26T16:00:00.123456Z",
      "2026-08-26T18:00:00+02:00", "2026-08-26T16:00:00z",
      "2026-08-26 16:00:00Z", "2026-08-26T16:00:00",
    ]) {
      expect(pattern.test(rejected)).toBe(false);
    }
    // `format: date-time` would have accepted all six; it is deliberately gone.
    expect(schema.properties.created_at.format).toBeUndefined();
    expect(spec.timestamp_serialization.field).toBe("created_at");
    expect(spec.timestamp_serialization.form).toContain(schema.properties.created_at.pattern);
    expect(spec.timestamp_serialization.producer_note).toContain("toISOString");
    for (const receipt of [valid, validNoWeights, escaping]) {
      expect(receipt.created_at).toMatch(pattern);
    }
  });

  test("created_at's MEANING is stated, not only its form (issue #823)", () => {
    // Schema 1.0 pinned the SHAPE of created_at exhaustively — the pattern
    // above — and never said what the value denotes. loadAssemblyInput fills
    // it from publication wall-clock time, not the session's own date, so a
    // consumer reading it as "when the committee decided" would be wrong for
    // every receipt published after its session closed.
    expect(schema.properties.created_at.description).toContain("PUBLISHED");
    expect(schema.properties.created_at.description).toContain("not the session's own date");
    expect(spec.timestamp_serialization.meaning).toContain("PUBLICATION WALL-CLOCK TIME");
    expect(spec.timestamp_serialization.meaning).toContain("publishConsensusReceipt");
    // The purity claim this narrows: assembleConsensusReceipt is pure, but its
    // INPUT carries an ambient clock, so "regenerating from the same take set
    // reproduces the committed bytes" (issue #754) holds for a frozen input
    // fixture and not for a live rebuild at a later moment.
    expect(spec.timestamp_serialization.meaning).toContain("pure function");
    expect(spec.timestamp_serialization.meaning).toContain("#754");
  });

  test("hex is lowercase everywhere, so one session has one digest", () => {
    expect(schema.definitions.hash32.pattern).toBe("^0x[0-9a-f]{64}$");
    expect(schema.properties.session_id.pattern).not.toContain("A-F");
    // subject_id was already case-pinned; the document is no longer
    // inconsistent with itself about it.
    expect(schema.properties.subject_id.pattern).toBe("^[a-z0-9][a-z0-9_-]{0,127}$");
    expect(spec.assembler_obligations.case_normalization).toContain("lowercased");
  });

  // ── the judge block, reconciled against the shipped judge ─────────────────

  test("the judge block is JudgeOpinion plus source — no invented consensus field", () => {
    // backend/src/swarm/judge.ts: `JudgeOpinion { rationale, disagreements,
    // release_safety }`. The 1.0 draft also carried `judge.consensus`, which no
    // judge produces; its only producer is buildConsensus() in
    // backend/src/swarm/domain.ts, and that restates quorum/stances in English.
    const order = ["rationale", "disagreements", "release_safety", "source", "mode"];
    expect(schema.properties.judge.required).toEqual(order);
    expect(Object.keys(schema.properties.judge.properties)).toEqual(order);
    expect(schema.properties.judge.additionalProperties).toBe(false);
    for (const receipt of [valid, validNoWeights, escaping]) {
      expect(Object.keys(receipt.judge)).toEqual(order);
    }
    expect(spec.nested_field_order.judge).toEqual(order);
    expect(golden).not.toContain('"consensus"');
  });

  test("source is carried, so a receipt is attributable to what produced it", () => {
    // HISTORY ONLY. The judge that wrote the pre-#969 receipts stamped the same
    // promptHash and inputsDigest on its model return and on its
    // template-fallback return, and the fallback used the same prose builders
    // as the aggregator. So WITHOUT this field nothing in such a receipt
    // separates "a model read the takes" from "the model timed out". Nothing
    // produces a fallback now — the judge refuses rather than fakes (D-A7) and
    // its code is deleted (D53) — but published receipts keep validating, which
    // is why `fallback` stays in the enum. prompt_hash does not separate the
    // two: its description no longer claims otherwise.
    expect(schema.properties.judge.properties.source.enum).toEqual(["model", "fallback"]);
    expect(valid.judge.source).toBe("model");
    expect(validNoWeights.judge.source).toBe("fallback");
    expect(golden).toContain('"source":"model"');
    expect(canonicalizeReceipt(validNoWeights, spec)).toContain('"source":"fallback"');
    expect(schema.properties.prompt_hash.description).toContain("DOES NOT ESTABLISH AUTHORSHIP");
    expect(schema.properties.prompt_hash.description).not.toContain("WHICH judge wrote");
    // fallbackReason and model stay out, and the reason is recorded.
    expect(spec.judge_block_source).toContain("fallbackReason");
  });

  test("positions matches the producer verbatim: one position is enough", () => {
    // parseJudgeResponse() refuses only an EMPTY positions array, so a model
    // answer naming a single member is routine and lands in the append-only
    // swarm_session_judgements.opinion. A schema demanding two would make that
    // row un-anchorable forever. The round trip through the real parser is
    // pinned in backend/tests/consensus-receipt-judge-roundtrip.test.ts.
    expect(schema.definitions.disagreement.properties.positions.minItems).toBe(1);
    const onePosition = structuredClone(valid);
    onePosition.judge.disagreements[0].positions = [valid.judge.disagreements[0].positions[0]];
    expect(validateReceipt(onePosition, schema)).toEqual([]);
    expect(receiptSemanticErrors(onePosition, spec)).toEqual([]);
    // Empty is still refused, exactly as the producer refuses it.
    const noPositions = structuredClone(valid);
    noPositions.judge.disagreements[0].positions = [];
    expect(validateReceipt(noPositions, schema)).toContain("/judge/disagreements/0/positions: minItems 1");
  });

  test("judge.mode is in the signed bytes, and only an ADOPTED opinion is publishable", () => {
    // WHY THIS FIELD EXISTS. `shadow` records the judgement and leaves the
    // session alone — and shadow is the documented rollout mode operators are
    // told to sit in "for as long as it takes to trust it". A receipt that
    // copied whatever judgement row existed therefore carried, BY DESIGN OF THE
    // ROLLOUT, prose the session never showed: model-authored rationale with
    // `source: "model"` next to a session still serving the aggregator's. The
    // mode is disclosed inside the bytes so a verifier holding only the receipt
    // can tell the two apart, and it is an INVARIANT so the refusal is one a
    // stranger reproduces rather than one only the producer applies.
    expect(schema.properties.judge.properties.mode.enum).toEqual(["shadow", "enforce"]);
    expect(spec.nested_field_order.judge.at(-1)).toBe("mode");
    for (const receipt of [valid, validNoWeights, escaping]) expect(receipt.judge.mode).toBe("enforce");
    expect(golden).toContain('"source":"model","mode":"enforce"');
    expect(receiptSemanticErrors(valid, spec)).toEqual([]);

    const withheld = structuredClone(valid);
    withheld.judge.mode = "shadow";
    // Still a STRUCTURALLY VALID document — that is the point of keeping
    // "shadow" in the enum — and still refused, by name.
    expect(validateReceipt(withheld, schema)).toEqual([]);
    expect(receiptSemanticErrors(withheld, spec)).toContain(
      'judge: mode is "shadow", not "enforce" — the opinion was recorded but never adopted by the session',
    );
    // And it cannot be omitted to dodge the check: the canonicalizer refuses.
    const missing = structuredClone(valid);
    delete missing.judge.mode;
    expect(validateReceipt(missing, schema)).toContain('/judge: missing required "mode"');
    expect(() => canonicalizeReceipt(missing, spec)).toThrow(/required field "\/judge\/mode" is undefined/);
  });

  test("every entry states WHICH revision it carries", () => {
    // Takes are amendable (migration 0028 replaced one-take-per-member with one
    // per member per revision), so "member X's take in session S" does not name
    // a unique object. Without this the receipt could not be lined up against
    // the take store at all.
    expect(schema.definitions.analyst_signature.required.at(-1)).toBe("revision");
    expect(schema.definitions.analyst_signature.properties.revision.minimum).toBe(1);
    expect(spec.nested_field_order["analyst_signatures[]"].at(-1)).toBe("revision");
    for (const receipt of [valid, validNoWeights, escaping]) {
      for (const entry of receipt.analyst_signatures) expect(entry.revision).toBeGreaterThanOrEqual(1);
    }
    const zero = structuredClone(valid);
    zero.analyst_signatures[0].revision = 0;
    expect(validateReceipt(zero, schema)).toContain("/analyst_signatures/0/revision: minimum 1");
  });

  test("a submission filed under the wrong member, or about another subject, is caught by the SHIPPED verifier", () => {
    // THE GAP THIS CLOSES. assembleConsensusReceipt binds each payload at WRITE
    // time; none of those assertions existed on the read side, and
    // receiptSemanticErrors — the verifier robotmoney-core and any third party
    // actually runs — never inspected canonical_submission at all. So a receipt
    // in which member B's genuinely-signed submission sits under member A's
    // entry, with B's key beside it, verified clean: `verified` certified only
    // that N well-formed signatures over N strings existed.
    expect(spec.verifier_invariants.join(" ")).toContain("memberId == member_id");
    expect(spec.assembler_obligations.submission_binding).toContain("RAW CARRIED STRING");

    // Two entries' submissions swapped — every signature still verifies against
    // the key beside it, because the keys move with them.
    const swapped = structuredClone(valid);
    const [a, b] = swapped.analyst_signatures;
    [a.canonical_submission, b.canonical_submission] = [b.canonical_submission, a.canonical_submission];
    [a.public_key, b.public_key] = [b.public_key, a.public_key];
    [a.signature, b.signature] = [b.signature, a.signature];
    const errors = receiptSemanticErrors(swapped, spec);
    expect(errors.join(" ")).toContain("is filed under");
    expect(errors.filter((e: string) => e.includes("is filed under"))).toHaveLength(2);

    // A submission about a different subject, carried into this receipt.
    const elsewhere = structuredClone(valid);
    const payload = JSON.parse(elsewhere.analyst_signatures[0].canonical_submission);
    payload.subjectId = "some-other-subject";
    elsewhere.analyst_signatures[0].canonical_submission = JSON.stringify(payload);
    expect(receiptSemanticErrors(elsewhere, spec).join(" ")).toContain(
      'concerns subject "some-other-subject", not "treasury-allocation"',
    );

    // Unparseable bytes are a named error, never a thrown exception that takes
    // the whole verification down with it.
    const garbage = structuredClone(valid);
    garbage.analyst_signatures[0].canonical_submission = "{not json";
    expect(receiptSemanticErrors(garbage, spec)).toContain(
      "analyst_signatures/0: canonical_submission is not parseable JSON",
    );
  });

  test("stances and weights are RECOMPUTED from the embedded submissions, not merely counted", () => {
    // WHAT CARDINALITY MISSED. stances and weights are written by the
    // AGGREGATOR at aggregation time; analyst_signatures is derived at PUBLISH
    // time. The only cross-check was the stance TOTAL against quorum.submitted,
    // so any change preserving member count while changing content passed
    // silently — which is exactly how an amended take produced a receipt
    // asserting an allocation the session no longer served, reported verified.
    expect(receiptSemanticErrors(valid, spec)).toEqual([]);

    // One stance moved. The total still equals quorum.submitted, so the old
    // check was blind to it.
    const restanced = structuredClone(valid);
    restanced.stances = { bearish: 1, cautious: 0, neutral: 0, constructive: 1, bullish: 0 };
    expect(restanced.stances.bearish + restanced.stances.constructive).toBe(restanced.quorum.submitted);
    const stanceErrors = receiptSemanticErrors(restanced, spec);
    expect(stanceErrors).not.toContain("stances: counts do not sum to quorum.submitted");
    expect(stanceErrors).toContain("stances: bearish is 1 but the embedded submissions carry 0");
    expect(stanceErrors).toContain("stances: neutral is 0 but the embedded submissions carry 1");

    // A weight vector that still closes on 10000 in canonical order — the two
    // checks that already existed — but is not the mean of the takes carried
    // beside it.
    const reweighted = structuredClone(valid);
    reweighted.weights = [
      { bucket: "agent_tokens", weight_bps: 9000 },
      { bucket: "conservative_defi_yield", weight_bps: 400 },
      { bucket: "protocol_tokens", weight_bps: 400 },
      { bucket: "real_world_assets", weight_bps: 200 },
    ];
    const weightErrors = receiptSemanticErrors(reweighted, spec);
    expect(weightErrors).not.toContain("weights: not in canonical bucket order");
    expect(weightErrors.some((e: string) => e.startsWith("weights: bps sum"))).toBe(false);
    expect(weightErrors.join(" ")).toContain('"weight_bps":1250');

    // And the recomputation really is the producer's rule: the golden's own
    // vector is the mean of its own two submissions, to the bps.
    expect(valid.weights).toEqual([
      { bucket: "agent_tokens", weight_bps: 1250 },
      { bucket: "conservative_defi_yield", weight_bps: 6000 },
      { bucket: "protocol_tokens", weight_bps: 1750 },
      { bucket: "real_world_assets", weight_bps: 1000 },
    ]);
    expect(spec.assembler_obligations.weights_recomputation).toContain("OMISSION IS NOT CHECKABLE");
    // A receipt that omits weights is not asked to justify the omission — a
    // position_actions subject produces no vector however many members
    // submitted one, and the receipt does not say which kind of subject it is.
    expect(receiptSemanticErrors(escaping, spec)).toEqual([]);
    expect("weights" in escaping).toBe(false);
  });

  test("release_safety carries the shipped shape whole, so a verifier recomputes rather than trusts", () => {
    const rs = schema.properties.judge.properties.release_safety;
    expect(rs.required).toEqual(["release", "thinly_supported", "take_count", "min_takes", "concerns"]);
    expect(rs.properties.release.enum).toEqual(["safe", "hold"]);
    // The two fields that make the flags checkable rather than assertable.
    expect(rs.properties.take_count.type).toBe("integer");
    expect(rs.properties.min_takes.minimum).toBe(1);
    // And they really are enough: recompute both flags on the good fixtures.
    for (const receipt of [valid, validNoWeights, escaping]) {
      const r = receipt.judge.release_safety;
      expect(r.thinly_supported).toBe(r.take_count < r.min_takes);
      if (r.thinly_supported) expect(r.release).toBe("hold");
      expect(r.take_count).toBe(receipt.quorum.submitted);
    }
  });

  test("D101 under 1.0 (issue 1885): a drawn safe with concerns verifies, a thin safe does not", () => {
    // Session ef458289's shape: the drawn judge said `safe` and listed a concern
    // at or above min_takes. The old 1.0 rule recomputed `hold` and refused it.
    const drawnSafe = structuredClone(valid);
    drawnSafe.judge.release_safety.concerns = ["One analyst's sources could not be checked."];
    expect(drawnSafe.judge.release_safety.release).toBe("safe");
    expect(receiptSemanticErrors(drawnSafe, spec)).toEqual([]);
    const drawnHold = structuredClone(drawnSafe);
    drawnHold.judge.release_safety.release = "hold";
    expect(receiptSemanticErrors(drawnHold, spec)).toEqual([]);

    // Thin support still overrides: below min_takes the release must be hold.
    const thin = structuredClone(valid);
    thin.judge.release_safety.min_takes = thin.judge.release_safety.take_count + 1;
    thin.judge.release_safety.thinly_supported = true;
    thin.judge.release_safety.concerns = ["Thin support."];
    const thinErrors = receiptSemanticErrors(thin, spec);
    expect(thinErrors).toContain("release_safety: a thin session must be a hold");
    thin.judge.release_safety.release = "hold";
    expect(receiptSemanticErrors(thin, spec)).toEqual([]);
  });

  // ── the canonicalizer refuses rather than emits ───────────────────────────

  test("canonicalizeReceipt throws on a missing required field instead of dropping it", () => {
    // JSON.stringify omits an undefined key SILENTLY. Combined with a sparse
    // rollup upstream, an assembler that canonicalized before validating would
    // anchor a digest over bytes that would have failed validation.
    for (const pointer of [
      "/created_at", "/quorum/participation_bps", "/judge/rationale",
      "/judge/release_safety/concerns", "/judge/source",
      "/judge/disagreements/0/what_settles", "/analyst_signatures/0/signature",
    ]) {
      const broken = applyPatch(valid, { [pointer]: null });
      expect(() => canonicalizeReceipt(broken, spec)).toThrow(
        new RegExp(`required field "${pointer.replace(/[/]/g, "\\/")}" is undefined`),
      );
    }
    // A number that is not an integer never becomes bytes either.
    const floaty = applyPatch(valid, { "/quorum/participation_bps": 6666.667 });
    expect(() => canonicalizeReceipt(floaty, spec)).toThrow(/safe integer/);
    // JSON.stringify(-0) is "0", so this must be refused before bytes exist.
    const negativeZero = applyPatch(valid, { "/stances/bearish": -0 });
    expect(Object.is(negativeZero.stances.bearish, -0)).toBe(true);
    // Semantic validation cannot see the sign distinction; canonicalization is
    // the boundary that must name and refuse it before a digest is produced.
    expect(receiptSemanticErrors(negativeZero, spec)).toEqual([]);
    expect(() => canonicalizeReceipt(negativeZero, spec)).toThrow(/negative zero/);
    expect(spec.assembler_obligations.order).toContain("VALIDATE, THEN CANONICALIZE");
  });

  test("a receipt declaring another schema version is refused, never canonicalized under 1.0 rules", () => {
    // version_policy#selection: "A verifier picks the schema by the receipt's
    // own schema_version, never by 'latest'." The canonicalizer used to do the
    // opposite — it read schema_version through required() and echoed it
    // verbatim without ever comparing it. A 2.0 receipt therefore produced
    // well-formed bytes under the v1 prefix that DECLARED "2.0" and silently
    // dropped every 2.0 field, which is a valid-looking digest over a truncated
    // payload: exactly the mixed-version case retroactivity anticipates.
    const future = structuredClone(valid);
    future.schema_version = "2.0";
    future.some_2_0_field = "a field only 2.0 names";
    expect(() => canonicalizeReceipt(future, spec)).toThrow(/schema_version "2\.0"/);
    expect(() => canonicalizeReceipt(future)).toThrow(/schema_version "2\.0"/);
    // Not a wrapped-in-try nicety: the bytes must not exist at all.
    let emitted: string | null = null;
    try { emitted = canonicalizeReceipt(future, spec); } catch { /* expected */ }
    expect(emitted).toBeNull();
    expect(spec.version_policy.selection).toContain("never by");
    // And the check is the published rule, not a hardcoded "1.0": the same
    // function driven by a 2.0 spec refuses the 1.0 fixture. Whatever version a
    // caller says it implements, a receipt declaring a different one is refused.
    expect(() => canonicalizeReceipt(valid, { ...spec, schema_version: "2.0" })).toThrow(/schema_version "1\.0"/);
  });

  test("stances is a fixed five-key set, explicitly zero-filled from the sparse rollup", () => {
    // aggregateSession() starts from {} and only sets stances that appear, so a
    // two-neutral session hands the assembler a ONE-key object.
    const sparse = structuredClone(valid);
    sparse.stances = { neutral: 1, constructive: 1 };
    const body = canonicalizeReceipt(sparse, spec).slice(spec.domain_separator.length);
    expect(keyOrderAt(body, ["stances"])).toEqual(spec.nested_field_order.stances);
    expect(canonicalizeReceipt(sparse, spec)).toBe(golden);
    expect(spec.assembler_obligations.stances_zero_fill).toContain("FIXED FIVE-KEY");
  });

  // ── the two obligations #754 is handed ───────────────────────────────────

  test("participation_bps is round-half-up over the exact ratio, and the rule is published", () => {
    expect(participationBps(2, 3)).toBe(6667);
    expect(participationBps(1, 3)).toBe(3333);
    expect(participationBps(1, 8)).toBe(1250); // an exact .5 boundary at the 4th digit
    expect(participationBps(1, 16)).toBe(625);
    expect(participationBps(3, 8)).toBe(3750);
    expect(participationBps(2, 2)).toBe(10_000);
    // Half-UP, not half-even: 0.00005 * 10000 boundaries round away from zero.
    expect(participationBps(1, 20_000)).toBe(1);
    expect(() => participationBps(1, 0)).toThrow(/active > 0/);
    expect(spec.assembler_obligations.participation_bps_rounding).toContain("ROUND HALF UP");
    for (const receipt of [valid, validNoWeights, escaping]) {
      expect(receipt.quorum.participation_bps).toBe(participationBps(receipt.quorum.submitted, receipt.quorum.active));
    }
  });

  test("bps_conversion has exactly ONE implementation, and it is the exported one", () => {
    // THE RULE IS NEEDED IN THREE PLACES — the producer's toBps()
    // (backend/src/swarm/consensus-receipt.ts), the verifier's weights
    // recomputation in receiptSemanticErrors, and the spec's bps_conversion
    // prose — and a rule spelled three times is three rules. THE RULE ITSELF —
    // largest remainder, its tie-break, its arithmetic domain and its
    // negative-dust clamp — is exercised in
    // consensus-receipt-bps-conversion.test.ts (#798/#801); what is checked
    // HERE is the narrower fixture-level claim: the committed receipts'
    // `weights` are reproducible by that one exported function, so a change to
    // it cannot leave the goldens describing a rule nothing implements.
    const order = [...RECEIPT_CANONICAL_BUCKET_ORDER];
    const shares = (values: number[]) => new Map(order.map((bucket, i) => [bucket, values[i]!]));

    // The committed golden's own vector, converted by the exported rule. (The
    // escaping fixture carries no `weights` — it exists to pin string escaping.)
    expect(valid.weights).toEqual(bucketSharesToBps(shares([0.125, 0.6, 0.175, 0.1]), order));

    // THE DEFECT THIS TEST USED TO PIN IS GONE, and that is asserted rather
    // than merely no longer mentioned. Under the superseded settle-the-last
    // rule a vector whose last canonical bucket is exactly zero and whose
    // prefix does not land on whole bps settled that bucket NEGATIVE, and the
    // producer refused the session outright — four of the six real archived
    // allocations have that shape. Largest remainder closes on exactly
    // BPS_DENOMINATOR for all of them, with nothing negative anywhere.
    for (const vector of [
      [1 / 3, 1 / 3, 1 / 3, 0],
      [0.4, 0.30005, 0.29995, 0],
      [0.00005, 0.5, 0.3, 0.19995],
      [0.25, 0.25, 0.25, 0.25],
      [1 / 7, 2 / 7, 3 / 7, 1 / 7],
    ]) {
      const converted = bucketSharesToBps(shares(vector), order);
      expect(converted.map((e) => e.bucket)).toEqual(order);
      expect(converted.reduce((sum, e) => sum + e.weight_bps, 0)).toBe(10_000);
      for (const entry of converted) expect(entry.weight_bps).toBeGreaterThanOrEqual(0);
    }
    expect(spec.bps_conversion.rule).toContain("LARGEST REMAINDER");
    expect(spec.bps_conversion.superseded_rule).toContain("NO REPRESENTATION");
    expect(spec.bps_conversion.reference).toContain("bucketSharesToBps()");
  });

  test("the weights cardinality obligation is stated, not left to the assembler", () => {
    expect(schema.required).not.toContain("weights");
    expect(schema.properties.weights.minItems).toBe(4);
    expect(schema.properties.weights.maxItems).toBe(4);
    expect(spec.assembler_obligations.weights_cardinality).toContain("REFUSE TO ASSEMBLE");
    expect(spec.assembler_obligations.weights_cardinality).toContain("meanTakeWeights() returned undefined");
  });

  // ── ordering ─────────────────────────────────────────────────────────────

  test("analyst_signature_order is code-point order, and the reference sorts that way", () => {
    // The stated rule and the reference used to disagree: "UTF-8 byte order" in
    // the spec, JavaScript's default `.sort()` (UTF-16 code units) in the code.
    // They differ for every code point above U+FFFF.
    const astral = "\u{10000}";
    const fullwidth = "０";
    expect([fullwidth, astral].sort().join("")).toBe(astral + fullwidth); // UTF-16
    expect([fullwidth, astral].sort(compareCodePoints).join("")).toBe(fullwidth + astral); // code point
    expect(compareCodePoints("a", "ab")).toBeLessThan(0);
    expect(compareCodePoints("ab", "ab")).toBe(0);
    expect(spec.analyst_signature_order).toContain("UNICODE CODE POINT");
    expect(spec.analyst_signature_order).toContain("UTF-8 byte order");
    // ...and member_id is pattern-constrained so the three orders coincide.
    const pattern = "^[a-z0-9][a-z0-9_-]{0,127}$";
    expect(schema.definitions.analyst_signature.properties.member_id.pattern).toBe(pattern);
    expect(schema.definitions.disagreement.properties.positions.items.properties.member_id.pattern).toBe(pattern);
    // An out-of-order pair is caught rather than quietly canonicalized.
    const swapped = structuredClone(valid);
    swapped.analyst_signatures.reverse();
    expect(receiptSemanticErrors(swapped, spec)).toContain("analyst_signatures: not sorted by member_id ascending");

    // AND THE RECOMPUTATION ITSELF USES CODE-POINT ORDER, not just the exported
    // comparator. Every real member_id is ASCII, where all three orders agree,
    // so a reference that quietly reverted to `.sort()` would stay green on the
    // fixtures forever. These two ids are in ascending CODE POINT order and in
    // descending UTF-16 code-unit order, so they separate the two.
    const nonBmp = structuredClone(valid);
    nonBmp.judge.disagreements = [];
    nonBmp.analyst_signatures[0].member_id = fullwidth;
    nonBmp.analyst_signatures[1].member_id = astral;
    expect([fullwidth, astral]).toEqual([fullwidth, astral].sort(compareCodePoints));
    expect(receiptSemanticErrors(nonBmp, spec)).not.toContain(
      "analyst_signatures: not sorted by member_id ascending",
    );
    nonBmp.analyst_signatures.reverse();
    expect(receiptSemanticErrors(nonBmp, spec)).toContain("analyst_signatures: not sorted by member_id ascending");
  });

  // ── validation ────────────────────────────────────────────────────────────

  test("the valid fixtures pass schema and semantic validation", () => {
    expect(validateReceipt(valid, schema)).toEqual([]);
    expect(validateReceipt(validNoWeights, schema)).toEqual([]);
    expect(validateReceipt(escaping, schema)).toEqual([]);
    expect(receiptSemanticErrors(valid, spec)).toEqual([]);
  });

  test("the invalid fixture is rejected, with each reason named", () => {
    const schemaErrors = validateReceipt(invalid, schema);
    expect(schemaErrors).toContain("/session_id: pattern");
    expect(schemaErrors).toContain("/prompt_hash: pattern");
    expect(schemaErrors).toContain("/quorum/participation_bps: maximum 10000");
    expect(schemaErrors).toContain("/judge/rationale: minLength 1");
    expect(schemaErrors).toContain('/judge/release_safety/release: must be one of ["safe","hold"]');
    expect(schemaErrors).toContain('/judge/source: must be one of ["model","fallback"]');
    expect(schemaErrors).toContain('/judge/mode: must be one of ["shadow","enforce"]');
    expect(schemaErrors).toContain("/analyst_signatures: minItems 1");

    const semantic = receiptSemanticErrors(invalid, spec);
    expect(semantic).toContain("quorum: active !== submitted + absent");
    expect(semantic).toContain("analyst_signatures: count !== quorum.submitted");
    expect(semantic).toContain("release_safety: take_count !== quorum.submitted");
    expect(semantic).toContain("release_safety: thinly_supported !== (take_count < min_takes)");
    expect(semantic).toContain("weights: not in canonical bucket order");
    expect(semantic).toContain("weights: bps sum is 9999, not 10000");
  });

  test("the subset validator refuses a schema keyword it does not implement", () => {
    // Loud-skip-never: a keyword this validator silently ignored would be a
    // hole in the only thing asserting the invalid fixture is invalid.
    expect(() => validateReceipt({}, { oneOf: [] })).toThrow(/unsupported schema keyword "oneOf"/);
    // `format` is one of them now: the draft's `format: date-time` accepted
    // four spellings of one instant, and it is gone from both sides.
    expect(() => validateReceipt("x", { type: "string", format: "date-time" })).toThrow(
      /unsupported schema keyword "format"/,
    );
  });

  // ── the rest of the pinned surface ────────────────────────────────────────

  test("the schema and data mapping cover exactly the four PRD vaults", () => {
    const buckets = ["agent_tokens", "conservative_defi_yield", "protocol_tokens", "real_world_assets"];
    expect(mapping.canonical_bucket_order).toEqual(buckets);
    expect(mapping.buckets.map((row: any) => row.bucket)).toEqual(buckets);
    expect(mapping.buckets.map((row: any) => row.vault_symbol)).toEqual([
      "rmAGENT",
      "rmUSDC",
      "rmPROTO",
      "rmRWA",
    ]);
  });

  test("the golden's embedded analyst signatures verify over exact canonicalSubmission bytes", async () => {
    const all = [...valid.analyst_signatures, ...validNoWeights.analyst_signatures, ...escaping.analyst_signatures];
    expect(all.length).toBeGreaterThan(0);
    for (const signature of all) {
      expect(await verifiesEd25519(signature)).toBe(true);
      const parsed = JSON.parse(signature.canonical_submission);
      expect(parsed.memberId).toBe(signature.member_id);
    }
  });

  test("the bps vector is canonical and exact", () => {
    expect(valid.weights.map((entry: any) => entry.bucket)).toEqual(spec.canonical_bucket_order);
    expect(valid.weights.reduce((sum: number, entry: any) => sum + entry.weight_bps, 0)).toBe(10_000);
    expect(valid.analyst_signatures).toHaveLength(valid.quorum.submitted);
  });

  // ── the version policy ────────────────────────────────────────────────────

  test("schema_version, $id and the version policy agree", () => {
    expect(schema.$id).toBe("https://robotmoney.net/schemas/consensus-receipt/1.0");
    expect(schema.properties.schema_version.const).toBe("1.0");
    // schema_version is the trailing segment of $id — the rule a verifier uses
    // to pick a schema by the receipt's own version rather than by "latest".
    expect(schema.$id.split("/").at(-1)).toBe(schema.properties.schema_version.const);
    expect(spec.version_policy.schema_id).toBe(schema.$id);
    expect(spec.schema_version).toBe(schema.properties.schema_version.const);
    for (const receipt of [valid, validNoWeights, invalid, escaping]) expect(receipt.schema_version).toBe("1.0");
    // The draft shipped an unasserted keccak256 constant that the judge
    // reconciliation silently invalidated. This repo pins bytes, not digests —
    // and says so, including whose obligation the digest assertion then is.
    expect(spec.valid_fixture_digest).toBeUndefined();
    expect(spec.digest_algorithm).toBe("keccak256");
    expect(spec.digest_note).toContain("CONSUMER OBLIGATION");
  });

  // ── the low-order key rule, which is the pin's only crypto obligation ─────

  test("a LOW-ORDER embedded public_key is refused by the shipped verifier, and the rule is published", () => {
    // THE VULNERABILITY THIS CLOSES. For the fourteen low-order Ed25519 point
    // encodings the single constant signature `0x01 || 0x00*63` verifies over
    // ANY message. The producing repo has refused such keys at decode time
    // since issue #789 — but that gate is backend-only, and
    // `receiptSemanticErrors` is the one verifier function robotmoney-core
    // imports. Without the rule HERE, a verifier written to the published pin
    // with a stock ed25519 library accepts an entry that proves nothing about
    // its member, and every other invariant passes over it.
    expect(LOW_ORDER_ED25519_POINT_ENCODINGS).toHaveLength(7);

    const encode = (hex: string, signBit: number) => {
      const bytes = Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
      bytes[31] = ((bytes[31] as number) & 0x7f) | signBit;
      return { bytes, b64: btoa(String.fromCharCode(...bytes)) };
    };

    // Seven y-values x two settings of byte 31's sign bit = the fourteen
    // encodings, every one of them detected through BOTH entry points.
    let checked = 0;
    for (const hex of LOW_ORDER_ED25519_POINT_ENCODINGS) {
      for (const signBit of [0x00, 0x80]) {
        const { bytes, b64 } = encode(hex, signBit);
        expect(isLowOrderEd25519PublicKeyBytes(bytes)).toBe(true);
        expect(isLowOrderEd25519PublicKey(b64)).toBe(true);
        // Each one satisfies the SCHEMA's base64 pattern — which is exactly why
        // this has to be a semantic rule: the shape cannot express it.
        expect(new RegExp(schema.definitions.analyst_signature.properties.public_key.pattern).test(b64)).toBe(true);
        checked += 1;
      }
    }
    expect(checked).toBe(14);

    // AND THE VERIFIER ACTUALLY APPLIES IT, over the committed fixture — the
    // exact substitution that used to come back clean.
    expect(receiptSemanticErrors(valid, spec)).toEqual([]);
    const attacked = structuredClone(valid);
    attacked.analyst_signatures[0].public_key = encode(LOW_ORDER_ED25519_POINT_ENCODINGS[1]!, 0x00).b64;
    // Still schema-valid: the shape is untouched, only the point is bad.
    expect(validateReceipt(attacked, schema)).toEqual([]);
    expect(receiptSemanticErrors(attacked, spec).join(" ")).toContain("LOW-ORDER");

    // An honest key is NOT refused — the rule must not over-reject.
    expect(isLowOrderEd25519PublicKey(valid.analyst_signatures[0].public_key)).toBe(false);
    // Malformed input answers "not one of the fourteen", never "usable".
    expect(isLowOrderEd25519PublicKey("not base64!!")).toBe(false);
    expect(isLowOrderEd25519PublicKeyBytes(new Uint8Array(31))).toBe(false);

    // PUBLISHED, not merely implemented: core reads these two documents.
    const invariants = spec.verifier_invariants.join(" ");
    expect(invariants).toContain("LOW-ORDER");
    expect(invariants).toContain("ge25519_has_small_order");
    expect(schema.definitions.analyst_signature.properties.public_key.description).toContain("LOW-ORDER");

    // The two scope statements, so the list cannot be read as a self-contained
    // procedure: nothing binds the receipt to its signatures except the anchor.
    expect(invariants).toContain("SCOPE, NOT AN INVARIANT");
    expect(invariants).toContain("anchored");
    expect(spec.assembler_obligations.key_compromise_has_no_remedy).toContain("must not be published");
  });
});

// ── The bucket list is picked by the session's asOf (issue 1496) ─────────────
describe("bucket list by session asOf", () => {
  test("a session before the framework asOf gets agent_tokens, on or after it gets hard_assets", () => {
    expect(bucketOrderForAsOf("2026-10-29", "2026-10-30")).toBe(RECEIPT_CANONICAL_BUCKET_ORDER);
    expect(bucketOrderForAsOf("2026-10-30", "2026-10-30")).toBe(RECEIPT_HARD_ASSETS_BUCKET_ORDER);
    expect(RECEIPT_HARD_ASSETS_BUCKET_ORDER).toEqual(["conservative_defi_yield", "hard_assets", "protocol_tokens", "real_world_assets"]);
  });

  test("the published past receipt verifies unchanged under the old list, picked by its own session date", () => {
    const valid = readJson("consensus-receipt.valid.json");
    expect(receiptSessionAsOf(valid)).toBe("2026-08-26");
    expect(receiptSemanticErrors(valid, undefined, { frameworkAsOf: "2026-10-30" })).toEqual([]);
    // The same receipt read as a post-framework session is not canonical: the list never depends on another date.
    expect(receiptSemanticErrors(valid, undefined, { frameworkAsOf: "2026-08-01" })).toContain("weights: not in canonical bucket order");
  });
});
