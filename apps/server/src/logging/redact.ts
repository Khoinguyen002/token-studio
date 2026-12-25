const SENSITIVE_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-studio-token",
  "x-k-token",
  "cookie",
  "set-cookie",
  "tokenplanapikey",
  "apikey",
  "api_key",
  "anthropic_auth_token",
  "anthropic_api_key",
  "openai_api_key",
  "dashscope_api_key",
  "access_token",
  "refresh_token",
  "private_key",
  "keyringpassword",
  "keyring_password",
  "password",
  "sf_hub_token",
  "cf-access-client-secret",
  "sf_cf_client_secret",
]);

const SECRET_PATTERNS: Array<{ regex: RegExp; replace: (m: string) => string }> = [
  {
    regex: /(?<![A-Za-z0-9_-])(sk-studio-proxy-[A-Za-z0-9_-]{8,})/g,
    replace: (m) => `sk-studio-proxy-…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])(sk-sp-[A-Za-z0-9_-]{8,})/g,
    replace: (m) => `sk-sp-…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])((?:ts-(?:conv|sub|mcp|todo|widget|extmcp|skills)|(?:node|ext)-mcp)-[A-Za-z0-9_-]{16,})/g,
    replace: (m) => {
      const dash = m.lastIndexOf("-");
      const prefix = m.startsWith("ts-")
        ? m.slice(0, m.indexOf("-", 3) + 1)
        : m.slice(0, m.indexOf("-") + 5);
      return `${prefix || m.slice(0, Math.min(dash + 1, 8))}…${m.slice(-4)}`;
    },
  },
  {
    regex: /(?<![A-Za-z0-9_-])(sf_[A-Za-z0-9_-]{12,})/g,
    replace: (m) => `sf_…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])(sfn_[A-Za-z0-9_-]{12,})/g,
    replace: (m) => `sfn_…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])(sfj_[A-Za-z0-9_-]{12,})/g,
    replace: (m) => `sfj_…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])(sfw_[A-Za-z0-9_-]{12,})/g,
    replace: (m) => `sfw_…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])(knode_[A-Za-z0-9_-]{16,})/g,
    replace: (m) => `knode_…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])(knc_[A-Za-z0-9_-]{16,})/g,
    replace: (m) => `knc_…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])(sk-[A-Za-z0-9_-]{16,})/g,
    replace: (m) => `sk-…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])(LTAI[A-Za-z0-9]{12,})/g,
    replace: (m) => `LTAI…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])(AKIA[0-9A-Z]{16})/g,
    replace: (m) => `AKIA…${m.slice(-4)}`,
  },
  {
    regex: /(?<![A-Za-z0-9_-])(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
    replace: (m) => `${m.slice(0, 4)}…${m.slice(-4)}`,
  },
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => "[REDACTED_PRIVATE_KEY]",
  },
  {
    regex: /(https?:\/\/[^/\s:@]+):([^/\s@]+)@/g,
    replace: (m) => {
      const idx = m.indexOf("://");
      const colonIdx = m.indexOf(":", idx + 3);
      return `${m.slice(0, colonIdx)}:[REDACTED]@`;
    },
  },
];

export interface ExactSecretEntry {
  value: string;
  mask: string;
}

export interface RedactContext {
  getExactSecrets: () => ExactSecretEntry[];
}

export function maskSecretValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("Bearer ")) {
    const token = trimmed.slice(7).trim();
    return `Bearer ${maskSecretValue(token)}`;
  }
  if (trimmed.startsWith("sk-studio-proxy-") && trimmed.length > 20) {
    return `sk-studio-proxy-…${trimmed.slice(-4)}`;
  }
  if (trimmed.startsWith("sk-sp-") && trimmed.length > 10) {
    return `sk-sp-…${trimmed.slice(-4)}`;
  }
  if (trimmed.length <= 8) return "***";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

function redactStringWithSecrets(input: string, exactSecrets: readonly ExactSecretEntry[]): string {
  let out = input;

  for (const item of exactSecrets) {
    if (item.value && item.value.length >= 6 && out.includes(item.value)) {
      out = out.split(item.value).join(item.mask);
    }
  }

  for (const { regex, replace } of SECRET_PATTERNS) {
    out = out.replace(regex, replace);
  }
  return out;
}

export function redactString(input: string, ctx?: RedactContext): string {
  const exactSecrets = ctx ? ctx.getExactSecrets() : [];
  return redactStringWithSecrets(input, exactSecrets);
}

function redactValueInner<T>(
  value: T,
  exactSecrets: readonly ExactSecretEntry[],
  seen: WeakSet<object>,
): T {
  if (value === null || value === undefined) return value;

  if (typeof value === "string") {
    return redactStringWithSecrets(value, exactSecrets) as T;
  }

  if (typeof value !== "object") {
    return value;
  }

  if (seen.has(value as object)) {
    return "[Circular]" as T;
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => redactValueInner(item, exactSecrets, seen)) as T;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const lowerKey = k.toLowerCase();
    if (SENSITIVE_KEYS.has(lowerKey)) {
      out[k] = typeof v === "string" ? maskSecretValue(v) : "[REDACTED]";
    } else {
      out[k] = redactValueInner(v, exactSecrets, seen);
    }
  }
  return out as T;
}

/**
 * Recursive object-aware redactor.
 * Always clones and redacts structured JS values BEFORE JSON.stringify so escaping never breaks.
 * Resolves exact secrets once per root call to avoid repeating work on every string leaf.
 */
export function redactValue<T>(value: T, ctx?: RedactContext, seen = new WeakSet<object>()): T {
  const exactSecrets = ctx ? ctx.getExactSecrets() : [];
  return redactValueInner(value, exactSecrets, seen);
}
