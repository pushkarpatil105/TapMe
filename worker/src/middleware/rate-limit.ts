
import type { AppEnv } from "../types";

async function hashKey(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function checkLoginRateLimit(
  request: Request,
  env: AppEnv,
  username: string,
): Promise<boolean> {
  const ipAddress =
    request.headers.get("CF-Connecting-IP") || "unknown-ip";

  const normalizedUsername = username.trim().toLowerCase();

  const accountKey = await hashKey(
    `${ipAddress}:${normalizedUsername}`,
  );

  const [ipResult, accountResult] = await Promise.all([
    env.AUTH_IP_LIMITER.limit({
      key: `login-ip:${ipAddress}`,
    }),
    env.AUTH_ACCOUNT_LIMITER.limit({
      key: `login-account:${accountKey}`,
    }),
  ]);

  return ipResult.success && accountResult.success;
}

export const REVIEW_BROWSER_COOKIE_NAME = "tapme_review_bid";
const REVIEW_BROWSER_ID_REGEX = /^[A-Za-z0-9_-]{16,64}$/;
const REVIEW_BROWSER_COOKIE_MAX_AGE_SECONDS = 2592000;

export function isValidReviewBrowserId(value: string): boolean {
  return REVIEW_BROWSER_ID_REGEX.test(value);
}

export function generateReviewBrowserId(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);

  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function createReviewBrowserCookie(
  browserId: string,
  request: Request,
): string {
  const isHttps = new URL(request.url).protocol === "https:";
  const secureFlag = isHttps ? "; Secure" : "";
  return `${REVIEW_BROWSER_COOKIE_NAME}=${browserId}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${REVIEW_BROWSER_COOKIE_MAX_AGE_SECONDS}${secureFlag}`;
}

async function runFailOpenLimit(
  limiterName: string,
  check: () => Promise<{ success: boolean }>,
): Promise<boolean> {
  try {
    const result = await check();
    return result.success;
  } catch {
    console.warn(`${limiterName} check failed; failing open.`);
    return true;
  }
}

export async function checkPublicReviewClientLimits(
  request: Request,
  env: AppEnv,
  browserId: string | null,
): Promise<{ allowed: boolean }> {
  const checks: Promise<boolean>[] = [];

  if (browserId !== null) {
    checks.push(
      (async () => {
        const hashedBrowserId = await hashKey(browserId);
        return runFailOpenLimit("PUBLIC_REVIEW_BROWSER_LIMITER", () =>
          env.PUBLIC_REVIEW_BROWSER_LIMITER.limit({
            key: `review-browser:${hashedBrowserId}`,
          }),
        );
      })(),
    );
  }

  const cfConnectingIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfConnectingIp) {
    checks.push(
      (async () => {
        const hashedIp = await hashKey(cfConnectingIp);
        return runFailOpenLimit("PUBLIC_REVIEW_IP_LIMITER", () =>
          env.PUBLIC_REVIEW_IP_LIMITER.limit({
            key: `review-ip:${hashedIp}`,
          }),
        );
      })(),
    );
  }

  if (checks.length === 0) {
    return { allowed: true };
  }

  const results = await Promise.all(checks);
  return { allowed: results.every(Boolean) };
}

export async function checkPublicReviewCardLimit(
  env: AppEnv,
  publicToken: string,
): Promise<{ allowed: boolean }> {
  const hashedToken = await hashKey(publicToken);
  const allowed = await runFailOpenLimit("PUBLIC_REVIEW_CARD_LIMITER", () =>
    env.PUBLIC_REVIEW_CARD_LIMITER.limit({
      key: `review-card:${hashedToken}`,
    }),
  );
  return { allowed };
}
