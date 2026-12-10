const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "github_token", regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g },
  { name: "anthropic_key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "openai_key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: "jwt", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { name: "private_key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { name: "db_url", regex: /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis):\/\/[^\s"'`]+/gi },
  {
    name: "kv_secret",
    regex:
      /(?<=\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|token|pin|otp|passcode)\s*(?:is|:|=)\s*["']?)[^\s"',;]{4,}(?=["']?)/gi,
  },
];

export interface MaskResult {
  masked: string;
  count: number;
  placeholders: Map<string, string>;
}

function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export function maskSecrets(input: string, extraPatterns: RegExp[] = []): MaskResult {
  const placeholders = new Map<string, string>();
  const valueToToken = new Map<string, string>();
  let counter = 0;
  let output = input;

  const replaceSecret = (match: string): string => {
    if (match.startsWith("«SECRET_")) return match;
    const existing = valueToToken.get(match);
    if (existing) return existing;
    counter++;
    const token = `«SECRET_${counter}»`;
    valueToToken.set(match, token);
    placeholders.set(token, match);
    return token;
  };

  for (const { regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    output = output.replace(regex, (m) => replaceSecret(m));
  }

  for (const re of extraPatterns) {
    re.lastIndex = 0;
    output = output.replace(re, (m) => replaceSecret(m));
  }

  // High-entropy token detection for 32+ char alphanumeric/symbol tokens
  output = output.replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, (word) => {
    if (word.startsWith("«SECRET_")) return word;
    if (shannonEntropy(word) >= 4.2 && /[A-Za-z]/.test(word) && /[0-9]/.test(word)) {
      return replaceSecret(word);
    }
    return word;
  });

  return { masked: output, count: counter, placeholders };
}

export function unmaskSecrets(text: string, placeholders: Map<string, string>): string {
  let out = text;
  for (const [token, secret] of placeholders.entries()) {
    out = out.split(token).join(secret);
  }
  return out;
}

export function removeSecrets(
  input: string,
  extraPatterns: RegExp[] = []
): { cleaned: string; count: number } {
  const { masked, count } = maskSecrets(input, extraPatterns);
  if (count === 0) return { cleaned: input, count: 0 };
  const cleaned = masked
    .replace(/«SECRET_\d+»/g, "[REMOVED]")
    .replace(/\s{2,}/g, " ")
    .trim();
  return { cleaned, count };
}

export function isExcludedSecretFile(filePath: string): boolean {
  const base = filePath.split("/").pop() ?? "";
  return (
    base === ".env" ||
    base.startsWith(".env.") ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12")
  );
}
