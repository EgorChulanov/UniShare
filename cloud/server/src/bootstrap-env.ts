// Optional configuration delivered through Yandex Cloud instance metadata
// (attribute "unishare-env", KEY=VALUE lines). Lets operators change settings
// such as RAWG_API_KEY without shell access to the VM. Must not import config.

const METADATA_URL = "http://169.254.169.254/computeMetadata/v1/instance/attributes/unishare-env";

/**
 * Settings the metadata channel may never change. They decide how far the server trusts
 * everything else (production checks, the development login, which database it talks to,
 * the key behind sessions and signed media links), or they steer the Node process itself.
 * These come only from the VM's own .env / compose file.
 */
const LOCAL_ONLY = new Set([
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "DEV_AUTH",
  "SESSION_SECRET",
  "DATABASE_URL",
  "DATABASE_SSL",
  "POSTGRES_PASSWORD",
  "PORT",
  "HOST",
  "REMOTE_ENV",
  "WEB_DIST_DIR",
  "MIGRATIONS_DIR",
  "STORAGE_LOCAL_DIR",
  "BACKUPS_DIR",
  "PATH",
  "HOME",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
]);

/** True when a metadata line may set this variable. */
export function remoteEnvAllowed(key: string): boolean {
  return !LOCAL_ONLY.has(key) && !key.startsWith("NODE_") && !key.startsWith("LD_") && !key.startsWith("npm_");
}

export function parseEnvLines(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    values[key] = value;
  }
  return values;
}

export async function loadRemoteEnv(timeoutMs = 800): Promise<string[]> {
  if (process.env.REMOTE_ENV === "0") return [];
  try {
    const response = await fetch(METADATA_URL, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return [];
    const values = parseEnvLines(await response.text());
    const keys: string[] = [];
    const refused: string[] = [];
    for (const [key, value] of Object.entries(values)) {
      if (!remoteEnvAllowed(key)) {
        refused.push(key);
        continue;
      }
      process.env[key] = value;
      keys.push(key);
    }
    if (keys.length) console.log(`remote env applied: ${keys.join(", ")}`);
    if (refused.length) console.warn(`remote env refused (set these in .env on the server): ${refused.join(", ")}`);
    return keys;
  } catch {
    return [];
  }
}
