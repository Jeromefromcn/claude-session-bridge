const BEARER_RE = /\b(Bearer\s+)([^\s"']+)/gi;
const URL_USERINFO_RE = /(:\/\/[^:\s/@]*:)([^@\s/]+)(@)/g;
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const ENV_SECRET_RE = /\b([A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s"']+)/gi;

export function redactSecrets(text) {
  return String(text ?? '')
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(URL_USERINFO_RE, '$1[REDACTED]$3')
    .replace(SK_TOKEN_RE, '[REDACTED]')
    .replace(ENV_SECRET_RE, '$1=[REDACTED]');
}
