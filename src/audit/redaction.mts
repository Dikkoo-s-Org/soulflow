const credentialLabel = /(?:password|passphrase|api[_\s-]?key|private[_\s-]?key|secret|credentials?|authorization|(?:access|refresh|api|github|auth|bearer)[_\s-]?token|密码|口令|密钥|私钥|令牌|验证码)/i;
export const credentialField = (value: string) => /^(?:token|pin)$/i.test(value) || credentialLabel.test(value);
const credentialAssignment = new RegExp(
  String.raw`((?<![\w-])(?:[\w-]*(?:${credentialLabel.source}|token)|pin)["']?\s*[:=：]\s*)`
    + String.raw`(?:(?:Bearer|Basic)[ \t]+)?(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s,;，；]+)`,
  "gi",
);

export function scrubAuditText(text: string) {
  return text
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, "[已隐藏私钥]")
    .replace(credentialAssignment, "$1[已隐藏凭据]")
    .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_[\w-]{16,}|github_pat_[\w-]{16,})\b/g, "[已隐藏凭据]")
    .replace(/\b(Bearer\s+)[\w.+/=~-]{8,}/gi, "$1[已隐藏凭据]");
}

export function auditDecisionAnswers(
  questions: readonly { id: string; title: string; prompt: string }[], answers: Record<string, string>,
) {
  return Object.fromEntries(questions.map(question => [
    question.id, credentialField(question.id) || credentialLabel.test(`${question.title} ${question.prompt}`) ? "[已隐藏凭据]" : answers[question.id],
  ]));
}
