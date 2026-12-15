class LosslessNumber {
    raw;
    constructor(raw) {
        this.raw = raw;
    }
}
const MAX_INT64 = 9223372036854775807n;
const ZERO_HASH = "0".repeat(64);
const HASH_INPUT_KEYS = [
    "actor",
    "createdAt",
    "eventType",
    "marketId",
    "payload",
    "previousHash",
    "sequence",
    "version",
].sort();
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isLosslessRecord(value) {
    return (value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        !(value instanceof LosslessNumber));
}
function parseLosslessJson(source) {
    let index = 0;
    function whitespace() {
        while (index < source.length &&
            (source[index] === " " ||
                source[index] === "\n" ||
                source[index] === "\r" ||
                source[index] === "\t")) {
            index += 1;
        }
    }
    function string() {
        const start = index;
        index += 1;
        while (index < source.length) {
            const character = source[index];
            if (character === "\\") {
                index += 2;
            }
            else if (character === '"') {
                index += 1;
                const parsed = JSON.parse(source.slice(start, index));
                if (typeof parsed !== "string") {
                    throw new Error("Invalid JSON string");
                }
                return parsed;
            }
            else {
                index += 1;
            }
        }
        throw new Error("Unterminated JSON string");
    }
    function value(depth) {
        if (depth > 128) {
            throw new Error("JSON nesting is too deep");
        }
        whitespace();
        const character = source[index];
        if (character === '"') {
            return string();
        }
        if (character === "{") {
            index += 1;
            whitespace();
            const result = Object.create(null);
            if (source[index] === "}") {
                index += 1;
                return result;
            }
            while (index < source.length) {
                whitespace();
                if (source[index] !== '"') {
                    throw new Error("Invalid JSON object key");
                }
                const key = string();
                if (Object.prototype.hasOwnProperty.call(result, key)) {
                    throw new Error("Duplicate JSON object key");
                }
                whitespace();
                if (source[index] !== ":") {
                    throw new Error("Missing JSON object colon");
                }
                index += 1;
                result[key] = value(depth + 1);
                whitespace();
                if (source[index] === "}") {
                    index += 1;
                    return result;
                }
                if (source[index] !== ",") {
                    throw new Error("Invalid JSON object separator");
                }
                index += 1;
            }
            throw new Error("Unterminated JSON object");
        }
        if (character === "[") {
            index += 1;
            whitespace();
            const result = [];
            if (source[index] === "]") {
                index += 1;
                return result;
            }
            while (index < source.length) {
                result.push(value(depth + 1));
                whitespace();
                if (source[index] === "]") {
                    index += 1;
                    return result;
                }
                if (source[index] !== ",") {
                    throw new Error("Invalid JSON array separator");
                }
                index += 1;
            }
            throw new Error("Unterminated JSON array");
        }
        if (source.startsWith("true", index)) {
            index += 4;
            return true;
        }
        if (source.startsWith("false", index)) {
            index += 5;
            return false;
        }
        if (source.startsWith("null", index)) {
            index += 4;
            return null;
        }
        const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(index));
        if (!match) {
            throw new Error("Invalid JSON value");
        }
        index += match[0].length;
        return new LosslessNumber(match[0]);
    }
    const parsed = value(0);
    whitespace();
    if (index !== source.length) {
        throw new Error("Unexpected content after JSON value");
    }
    return parsed;
}
function normalizedDecimal(raw) {
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
    if (!match) {
        return null;
    }
    const fraction = match[3] ?? "";
    let digits = `${match[2]}${fraction}`.replace(/^0+/, "") || "0";
    if (digits === "0") {
        return "0";
    }
    let exponent = Number(match[4] ?? "0") - fraction.length;
    if (!Number.isSafeInteger(exponent)) {
        return null;
    }
    while (digits.endsWith("0")) {
        digits = digits.slice(0, -1);
        exponent += 1;
    }
    return `${match[1]}${digits}e${exponent}`;
}
function losslessMatchesJson(value, displayed) {
    if (value instanceof LosslessNumber) {
        if (typeof displayed !== "number" || !Number.isFinite(displayed)) {
            return false;
        }
        return (Number(value.raw) === displayed &&
            normalizedDecimal(value.raw) === normalizedDecimal(displayed.toString()));
    }
    if (value === null || typeof value !== "object") {
        return value === displayed;
    }
    if (Array.isArray(value)) {
        return (Array.isArray(displayed) &&
            value.length === displayed.length &&
            value.every((item, index) => losslessMatchesJson(item, displayed[index])));
    }
    if (!isRecord(displayed)) {
        return false;
    }
    const keys = Object.keys(value).sort();
    const displayedKeys = Object.keys(displayed).sort();
    return (keys.length === displayedKeys.length &&
        keys.every((key, index) => key === displayedKeys[index] &&
            losslessMatchesJson(value[key], displayed[key])));
}
function sequenceValue(value) {
    if (value.length > 19 || !/^[1-9]\d*$/.test(value)) {
        return null;
    }
    const parsed = BigInt(value);
    return parsed <= MAX_INT64 ? parsed : null;
}
function fail(reason) {
    return { ok: false, reason };
}
export async function verifyPublicLogEntry(entry) {
    if (typeof entry.hashInput !== "string") {
        return fail("missing_hash_input");
    }
    let parsed;
    try {
        parsed = parseLosslessJson(entry.hashInput);
    }
    catch {
        return fail("invalid_hash_input");
    }
    if (!isLosslessRecord(parsed)) {
        return fail("invalid_hash_input");
    }
    const keys = Object.keys(parsed).sort();
    if (keys.length !== HASH_INPUT_KEYS.length ||
        keys.some((key, index) => key !== HASH_INPUT_KEYS[index])) {
        return fail("invalid_hash_input_fields");
    }
    if (!(parsed.version instanceof LosslessNumber) || parsed.version.raw !== "1") {
        return fail("version_mismatch");
    }
    if (parsed.marketId !== entry.market_id) {
        return fail("market_mismatch");
    }
    const entrySequence = sequenceValue(entry.sequence);
    if (!entrySequence ||
        !(parsed.sequence instanceof LosslessNumber) ||
        !/^(?:0|[1-9]\d*)$/.test(parsed.sequence.raw) ||
        BigInt(parsed.sequence.raw) !== entrySequence) {
        return fail("sequence_mismatch");
    }
    if (parsed.eventType !== entry.event_type) {
        return fail("event_mismatch");
    }
    const expectedActor = entry.actor_kind === "participant"
        ? { kind: "participant", label: "market participant" }
        : { kind: entry.actor_kind, id: entry.actor_id, role: entry.actor_role };
    if ((entry.actor_kind === "participant" &&
        (entry.actor_id !== null || entry.actor_role !== null)) ||
        !losslessMatchesJson(parsed.actor, expectedActor)) {
        return fail("actor_mismatch");
    }
    if (!losslessMatchesJson(parsed.payload, entry.payload)) {
        return fail("payload_mismatch");
    }
    if (parsed.previousHash !== entry.previous_hash) {
        return fail("previous_hash_mismatch");
    }
    if (parsed.createdAt !== entry.created_at) {
        return fail("created_at_mismatch");
    }
    if (!/^[0-9a-f]{64}$/.test(entry.entry_hash)) {
        return fail("invalid_entry_hash");
    }
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
        return fail("crypto_unavailable");
    }
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(entry.hashInput));
    const actualHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return actualHash === entry.entry_hash
        ? { ok: true, reason: null }
        : fail("hash_mismatch");
}
function chainFailure(entriesChecked, sequence, reason) {
    return { ok: false, entriesChecked, firstBrokenSequence: sequence, reason };
}
export async function verifyPublicLogChain(entries, options = {}) {
    let expectedSequence = 1n;
    let expectedPreviousHash = ZERO_HASH;
    if (options.previous) {
        const previousSequence = sequenceValue(options.previous.sequence);
        if (!previousSequence ||
            !/^[0-9a-f]{64}$/.test(options.previous.hash) ||
            previousSequence === MAX_INT64) {
            return chainFailure(0, null, "invalid_chain_cursor");
        }
        expectedSequence = previousSequence + 1n;
        expectedPreviousHash = options.previous.hash;
    }
    let last;
    for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const currentSequence = sequenceValue(entry.sequence);
        if (!currentSequence || currentSequence !== expectedSequence) {
            return chainFailure(index + 1, entry.sequence, "sequence_gap");
        }
        if (entry.previous_hash !== expectedPreviousHash) {
            return chainFailure(index + 1, entry.sequence, "previous_hash_mismatch");
        }
        const result = await verifyPublicLogEntry(entry);
        if (!result.ok) {
            return chainFailure(index + 1, entry.sequence, result.reason ?? "entry_invalid");
        }
        expectedPreviousHash = entry.entry_hash;
        expectedSequence = currentSequence + 1n;
        last = entry;
    }
    if (options.expectedHead) {
        const expectedHeadSequence = sequenceValue(options.expectedHead.sequence);
        if (!expectedHeadSequence ||
            !/^[0-9a-f]{64}$/.test(options.expectedHead.hash) ||
            !last ||
            last.sequence !== options.expectedHead.sequence ||
            last.entry_hash !== options.expectedHead.hash) {
            return chainFailure(entries.length, last?.sequence ?? null, "chain_head_mismatch");
        }
    }
    return {
        ok: true,
        entriesChecked: entries.length,
        firstBrokenSequence: null,
        reason: null,
    };
}
