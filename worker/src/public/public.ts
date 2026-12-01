import type { AppEnv, QrType } from "../types";
import { successResponse, errorResponse } from "../utils/responses";
import { telemetry } from "../diagnostics/telemetry";
import { normalizeAndValidateEmailDestination, CONSERVATIVE_EMAIL_REGEX } from "../cards/cards";

export interface PublicLink {
  id: string;
  platform: string;
  label: string;
  destination_url: string;
  display_order: number;
}

export interface PublicCardResult {
  cardNumber: number;
  businessName: string;
  status: "active" | "inactive" | "archived";
  qrType: QrType;
  configuredAt: string | null;
  enabledLinks: PublicLink[];
}

/**
 * Validates the public token format.
 * TapMe public tokens are base64url-encoded strings (typically 24 chars).
 * We enforce 16 to 64 characters of [A-Za-z0-9_-] with no special characters.
 */
export function isValidPublicToken(token: unknown): token is string {
  if (typeof token !== "string") return false;
  const trimmed = token.trim();
  return /^[A-Za-z0-9_-]{16,64}$/.test(trimmed);
}

/**
 * Escapes HTML characters to prevent XSS in customer HTML rendering.
 */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Sanitizes and validates a URL for use in href attributes.
 */
export function sanitizeHref(urlStr: string): string {
  if (typeof urlStr !== "string") return "#";
  const trimmed = urlStr.trim();
  if (!trimmed || /[\r\n]|%0d|%0a/i.test(trimmed)) return "#";

  if (trimmed.toLowerCase().startsWith("mailto:") || CONSERVATIVE_EMAIL_REGEX.test(trimmed)) {
    const emailRes = normalizeAndValidateEmailDestination(trimmed);
    if (emailRes.valid) {
      return escapeHtml(emailRes.destinationUrl);
    }
    return "#";
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return escapeHtml(urlStr);
    }
  } catch {
    // invalid URL
  }
  return "#";
}

/**
 * Normalizes and validates an email destination, returning the clean email address
 * without the `mailto:` prefix, or an empty string if invalid.
 */
export function getEmailDisplayAddress(rawUrl: string): string {
  const emailRes = normalizeAndValidateEmailDestination(rawUrl);
  if (!emailRes.valid) return "";
  return emailRes.destinationUrl.replace(/^mailto:/i, "");
}

const COPY_EMAIL_CSS = `
    .link-card-email {
      cursor: default;
    }
    .link-card-email:hover {
      transform: none;
    }
    .email-address-text {
      user-select: all;
      -webkit-user-select: all;
      word-break: break-all;
      color: #fbbf24;
    }
    .copy-email-btn {
      appearance: none;
      border: 1px solid rgba(245, 158, 11, 0.45);
      background: rgba(245, 158, 11, 0.16);
      color: #fde68a;
      font-family: inherit;
      font-size: 13px;
      font-weight: 600;
      padding: 10px 14px;
      min-height: 44px;
      border-radius: 10px;
      cursor: pointer;
      flex-shrink: 0;
      transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
    }
    .copy-email-btn:hover {
      background: rgba(245, 158, 11, 0.28);
      border-color: rgba(245, 158, 11, 0.7);
      color: #ffffff;
    }
    .copy-email-btn[data-copy-state="copied"] {
      background: rgba(16, 185, 129, 0.2);
      border-color: rgba(16, 185, 129, 0.55);
      color: #6ee7b7;
    }
    .copy-email-btn[data-copy-state="error"] {
      background: rgba(244, 63, 94, 0.18);
      border-color: rgba(244, 63, 94, 0.5);
      color: #fda4af;
    }
    .copy-feedback {
      margin-top: 14px;
      font-size: 13px;
      min-height: 18px;
      color: #94a3b8;
      word-break: break-word;
    }
    .copy-feedback-success {
      color: #6ee7b7;
    }
    .copy-feedback-error {
      color: #fda4af;
    }`;

const COPY_EMAIL_CLIENT_SCRIPT = `(function () {
  function setFeedback(btn, ok, email) {
    if (btn._copyTimer) {
      clearTimeout(btn._copyTimer);
    }
    var feedbackEl = document.getElementById("copy-feedback");
    if (ok) {
      btn.textContent = "Copied!";
      btn.setAttribute("data-copy-state", "copied");
      if (feedbackEl) {
        feedbackEl.textContent = "Copied " + email + " to clipboard.";
        feedbackEl.className = "copy-feedback copy-feedback-success";
      }
    } else {
      btn.textContent = "Copy failed";
      btn.setAttribute("data-copy-state", "error");
      if (feedbackEl) {
        feedbackEl.textContent = "Automatic copy failed. Please select and copy: " + email;
        feedbackEl.className = "copy-feedback copy-feedback-error";
      }
    }
    btn._copyTimer = setTimeout(function () {
      btn.textContent = "Copy Email";
      btn.removeAttribute("data-copy-state");
    }, 2000);
  }

  function fallbackCopy(text) {
    var textarea = null;
    try {
      if (
        typeof document.createElement !== "function" ||
        !document.body ||
        typeof document.execCommand !== "function"
      ) {
        return false;
      }
      textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.left = "-9999px";
      textarea.style.top = "0";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      if (typeof textarea.focus === "function") textarea.focus();
      if (typeof textarea.select === "function") textarea.select();
      if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(0, text.length);
      }
      return Boolean(document.execCommand("copy"));
    } catch (e) {
      return false;
    } finally {
      if (textarea && textarea.parentNode) {
        textarea.parentNode.removeChild(textarea);
      }
    }
  }

  function handleCopyClick(event) {
    if (event) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
    }
    var btn = this;
    var email = btn.getAttribute("data-email");
    if (!email) {
      setFeedback(btn, false, "");
      return;
    }

    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      try {
        navigator.clipboard.writeText(email).then(
          function () {
            setFeedback(btn, true, email);
          },
          function () {
            setFeedback(btn, fallbackCopy(email), email);
          }
        );
        return;
      } catch (e) {
        // Fall through to execCommand fallback
      }
    }

    setFeedback(btn, fallbackCopy(email), email);
  }

  var buttons = document.querySelectorAll(".copy-email-btn");
  for (var i = 0; i < buttons.length; i++) {
    buttons[i].addEventListener("click", handleCopyClick);
  }
})();`;

/**
 * Determines whether a destination URL is valid and usable for customer redirection.
 * Rejects empty strings, newline injection, javascript: / data: schemes, and malformed URLs.
 * Supports http:, https:, and valid mailto: schemes.
 */
export function isValidDestinationUrl(urlStr: unknown): boolean {
  if (typeof urlStr !== "string") return false;
  const trimmed = urlStr.trim();
  if (!trimmed || /[\r\n]|%0d|%0a/i.test(trimmed)) return false;

  if (trimmed.toLowerCase().startsWith("mailto:")) {
    const emailRes = normalizeAndValidateEmailDestination(trimmed);
    return emailRes.valid;
  }

  if (CONSERVATIVE_EMAIL_REGEX.test(trimmed)) {
    const emailRes = normalizeAndValidateEmailDestination(trimmed);
    return emailRes.valid;
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Known web crawlers, search engines, and social media preview bots.
 * Scanning links from these agents should not be recorded as customer card visits.
 */
export const BOT_USER_AGENT_PATTERN =
  /(bot|crawler|spider|slurp|facebookexternalhit|whatsapp|telegrambot|twitterbot|slackbot|discordbot|linkedinbot|embedly|quora link preview|pinterest|applebot|bingbot|googlebot|duckduckbot|baiduspider|yandexbot|sogou|exabot)/i;

/**
 * Determines whether an incoming request represents a prefetch or automated bot
 * that should be excluded from scan event analytics.
 */
export function shouldIgnoreScan(request: Request): boolean {
  const purpose = request.headers.get("purpose")?.toLowerCase();
  const secPurpose = request.headers.get("sec-purpose")?.toLowerCase();

  // 1. Prefetch / prerender headers sent by browsers
  if (
    purpose === "prefetch" ||
    purpose === "preview" ||
    secPurpose === "prefetch" ||
    secPurpose === "prerender"
  ) {
    return true;
  }

  // 2. Automated bots and link preview crawlers
  const userAgent = request.headers.get("user-agent");
  if (userAgent && BOT_USER_AGENT_PATTERN.test(userAgent)) {
    return true;
  }

  return false;
}

/**
 * Retrieves a card and its enabled destination links by public_token.
 * Does NOT expose internal identifiers, disabled links, or admin data.
 */
export async function getPublicCardByToken(
  env: AppEnv,
  token: string,
): Promise<
  | { valid: false; error: string }
  | { valid: true; found: false }
  | { valid: true; found: true; card: PublicCardResult }
> {
  if (!isValidPublicToken(token)) {
    return { valid: false, error: "Invalid public token format." };
  }

  const cardRow = await env.DB.prepare(
    `SELECT card_number, business_name, status, qr_type, configured_at
     FROM cards
     WHERE public_token = ?
     LIMIT 1`
  )
    .bind(token.trim())
    .first<{
      card_number: number;
      business_name: string;
      status: "active" | "inactive" | "archived";
      qr_type: QrType;
      configured_at: string | null;
    }>();

  if (!cardRow) {
    return { valid: true, found: false };
  }

  if (cardRow.status !== "active") {
    return {
      valid: true,
      found: true,
      card: {
        cardNumber: cardRow.card_number,
        businessName: cardRow.business_name,
        status: cardRow.status,
        qrType: cardRow.qr_type,
        configuredAt: cardRow.configured_at,
        enabledLinks: [],
      },
    };
  }

  // Active card: fetch enabled links only, ordered by display_order ASC
  const linksResult = await env.DB.prepare(
    `SELECT id, platform, label, destination_url, display_order
     FROM card_links
     WHERE card_number = ? AND is_enabled = 1
     ORDER BY display_order ASC, created_at ASC`
  )
    .bind(cardRow.card_number)
    .all<{
      id: string;
      platform: string;
      label: string;
      destination_url: string;
      display_order: number;
    }>();

  const enabledLinks: PublicLink[] = (linksResult.results || [])
    .filter((row) => isValidDestinationUrl(row.destination_url))
    .map((row) => {
      let dest = row.destination_url;
      if (row.platform === "email" && !dest.toLowerCase().startsWith("mailto:")) {
        const norm = normalizeAndValidateEmailDestination(dest);
        if (norm.valid) dest = norm.destinationUrl;
      }
      return {
        id: row.id,
        platform: row.platform,
        label: row.label,
        destination_url: dest,
        display_order: row.display_order,
      };
    });

  return {
    valid: true,
    found: true,
    card: {
      cardNumber: cardRow.card_number,
      businessName: cardRow.business_name,
      status: "active",
      qrType: cardRow.qr_type,
      configuredAt: cardRow.configured_at,
      enabledLinks,
    },
  };
}

/**
 * Records a legitimate card scan attempt in the scan_events table.
 * Adheres strictly to the schema (id, card_number, scanned_at, user_agent, referrer).
 * Never stores raw IP addresses.
 * Ignores prefetch requests and automated bots/crawlers to protect against write amplification.
 * Fails safely without throwing errors so public redirects are never blocked.
 */
export async function recordScanEvent(
  env: AppEnv,
  cardNumber: number,
  request: Request,
): Promise<boolean> {
  try {
    if (shouldIgnoreScan(request)) {
      return false;
    }

    const rawUserAgent = request.headers.get("user-agent");
    const rawReferrer = request.headers.get("referer");

    // Truncate to reasonable limits to prevent unbounded input abuse
    const userAgent = rawUserAgent ? rawUserAgent.slice(0, 500) : null;
    const referrer = rawReferrer ? rawReferrer.slice(0, 500) : null;

    const id = crypto.randomUUID();

    await env.DB.prepare(
      `INSERT INTO scan_events (id, card_number, scanned_at, user_agent, referrer)
       VALUES (?, ?, CURRENT_TIMESTAMP, ?, ?)`
    )
      .bind(id, cardNumber, userAgent, referrer)
      .run();

    return true;
  } catch (err: unknown) {
    console.error("Non-fatal: failed to record scan event:", err);
    return false;
  }
}

/**
 * Detects whether the caller requested JSON instead of HTML.
 */
export function shouldReturnJson(request: Request, url: URL): boolean {
  if (url.searchParams.get("format") === "json") return true;
  const accept = request.headers.get("Accept") || "";
  return accept.includes("application/json") && !accept.includes("text/html");
}

/**
 * Renders a high-aesthetic, mobile-friendly HTML customer page for unavailable
 * states and multi-link destination selection.
 */
export function renderPublicHtmlPage(options: {
  title: string;
  heading: string;
  subtitle?: string;
  message?: string;
  links?: PublicLink[];
  isUnavailable?: boolean;
}): string {
  const { title, heading, subtitle, message, links = [], isUnavailable } = options;

  const escapedTitle = escapeHtml(title);
  const escapedHeading = escapeHtml(heading);
  const escapedSubtitle = subtitle ? escapeHtml(subtitle) : "";
  const escapedMessage = message ? escapeHtml(message) : "";

  // Platform badges with tailored colors
  const getPlatformMeta = (platform: string) => {
    switch (platform) {
      case "google_reviews":
        return { label: "Google Reviews", badgeBg: "#ea4335", icon: "★" };
      case "instagram":
        return { label: "Instagram", badgeBg: "#e1306c", icon: "◎" };
      case "whatsapp":
        return { label: "WhatsApp", badgeBg: "#25d366", icon: "💬" };
      case "github":
        return { label: "GitHub", badgeBg: "#24292e", icon: "🐙" };
      case "linkedin":
        return { label: "LinkedIn", badgeBg: "#0a66c2", icon: "in" };
      case "facebook":
        return { label: "Facebook", badgeBg: "#1877f2", icon: "f" };
      case "youtube":
        return { label: "YouTube", badgeBg: "#ff0000", icon: "▶" };
      case "email":
        return { label: "Email", badgeBg: "#f59e0b", icon: "✉" };
      case "website":
        return { label: "Website", badgeBg: "#0284c7", icon: "🌐" };
      default:
        return { label: "Website", badgeBg: "#38bdf8", icon: "↗" };
    }
  };

  const hasEmailLinks = links.some((l) => l.platform === "email");

  const linksHtml =
    links.length > 0
      ? `<div class="links-container">
          ${links
            .map((link) => {
              const meta = getPlatformMeta(link.platform);
              const label = escapeHtml(link.label || meta.label);
              if (link.platform === "email") {
                const emailAddress = getEmailDisplayAddress(link.destination_url);
                const escapedEmail = escapeHtml(emailAddress);
                return `
              <div class="link-card link-card-email" data-platform="email">
                <div class="link-icon" style="background:${meta.badgeBg};">${meta.icon}</div>
                <div class="link-details">
                  <div class="link-label">${label}</div>
                  <div class="link-meta email-address-text">${escapedEmail}</div>
                </div>
                <button type="button" class="copy-email-btn" data-email="${escapedEmail}" aria-label="Copy email address ${escapedEmail}">Copy Email</button>
              </div>`;
              }
              const safeUrl = sanitizeHref(link.destination_url);
              return `
              <a href="${safeUrl}" class="link-card">
                <div class="link-icon" style="background:${meta.badgeBg};">${meta.icon}</div>
                <div class="link-details">
                  <div class="link-label">${label}</div>
                  <div class="link-meta">${escapeHtml(meta.label)}</div>
                </div>
                <div class="link-arrow">→</div>
              </a>`;
            })
            .join("")}
        </div>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapedTitle}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background-color: #0b0f19;
      color: #f1f5f9;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
    }
    .card-wrapper {
      width: 100%;
      max-width: 440px;
      background: #111827;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 20px;
      padding: 32px 24px;
      box-shadow: 0 20px 40px -15px rgba(0, 0, 0, 0.5);
      text-align: center;
    }
    .brand-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.1em;
      text-transform: uppercase;
      color: #38bdf8;
      background: rgba(56, 189, 248, 0.1);
      padding: 4px 10px;
      border-radius: 9999px;
      margin-bottom: 20px;
    }
    .heading {
      font-size: 22px;
      font-weight: 700;
      color: #ffffff;
      margin-bottom: 6px;
      word-break: break-word;
    }
    .subtitle {
      font-size: 14px;
      color: #94a3b8;
      margin-bottom: 24px;
    }
    .message-box {
      background: rgba(244, 63, 94, 0.08);
      border: 1px solid rgba(244, 63, 94, 0.2);
      border-radius: 12px;
      padding: 18px 16px;
      color: #fda4af;
      font-size: 14px;
      line-height: 1.5;
      margin: 16px 0;
    }
    .links-container {
      display: flex;
      flex-direction: column;
      gap: 12px;
      margin-top: 8px;
    }
    .link-card {
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 14px 18px;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 14px;
      text-decoration: none;
      color: #ffffff;
      transition: all 0.2s ease;
    }
    .link-card:hover {
      background: rgba(255, 255, 255, 0.08);
      border-color: rgba(56, 189, 248, 0.4);
      transform: translateY(-1px);
    }
    .link-icon {
      width: 38px;
      height: 38px;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 18px;
      font-weight: bold;
      color: #ffffff;
      flex-shrink: 0;
    }
    .link-details {
      flex: 1;
      text-align: left;
      min-width: 0;
    }
    .link-label {
      font-size: 15px;
      font-weight: 600;
      color: #ffffff;
    }
    .link-meta {
      font-size: 12px;
      color: #94a3b8;
      margin-top: 2px;
    }
    .link-arrow {
      font-size: 16px;
      color: #64748b;
    }
    .footer {
      margin-top: 28px;
      font-size: 12px;
      color: #64748b;
    }${hasEmailLinks ? COPY_EMAIL_CSS : ""}
  </style>
</head>
<body>
  <div class="card-wrapper">
    <div class="brand-badge">TapMe Card</div>
    <h1 class="heading">${escapedHeading}</h1>
    ${escapedSubtitle ? `<p class="subtitle">${escapedSubtitle}</p>` : ""}
    ${escapedMessage ? `<div class="message-box">${escapedMessage}</div>` : ""}
    ${linksHtml}
    ${hasEmailLinks ? '<div class="copy-feedback" id="copy-feedback" role="status" aria-live="polite"></div>' : ""}
    <div class="footer">TapMe Smart Business Platform</div>
  </div>${hasEmailLinks ? `\n  <script>${COPY_EMAIL_CLIENT_SCRIPT}</script>` : ""}
</body>
</html>`;
}

/**
 * Options for rendering the single-destination email contact landing page.
 */
export interface SingleEmailPageOptions {
  businessName: string;
  emailDestination: string;
  label?: string;
}

/**
 * Renders a high-aesthetic, mobile-friendly customer page for an All-in-One card
 * with exactly one enabled email destination.
 * - Displays the business name and validated email address clearly (without mailto:).
 * - Provides a prominent Copy Email button with Clipboard API + execCommand fallback.
 * - Does not attempt automatic mailto: navigation or launch external applications.
 */
export function renderSingleEmailHtmlPage(options: SingleEmailPageOptions): string {
  const { businessName, emailDestination, label } = options;
  const escapedBusinessName = escapeHtml(businessName);

  const cleanEmail = getEmailDisplayAddress(emailDestination);
  const escapedCleanEmail = escapeHtml(cleanEmail);
  const escapedLabel = escapeHtml(label || "Email");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapedBusinessName} — Email Contact | TapMe</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background-color: #0b0f19;
      color: #f1f5f9;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
    }
    .card-wrapper {
      width: 100%;
      max-width: 440px;
      background: #111827;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 20px;
      padding: 32px 24px;
      box-shadow: 0 20px 40px -15px rgba(0, 0, 0, 0.5);
      text-align: center;
    }
    .brand-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.1em;
      text-transform: uppercase;
      color: #38bdf8;
      background: rgba(56, 189, 248, 0.1);
      padding: 4px 10px;
      border-radius: 9999px;
      margin-bottom: 20px;
    }
    .heading {
      font-size: 22px;
      font-weight: 700;
      color: #ffffff;
      margin-bottom: 6px;
      word-break: break-word;
    }
    .subtitle {
      font-size: 14px;
      color: #94a3b8;
      margin-bottom: 24px;
      line-height: 1.5;
    }
    .links-container {
      display: flex;
      flex-direction: column;
      gap: 12px;
      margin-top: 8px;
    }
    .link-card {
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 16px 18px;
      background: rgba(245, 158, 11, 0.08);
      border: 1px solid rgba(245, 158, 11, 0.25);
      border-radius: 14px;
      color: #ffffff;
    }
    .link-icon {
      width: 42px;
      height: 42px;
      border-radius: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 20px;
      font-weight: bold;
      color: #ffffff;
      background: #f59e0b;
      flex-shrink: 0;
    }
    .link-details {
      flex: 1;
      text-align: left;
      min-width: 0;
    }
    .link-label {
      font-size: 15px;
      font-weight: 600;
      color: #ffffff;
    }
    .link-meta {
      font-size: 13px;
      margin-top: 2px;
    }
    .footer {
      margin-top: 28px;
      font-size: 12px;
      color: #64748b;
    }${COPY_EMAIL_CSS}
  </style>
</head>
<body>
  <div class="card-wrapper">
    <div class="brand-badge">TapMe Card</div>
    <h1 class="heading">${escapedBusinessName}</h1>
    <p class="subtitle">Contact via Email</p>
    <div class="links-container">
      <div class="link-card link-card-email" data-platform="email">
        <div class="link-icon">✉</div>
        <div class="link-details">
          <div class="link-label">${escapedLabel}</div>
          <div class="link-meta email-address-text" id="email-address-display">${escapedCleanEmail}</div>
        </div>
        <button type="button" class="copy-email-btn" id="copy-email-btn" data-email="${escapedCleanEmail}" aria-label="Copy email address ${escapedCleanEmail}">Copy Email</button>
      </div>
    </div>
    <div class="copy-feedback" id="copy-feedback" role="status" aria-live="polite"></div>
    <div class="footer">TapMe Smart Business Platform</div>
  </div>
  <script>${COPY_EMAIL_CLIENT_SCRIPT}</script>
</body>
</html>`;
}

/**
 * Handles GET /r/:public_token
 * - Validates public_token format before querying D1.
 * - Handles 0 enabled links, 1 enabled link, multiple enabled links, inactive, and archived cards.
 * - Does not require Origin or Cookie.
 * - Records scan events safely.
 * - Cannot be influenced by visitor query parameters.
 */
export async function handlePublicRedirect(
  request: Request,
  env: AppEnv,
  url: URL,
): Promise<Response> {
  const token = url.pathname.slice("/r/".length);

  // Check for malformed path such as trailing slashes or nested paths
  if (!token || token.includes("/")) {
    telemetry.recordRedirectMetric("invalid_token", { path: url.pathname });
    return createUnavailableResponse(
      request,
      url,
      "Invalid card token format.",
      400
    );
  }

  const rawTokenStr = String(token);
  // 1. Validate public token format before querying D1
  if (!isValidPublicToken(token)) {
    telemetry.recordRedirectMetric("invalid_token", { tokenPrefix: rawTokenStr.slice(0, 8) });
    return createUnavailableResponse(
      request,
      url,
      "Invalid public token format.",
      400
    );
  }

  // 2. Query D1 for card and enabled links
  const result = await getPublicCardByToken(env, token);

  if (!result.valid) {
    telemetry.recordRedirectMetric("invalid_token", { error: result.error });
    return createUnavailableResponse(request, url, result.error, 400);
  }

  if (!result.found) {
    telemetry.recordRedirectMetric("card_not_found", { tokenPrefix: token.slice(0, 8) });
    return createUnavailableResponse(
      request,
      url,
      "Card not found.",
      404
    );
  }

  const { card } = result;

  // 3. Inactive or archived cards
  if (card.status !== "active") {
    telemetry.recordRedirectMetric("inactive", { cardNumber: card.cardNumber, status: card.status });
    return createUnavailableResponse(
      request,
      url,
      "This card is currently unavailable.",
      404
    );
  }

  // 4. Unconfigured cards
  if (card.configuredAt === null) {
    telemetry.recordRedirectMetric("unconfigured", { cardNumber: card.cardNumber });
    return createUnavailableResponse(
      request,
      url,
      "Destinations are not currently available for this card.",
      404
    );
  }

  // 5. Zero enabled links
  if (card.enabledLinks.length === 0) {
    telemetry.recordRedirectMetric("unconfigured", { cardNumber: card.cardNumber });
    return createUnavailableResponse(
      request,
      url,
      "Destinations are not currently available for this card.",
      404
    );
  }

  // 6. Single-purpose types: Google Review, Instagram, WhatsApp
  if (card.qrType !== "all_in_one") {
    const expectedPlatformMap: Record<string, string> = {
      google_review: "google_reviews",
      instagram: "instagram",
      whatsapp: "whatsapp",
    };
    const expectedPlatform = expectedPlatformMap[card.qrType];

    // Must have exactly one matching configured destination
    if (
      card.enabledLinks.length !== 1 ||
      card.enabledLinks[0].platform !== expectedPlatform
    ) {
      telemetry.recordRedirectMetric("unconfigured", { cardNumber: card.cardNumber, qrType: card.qrType });
      return createUnavailableResponse(
        request,
        url,
        "Destinations are not currently available for this card.",
        404
      );
    }

    const destination = card.enabledLinks[0].destination_url;

    // Record scan event; scan failure does NOT block redirect
    await recordScanEvent(env, card.cardNumber, request);
    telemetry.recordRedirectMetric("success");

    // Direct HTTP 302 redirect to the destination only (no selection page)
    return new Response(null, {
      status: 302,
      headers: {
        Location: destination,
        "Cache-Control": "no-cache, no-store, must-revalidate",
      },
    });
  }

  // 7. All-In-One card behaviour:
  // - 0 enabled destinations: caught by step 5 above (returns 404 unconfigured/unavailable)
  // - 1 enabled destination:
  //   * If email destination: returns HTTP 200 HTML with safe auto-navigation and visible fallback
  //   * If non-email destination: directly redirects HTTP 302 to the single destination
  // - 2 or more enabled destinations: display the destination-selection page
  if (card.enabledLinks.length === 1) {
    const singleLink = card.enabledLinks[0];
    const destination = singleLink.destination_url;

    // Record scan event; scan failure does NOT block redirect
    await recordScanEvent(env, card.cardNumber, request);
    telemetry.recordRedirectMetric("success");

    const isEmailDestination =
      singleLink.platform === "email" ||
      destination.toLowerCase().startsWith("mailto:") ||
      CONSERVATIVE_EMAIL_REGEX.test(destination);

    if (isEmailDestination) {
      if (shouldReturnJson(request, url)) {
        return Response.json(
          {
            success: true,
            data: {
              status: "single",
              business_name: card.businessName,
              link: singleLink,
            },
          },
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            },
          }
        );
      }

      const html = renderSingleEmailHtmlPage({
        businessName: card.businessName,
        emailDestination: destination,
        label: singleLink.label,
      });

      return new Response(html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache, no-store, must-revalidate",
        },
      });
    }

    // Direct HTTP 302 redirect to the destination only (no selection page)
    return new Response(null, {
      status: 302,
      headers: {
        Location: destination,
        "Cache-Control": "no-cache, no-store, must-revalidate",
      },
    });
  }

  // 2 or more enabled destinations: render the destination selection page
  await recordScanEvent(env, card.cardNumber, request);
  telemetry.recordRedirectMetric("success");

  if (shouldReturnJson(request, url)) {
    return Response.json(
      {
        success: true,
        data: {
          status: "multiple",
          business_name: card.businessName,
          links: card.enabledLinks,
        },
      },
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  const html = renderPublicHtmlPage({
    title: `${card.businessName} — TapMe`,
    heading: card.businessName,
    subtitle: "Select a destination below to connect",
    links: card.enabledLinks,
  });

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Handles GET /api/public/cards/:public_token
 * - Safe read-only API endpoint for customer-facing interfaces.
 * - Does not expose internal IDs, sequential numbers, or admin details.
 */
export async function handlePublicCardApi(
  request: Request,
  env: AppEnv,
  url: URL,
): Promise<Response> {
  const token = url.pathname.slice("/api/public/cards/".length);

  if (!token) {
    return errorResponse("Card not found.", 404);
  }

  if (token.includes("/") || !isValidPublicToken(token)) {
    return errorResponse("Invalid public token format.", 400);
  }

  const result = await getPublicCardByToken(env, token);

  if (!result.valid) {
    return errorResponse(result.error, 400);
  }

  if (!result.found) {
    return errorResponse("Card not found.", 404);
  }

  const { card } = result;

  if (card.status !== "active" || card.configuredAt === null) {
    return Response.json(
      {
        success: false,
        error: "Card is currently unavailable.",
        status: "unavailable",
      },
      {
        status: 404,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  return successResponse({
    business_name: card.businessName,
    status: "active",
    qr_type: card.qrType,
    links: card.enabledLinks,
  });
}

function createUnavailableResponse(
  request: Request,
  url: URL,
  message: string,
  statusCode: number,
): Response {
  if (shouldReturnJson(request, url)) {
    return Response.json(
      {
        success: false,
        error: message,
        status: "unavailable",
      },
      {
        status: statusCode,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  const html = renderPublicHtmlPage({
    title: "Card Unavailable — TapMe",
    heading: "Card Unavailable",
    message,
    isUnavailable: true,
  });

  return new Response(html, {
    status: statusCode,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
