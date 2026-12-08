/** Redact known sensitive patterns in a log line. Avoid logging raw request objects. */
export function sanitizeLogLine(line) {
  if (typeof line !== 'string') throw new TypeError('Expected a log line')
  return line
    .replace(/(["']?(?:initData|tgWebAppData|init_data)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,}]+)/gi, '$1[redacted-init-data]')
    .replace(/\b[a-z_]+=[^&\s"'<>]*(?:&[a-z_]+=[^&\s"'<>]*)+/gi, query =>
      /(?:^|&)(?:hash|signature)=/.test(query) && /(?:^|&)(?:query_id|user|auth_date|chat_instance)=/.test(query)
        ? '[redacted-init-data]' : query)
    .replace(/\b(?:bot)?\d{5,16}:[A-Za-z0-9_-]{20,}/gi, '[redacted-bot-token]')
    .replace(/\bapp\d+:[A-Za-z0-9_-]{8,}/gi, '[redacted-cli-token]')
    .replace(/[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '[redacted-email]')
    .replace(/(\bphone(?:_number)?\s*[:=]\s*)\d{7,15}\b/gi, '$1[redacted-phone]')
    .replace(/(?:\+\d{1,3}[ .-]?(?:\(\d{2,4}\)|\d)[\d .()-]{6,20}\d|\(\d{3}\)[ .-]?\d{3}[ .-]\d{4}|\b\d{3}[ .-]\d{3}[ .-]\d{4}\b)/g, match =>
      match.replace(/\D/g, '').length <= 15 ? '[redacted-phone]' : match)
}
