import fs from "node:fs";
import path from "node:path";
import type { AwsomConfig } from "@awsom/core";

/** Shape of `~/.gemini/antigravity-cli/antigravity-oauth-token` (written by `agy login`). */
export interface AgyOAuthTokenFile {
  token: {
    access_token?: string;
    token_type?: string;
    refresh_token?: string;
    /** RFC3339 timestamp, e.g. 2026-12-06T19:55:00.123Z */
    expiry?: string;
    expires_in?: number;
  };
  auth_method?: string;
  id_token_email?: string;
}

/** Refresh response from `https://oauth2.googleapis.com/token`. */
export interface OAuthRefreshResponse {
  access_token: string;
  expires_in: number;
  token_type?: string;
  scope?: string;
}

export type FetchLike = typeof fetch;

export interface AntigravityAuthOptions {
  config: AwsomConfig;
  /** Injectable fetch for unit tests (defaults to global fetch). */
  fetchImpl?: FetchLike;
  /** Disable writing refreshed tokens back to the token file (tests). */
  persistRefresh?: boolean;
}

export class AntigravityAuthError extends Error {
  readonly code: "no_token_file" | "no_refresh_token" | "invalid_grant" | "refresh_failed";

  constructor(code: AntigravityAuthError["code"], message: string) {
    super(message);
    this.name = "AntigravityAuthError";
    this.code = code;
  }
}

const EXPIRY_MARGIN_MS = 5 * 60 * 1000; // Refresh before server-side expiry.

/**
 * Manages the Antigravity CLI's Google OAuth credential: loads
 * `antigravity-oauth-token`, refreshes the access token shortly before
 * expiry (singleflight), and atomically writes the refreshed token back so
 * the `agy` CLI and the harness share one credential.
 */
export class AntigravityAuth {
  private readonly config: AwsomConfig;
  private readonly fetchImpl: FetchLike;
  private readonly persistRefresh: boolean;

  private cached: { accessToken: string; expiresAtMs: number } | null = null;
  private refreshInFlight: Promise<string> | null = null;

  constructor(options: AntigravityAuthOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.persistRefresh = options.persistRefresh ?? true;
  }

  get tokenFilePath(): string {
    return this.config.architect.tokenFile;
  }

  /** Reads and validates the on-disk credential without refreshing. */
  readTokenFile(): AgyOAuthTokenFile {
    const filePath = this.tokenFilePath;
    if (!fs.existsSync(filePath)) {
      throw new AntigravityAuthError(
        "no_token_file",
        `Antigravity token file not found at ${filePath}. Run \`agy login\` first (or set architect.tokenFile).`
      );
    }
    let parsed: AgyOAuthTokenFile;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as AgyOAuthTokenFile;
    } catch (err) {
      throw new AntigravityAuthError(
        "no_token_file",
        `Failed to parse Antigravity token file ${filePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed.token || typeof parsed.token.refresh_token !== "string" || !parsed.token.refresh_token) {
      throw new AntigravityAuthError(
        "no_refresh_token",
        `Antigravity token file ${filePath} has no refresh_token. Re-run \`agy login\`.`
      );
    }
    return parsed;
  }

  /** Signed-in account email, when the token file carries one. */
  getAccountEmail(): string | undefined {
    try {
      return this.readTokenFile().id_token_email;
    } catch {
      return undefined;
    }
  }

  private static expiryToMs(expiry: string | undefined, fallbackMs: number): number {
    if (!expiry) return fallbackMs;
    const t = Date.parse(expiry);
    return Number.isNaN(t) ? fallbackMs : t;
  }

  /**
   * Returns a valid access token, refreshing via the Google OAuth endpoint
   * when missing or within the expiry margin. Concurrent callers share one
   * refresh (singleflight).
   */
  async getAccessToken(): Promise<string> {
    if (this.cached && this.cached.expiresAtMs - EXPIRY_MARGIN_MS > Date.now()) {
      return this.cached.accessToken;
    }

    const file = this.readTokenFile();
    const expiresAtMs = AntigravityAuth.expiryToMs(file.token.expiry, 0);
    if (
      file.token.access_token &&
      expiresAtMs - EXPIRY_MARGIN_MS > Date.now() &&
      this.cached?.accessToken !== file.token.access_token
    ) {
      this.cached = { accessToken: file.token.access_token, expiresAtMs };
      return file.token.access_token;
    }

    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.refresh(file).finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private async refresh(file: AgyOAuthTokenFile): Promise<string> {
    const a = this.config.architect;
    if (!a.oauthClientId || !a.oauthClientSecret) {
      throw new AntigravityAuthError(
        "refresh_failed",
        "Antigravity OAuth client is not configured. Set architect.oauthClientId and architect.oauthClientSecret in local config, or AWSOM_AGY_OAUTH_CLIENT_ID/AWSOM_AGY_OAUTH_CLIENT_SECRET."
      );
    }
    let body: OAuthRefreshResponse;
    try {
      const res = await this.fetchImpl(a.oauthTokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: a.oauthClientId,
          client_secret: a.oauthClientSecret,
          refresh_token: file.token.refresh_token!,
          grant_type: "refresh_token",
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        if (res.status === 400 || res.status === 401) {
          if (/invalid_grant/.test(text)) {
            throw new AntigravityAuthError(
              "invalid_grant",
              "Antigravity credential was revoked or expired (invalid_grant). Re-run `agy login`."
            );
          }
          throw new AntigravityAuthError(
            "refresh_failed",
            `Token refresh failed (HTTP ${res.status}): ${text.slice(0, 200)}`
          );
        }
        throw new AntigravityAuthError("refresh_failed", `Token refresh failed (HTTP ${res.status})`);
      }
      body = (await res.json()) as OAuthRefreshResponse;
    } catch (err) {
      if (err instanceof AntigravityAuthError) throw err;
      throw new AntigravityAuthError(
        "refresh_failed",
        `Token refresh request failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const accessToken = body.access_token;
    const expiresAtMs = Date.now() + (body.expires_in ?? 3599) * 1000;
    this.cached = { accessToken, expiresAtMs };

    if (this.persistRefresh) {
      this.writeTokenFile({
        ...file,
        token: {
          ...file.token,
          access_token: accessToken,
          token_type: body.token_type ?? file.token.token_type ?? "Bearer",
          expiry: new Date(expiresAtMs).toISOString(),
          expires_in: body.expires_in ?? file.token.expires_in,
        },
      });
    }
    return accessToken;
  }

  /**
   * Atomic compare-and-write: preserves `auth_method` / `id_token_email` and
   * any fields concurrently changed by the `agy` CLI. The `agy` binary detects
   * external token updates ("Stored token metadata changed externally") so
   * sharing this file is safe.
   */
  private writeTokenFile(next: AgyOAuthTokenFile): void {
    const filePath = this.tokenFilePath;
    const tmpPath = path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`
    );
    try {
      // If agy rotated the refresh token while our refresh was in flight,
      // discard this write entirely. If it merely refreshed the access token,
      // keep whichever expiry is newer.
      let merged = next;
      try {
        const current = JSON.parse(fs.readFileSync(filePath, "utf8")) as AgyOAuthTokenFile;
        if (current.token?.refresh_token !== next.token.refresh_token) return;
        const currentExpiry = AntigravityAuth.expiryToMs(current.token?.expiry, 0);
        if (current.token?.access_token && currentExpiry > AntigravityAuth.expiryToMs(next.token.expiry, 0)) {
          return;
        }
        merged = {
          ...next,
          ...current,
          token: {
            ...next.token,
            ...current.token,
            access_token: next.token.access_token,
            token_type: next.token.token_type,
            expiry: next.token.expiry,
            expires_in: next.token.expires_in,
          },
        };
      } catch {
        // Original file disappeared or was replaced with an unreadable value;
        // the refreshed credential is still the best value to persist.
      }
      fs.writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmpPath, filePath);
    } catch {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
    }
  }

  /** Forces the next getAccessToken() to re-read + refresh (e.g. after 401 upstream). */
  invalidate(): void {
    this.cached = null;
  }
}
