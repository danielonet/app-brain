/**
 * Removes things that look like credentials from text before it is sent to an LLM. Files that are secrets
 * by name (.env, keys) are never read at all; this catches the ones that slip into ordinary source.
 * It is a safety net with known gaps, not a guarantee: it lowers the odds, it does not remove the need
 * to choose a model and provider you trust with your code.
 */
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]"],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}/g, "[REDACTED API KEY]"],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, "[REDACTED API KEY]"], // OpenAI, including sk-proj-… and sk-svcacct-… (they contain - and _)
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, "[REDACTED API KEY]"], // Stripe secret and restricted keys
  [/\bnpm_[A-Za-z0-9]{36}\b/g, "[REDACTED NPM TOKEN]"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, "[REDACTED GITLAB TOKEN]"],
  [/\bhf_[A-Za-z0-9]{30,}/g, "[REDACTED HUGGING FACE TOKEN]"],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, "[REDACTED SENDGRID KEY]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g, "[REDACTED GITHUB TOKEN]"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/g, "[REDACTED GITHUB TOKEN]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED AWS KEY ID]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED GOOGLE KEY]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED SLACK TOKEN]"],
  [/\b(?:eyJ[A-Za-z0-9_-]{10,})\.(?:eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g, "[REDACTED JWT]"],
  // user:password@ in a URL
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+):[^\s@/]+@/gi, "$1:[REDACTED]@"],
  // An Authorization header's credential. It needs a digit, so prose like "Basic configuration-options" is left alone.
  [/\b(Bearer|Basic)(\s+)(?=[A-Za-z0-9._~+\/=-]*\d)[A-Za-z0-9._~+\/-]{16,}=*/g, "$1$2[REDACTED]"],
  // password = "..." / secret: '...' / api_key = "..." with a literal value of 8+ characters. A name may carry a prefix (DB_PASSWORD,
  // aws_secret_access_key) but not a suffix, so a constant like SECRET_KEY_NAME = 'JWT_SECRET' is left alone.
  [/\b([A-Za-z0-9_]*(?:pass(?:word|wd)?|pwd|secret(?:[_-]?access)?(?:[_-]?key)?|api[_-]?key|access[_-]?key|private[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)["']?\s*[:=]\s*)(["'])[^"'\s]{8,}\2/gi, "$1$2[REDACTED]$2"],
  // token = "..." / auth: '...': too common a word to redact on its own, so the value must be long and contain a digit.
  [/\b([A-Za-z0-9_]*(?:token|auth)["']?\s*[:=]\s*)(["'])(?=[^"'\s]*\d)[^"'\s]{12,}\2/gi, "$1$2[REDACTED]$2"],
  // export DB_PASSWORD=abcd1234efgh: an unquoted value in a shell or Makefile line, again only when it has a digit and looks like a token.
  [/\b([A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY)[ \t]*=[ \t]*)(?=[A-Za-z0-9_+\/=-]*\d)[A-Za-z0-9_+\/=-]{8,}(?=\s|$)/g, "$1[REDACTED]"],
];

export function redactSecrets(text: string): { text: string; redactions: number } {
  let count = 0;
  let out = text;
  for (const [re, replacement] of PATTERNS) {
    out = out.replace(re, (...args) => {
      count++;
      return replacement.replace(/\$(\d)/g, (_, i) => String(args[Number(i)] ?? ""));
    });
  }
  return { text: out, redactions: count };
}
