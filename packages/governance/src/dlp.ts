import type { DataClass } from "@aigov/schemas";

export type DlpAction = "allow" | "redact" | "local_only" | "block";

export interface DlpFinding {
  category:
    | "secret"
    | "aadhaar"
    | "pan"
    | "ifsc"
    | "upi_vpa"
    | "in_mobile"
    | "card_number"
    | "email";
  action: Exclude<DlpAction, "allow">;
  data_class: DataClass;
  start: number;
  end: number;
  replacement: string;
}

export interface DlpScanResult {
  highest_action: DlpAction;
  data_class: DataClass;
  findings: DlpFinding[];
  redacted_text: string;
}

// Verhoeff tables for Aadhaar checksum validation
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function isValidVerhoeff(digits: string): boolean {
  if (!/^\d{12}$/.test(digits) || digits.startsWith("0") || digits.startsWith("1")) {
    return false;
  }
  let c = 0;
  const len = digits.length;
  for (let i = 0; i < len; i++) {
    const digit = Number(digits[len - 1 - i]);
    c = VERHOEFF_D[c]![VERHOEFF_P[i % 8]![digit]!]!;
  }
  return c === 0;
}

export function isValidLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const ACTION_RANK: Record<DlpAction, number> = {
  allow: 0,
  redact: 1,
  local_only: 2,
  block: 3,
};

const DATA_CLASS_RANK: Record<DataClass, number> = {
  public: 0,
  internal: 1,
  personal: 2,
  confidential: 3,
  financial: 4,
  restricted: 5,
};

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];

/**
 * Scan text for secrets, personal data, and India-specific financial/identity
 * identifiers, returning findings and a redacted safe representation.
 */
export function scanText(text: string): DlpScanResult {
  const findings: DlpFinding[] = [];

  const addFinding = (f: DlpFinding) => {
    findings.push(f);
  };

  for (const regex of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    for (const match of text.matchAll(regex)) {
      addFinding({
        category: "secret",
        action: "block",
        data_class: "restricted",
        start: match.index,
        end: match.index + match[0].length,
        replacement: "[REDACTED_SECRET]",
      });
    }
  }

  // PAN: 5 letters, 4 digits, 1 letter
  for (const match of text.matchAll(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/g)) {
    addFinding({
      category: "pan",
      action: "local_only",
      data_class: "financial",
      start: match.index,
      end: match.index + match[0].length,
      replacement: "[REDACTED_PAN]",
    });
  }

  // IFSC: 4 letters, '0', 6 alphanumeric
  for (const match of text.matchAll(/\b[A-Z]{4}0[A-Z0-9]{6}\b/g)) {
    addFinding({
      category: "ifsc",
      action: "local_only",
      data_class: "financial",
      start: match.index,
      end: match.index + match[0].length,
      replacement: "[REDACTED_IFSC]",
    });
  }

  // Aadhaar: 12 digits (with optional spaces/dashes) passing Verhoeff checksum
  for (const match of text.matchAll(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g)) {
    const digits = match[0].replace(/[\s-]/g, "");
    if (isValidVerhoeff(digits)) {
      addFinding({
        category: "aadhaar",
        action: "local_only",
        data_class: "restricted",
        start: match.index,
        end: match.index + match[0].length,
        replacement: "[REDACTED_AADHAAR]",
      });
    }
  }

  // Payment cards: 13–19 digits (with optional spaces/dashes) passing Luhn
  for (const match of text.matchAll(/\b(?:\d[ -]*?){13,19}\b/g)) {
    const digits = match[0].replace(/[ -]/g, "");
    if (isValidLuhn(digits)) {
      addFinding({
        category: "card_number",
        action: "local_only",
        data_class: "financial",
        start: match.index,
        end: match.index + match[0].length,
        replacement: "[REDACTED_CARD]",
      });
    }
  }

  // Indian mobile numbers (+91 or 10 digits starting with 6-9)
  for (const match of text.matchAll(/(?:\+91[\s-]?)?\b[6-9]\d{9}\b/g)) {
    addFinding({
      category: "in_mobile",
      action: "redact",
      data_class: "personal",
      start: match.index,
      end: match.index + match[0].length,
      replacement: "[REDACTED_PHONE]",
    });
  }

  // Email vs UPI VPA
  for (const match of text.matchAll(/\b[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]+\b/g)) {
    const val = match[0];
    if (val.includes(".")) {
      addFinding({
        category: "email",
        action: "redact",
        data_class: "personal",
        start: match.index,
        end: match.index + val.length,
        replacement: "[REDACTED_EMAIL]",
      });
    } else {
      addFinding({
        category: "upi_vpa",
        action: "local_only",
        data_class: "financial",
        start: match.index,
        end: match.index + val.length,
        replacement: "[REDACTED_UPI]",
      });
    }
  }

  // Sort findings and build redacted text without overlapping ranges
  findings.sort((a, b) => a.start - b.start || b.end - a.end);
  const nonOverlapping: DlpFinding[] = [];
  let cursor = 0;
  let redacted = "";
  for (const f of findings) {
    if (f.start < cursor) continue;
    redacted += text.slice(cursor, f.start) + f.replacement;
    cursor = f.end;
    nonOverlapping.push(f);
  }
  redacted += text.slice(cursor);

  let highestAction: DlpAction = "allow";
  let highestClass: DataClass = "internal";
  for (const f of nonOverlapping) {
    if (ACTION_RANK[f.action] > ACTION_RANK[highestAction]) {
      highestAction = f.action;
    }
    if (DATA_CLASS_RANK[f.data_class] > DATA_CLASS_RANK[highestClass]) {
      highestClass = f.data_class;
    }
  }

  return {
    highest_action: highestAction,
    data_class: highestClass,
    findings: nonOverlapping,
    redacted_text: redacted,
  };
}
