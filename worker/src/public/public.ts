import type { AppEnv, BusinessCategory, QrType } from "../types";
import { successResponse, errorResponse } from "../utils/responses";
import { telemetry } from "../diagnostics/telemetry";
import { getCookie } from "../middleware/authorization";
import {
  REVIEW_BROWSER_COOKIE_NAME,
  isValidReviewBrowserId,
  generateReviewBrowserId,
  createReviewBrowserCookie,
  checkPublicReviewClientLimits,
  checkPublicReviewCardLimit,
} from "../middleware/rate-limit";
import {
  ALLOWED_BUSINESS_CATEGORIES,
  normalizeAndValidateEmailDestination,
  CONSERVATIVE_EMAIL_REGEX,
} from "../cards/cards";
import {
  CATEGORY_ASPECTS,
  generateReviewDraft,
  type ReviewLanguage,
  type ReviewTone,
} from "../review-assistant";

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
  aiReviewEnabled: boolean;
  businessCategory: BusinessCategory | null;
  rawEnabledLinkCount: number;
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
  function setBtnLabel(btn, text) {
    var labelEl = typeof btn.querySelector === "function" ? btn.querySelector(".copy-btn-label") : null;
    if (labelEl) {
      labelEl.textContent = text;
    } else {
      btn.textContent = text;
    }
  }

  function setFeedback(btn, ok, email) {
    if (btn._copyTimer) {
      clearTimeout(btn._copyTimer);
    }
    var feedbackEl = document.getElementById("copy-feedback");
    if (ok) {
      setBtnLabel(btn, "Copied!");
      btn.setAttribute("data-copy-state", "copied");
      if (feedbackEl) {
        feedbackEl.textContent = "Copied " + email + " to clipboard.";
        feedbackEl.className = "copy-feedback copy-feedback-success";
      }
    } else {
      setBtnLabel(btn, "Copy failed");
      btn.setAttribute("data-copy-state", "error");
      if (feedbackEl) {
        feedbackEl.textContent = "Automatic copy failed. Please select and copy: " + email;
        feedbackEl.className = "copy-feedback copy-feedback-error";
      }
    }
    btn._copyTimer = setTimeout(function () {
      setBtnLabel(btn, "Copy Email");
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
  if (request.method === "HEAD") {
    return true;
  }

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
    `SELECT card_number, business_name, status, qr_type, configured_at,
            ai_review_enabled, business_category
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
      ai_review_enabled: number | null;
      business_category: BusinessCategory | null;
    }>();

  if (!cardRow) {
    return { valid: true, found: false };
  }

  const aiReviewEnabled = Boolean(cardRow.ai_review_enabled);
  const businessCategory = cardRow.business_category ?? null;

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
        aiReviewEnabled,
        businessCategory,
        rawEnabledLinkCount: 0,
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

  const rawEnabledLinks = linksResult.results || [];

  const enabledLinks: PublicLink[] = rawEnabledLinks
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
      aiReviewEnabled,
      businessCategory,
      rawEnabledLinkCount: rawEnabledLinks.length,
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
  aiReviewHref?: string;
}): string {
  const { title, heading, subtitle, message, links = [], isUnavailable, aiReviewHref } = options;

  const escapedTitle = escapeHtml(title);
  const escapedHeading = escapeHtml(heading);
  const escapedSubtitle = subtitle ? escapeHtml(subtitle) : "";
  const escapedMessage = message ? escapeHtml(message) : "";

  // Platform icons with original brand colours
  const getPlatformMeta = (platform: string) => {
    switch (platform) {
      case "google_reviews":
        return {
          label: "Google Reviews",
          badgeBg: "#ffffff",
          iconClass: "link-icon-google",
          icon: `<svg width="34" height="34" viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>`,
        };
      case "instagram":
        return {
          label: "Instagram",
          badgeBg: "transparent",
          iconClass: "link-icon-brand",
          icon: `<svg width="100%" height="100%" viewBox="0 0 48 48" aria-hidden="true"><defs><radialGradient id="ig-g" cx="19%" cy="99%" r="108%"><stop offset="0%" stop-color="#fdf497"/><stop offset="15%" stop-color="#fdf497"/><stop offset="45%" stop-color="#fd5949"/><stop offset="75%" stop-color="#d6249f"/><stop offset="100%" stop-color="#285AEB"/></radialGradient></defs><rect width="48" height="48" rx="13" fill="url(#ig-g)"/><rect x="12.5" y="12.5" width="23" height="23" rx="6.5" fill="none" stroke="#fff" stroke-width="2.6"/><circle cx="24" cy="24" r="5.5" fill="none" stroke="#fff" stroke-width="2.6"/><circle cx="31.2" cy="16.8" r="1.6" fill="#fff"/></svg>`,
        };
      case "whatsapp":
        return {
          label: "WhatsApp",
          badgeBg: "#25d366",
          iconClass: "link-icon-brand",
          icon: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.25c-5.38 0-9.75 4.37-9.75 9.75 0 1.78.48 3.45 1.32 4.88L2.25 21.75l5.02-1.31A9.7 9.7 0 0 0 12 21.75c5.38 0 9.75-4.37 9.75-9.75S17.38 2.25 12 2.25Z" stroke="#fff" stroke-width="1.9" stroke-linejoin="round"/><path d="M9.4 8.6c-.2-.45-.4-.46-.6-.47h-.5c-.18 0-.46.07-.7.33-.24.26-.92.9-.92 2.2s.94 2.55 1.07 2.73c.13.18 1.82 2.9 4.5 3.95 2.22.87 2.67.7 3.15.66.48-.05 1.56-.64 1.78-1.26.22-.62.22-1.15.15-1.26-.07-.11-.24-.18-.5-.31-.26-.13-1.56-.77-1.8-.86-.24-.09-.42-.13-.6.13-.18.26-.68.86-.83 1.03-.15.18-.31.2-.57.07-.26-.13-1.11-.41-2.12-1.3-.78-.7-1.31-1.56-1.46-1.82-.15-.26-.02-.4.11-.53.12-.12.26-.31.39-.46.13-.15.18-.26.26-.44.09-.18.04-.33-.02-.46-.07-.13-.59-1.45-.82-1.97Z" fill="#fff"/></svg>`,
        };
      case "github":
        return {
          label: "GitHub",
          badgeBg: "#181717",
          iconClass: "link-icon-brand",
          icon: `<svg width="28" height="28" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path fill-rule="evenodd" clip-rule="evenodd" d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/></svg>`,
        };
      case "linkedin":
        return {
          label: "LinkedIn",
          badgeBg: "#0a66c2",
          iconClass: "link-icon-brand",
          icon: `<svg width="26" height="26" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M6.94 8.5H3.56V19.5H6.94V8.5ZM5.25 3.5C4.14 3.5 3.25 4.39 3.25 5.5C3.25 6.6 4.14 7.5 5.25 7.5C6.35 7.5 7.25 6.6 7.25 5.5C7.25 4.39 6.35 3.5 5.25 3.5ZM20.44 13.02C20.44 9.88 18.76 8.22 16.16 8.22C14.37 8.22 13.48 9.2 13.02 9.93V8.5H9.65C9.7 9.48 9.65 19.5 9.65 19.5H13.02V13.36C13.02 13.02 13.05 12.69 13.15 12.45C13.42 11.78 14.03 11.09 15.07 11.09C16.41 11.09 17.06 12.11 17.06 13.6V19.5H20.44V13.02Z"/></svg>`,
        };
      case "facebook":
        return {
          label: "Facebook",
          badgeBg: "#1877f2",
          iconClass: "link-icon-brand",
          icon: `<svg width="28" height="28" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M13.8 21v-7.2h2.42l.36-2.8H13.8V9.2c0-.81.23-1.36 1.39-1.36h1.49V5.33c-.26-.03-1.14-.11-2.17-.11-2.15 0-3.62 1.31-3.62 3.72v2.06H8.45v2.8h2.44V21h2.91Z"/></svg>`,
        };
      case "youtube":
        return {
          label: "YouTube",
          badgeBg: "#ff0000",
          iconClass: "link-icon-brand",
          icon: `<svg width="28" height="28" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M21.58 7.19a2.75 2.75 0 0 0-1.94-1.95C17.93 4.75 12 4.75 12 4.75s-5.93 0-7.64.49a2.75 2.75 0 0 0-1.94 1.95A28.7 28.7 0 0 0 2 12a28.7 28.7 0 0 0 .42 4.81 2.75 2.75 0 0 0 1.94 1.95c1.71.49 7.64.49 7.64.49s5.93 0 7.64-.49a2.75 2.75 0 0 0 1.94-1.95A28.7 28.7 0 0 0 22 12a28.7 28.7 0 0 0-.42-4.81ZM10 15.1V8.9L15.4 12 10 15.1Z"/></svg>`,
        };
      case "email":
        return {
          label: "Email",
          badgeBg: "#f59e0b",
          iconClass: "link-icon-brand",
          icon: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m4 7 8 6 8-6"/></svg>`,
        };
      case "website":
        return {
          label: "Website",
          badgeBg: "#f1f5f9",
          iconClass: "link-icon-neutral",
          icon: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#334155" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14.5 14.5 0 0 0 0 18M12 3a14.5 14.5 0 0 1 0 18"/></svg>`,
        };
      default:
        return {
          label: "Link",
          badgeBg: "#f1f5f9",
          iconClass: "link-icon-neutral",
          icon: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#475569" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
        };
    }
  };

  const hasEmailLinks = links.some((l) => l.platform === "email");
  const copyIconSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
  const chevronSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;
  const storefrontIconSvg = `<svg class="biz-icon" width="48" height="48" viewBox="0 0 48 48" fill="none" stroke="#15803d" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 19V39C8 40.1 8.9 41 10 41H38C39.1 41 40 40.1 40 39V19"/><path d="M6 15L10 7H38L42 15"/><path d="M6 15C6 17.8 8.2 20 11 20C13.8 20 16 17.8 16 15C16 17.8 18.2 20 21 20C23.8 20 26 17.8 26 15C26 17.8 28.2 20 31 20C33.8 20 36 17.8 36 15C36 17.8 38.2 20 41 20C42 20 42 17.8 42 15"/><path d="M20 41V29C20 27.9 20.9 27 22 27H26C27.1 27 28 27.9 28 29V41"/></svg>`;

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
                <div class="link-icon ${meta.iconClass}" style="background:${meta.badgeBg};">${meta.icon}</div>
                <div class="link-details">
                  <div class="link-label">${label}</div>
                  <div class="link-meta email-address-text">${escapedEmail}</div>
                </div>
                <button type="button" class="copy-email-btn" data-email="${escapedEmail}" aria-label="Copy email address ${escapedEmail}">${copyIconSvg}<span class="copy-btn-label">Copy Email</span></button>
              </div>`;
              }
              const safeUrl =
                link.platform === "google_reviews" && aiReviewHref
                  ? escapeHtml(aiReviewHref)
                  : sanitizeHref(link.destination_url);
              return `
              <a href="${safeUrl}" class="link-card">
                <div class="link-icon ${meta.iconClass}" style="background:${meta.badgeBg};">${meta.icon}</div>
                <div class="link-details">
                  <div class="link-label">${label}</div>
                  <div class="link-meta">${escapeHtml(meta.label)}</div>
                </div>
                <div class="link-arrow">${chevronSvg}</div>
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
      background-color: #f8fafc;
      color: #0f172a;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px 14px;
    }
    .card-wrapper {
      width: 100%;
      max-width: 472px;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 32px;
      padding: 32px 26px 26px;
      box-shadow: 0 10px 30px -12px rgba(15, 23, 42, 0.08);
      text-align: center;
    }
    .brand-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: #15803d;
      background: #e8f5ee;
      border: 1px solid #bbf7d0;
      padding: 6px 14px;
      border-radius: 9999px;
      margin-bottom: 18px;
    }
    .biz-icon-wrap {
      display: flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 12px;
    }
    .heading {
      font-size: 26px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: #0f172a;
      margin-bottom: 6px;
      line-height: 1.25;
      word-break: break-word;
      overflow-wrap: anywhere;
    }
    .subtitle {
      font-size: 14px;
      color: #475569;
      margin-bottom: 24px;
      line-height: 1.45;
    }
    .message-box {
      background: #fef2f2;
      border: 1px solid #fecaca;
      border-radius: 14px;
      padding: 16px;
      color: #b91c1c;
      font-size: 14px;
      line-height: 1.5;
      margin: 16px 0;
    }
    .links-container {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .link-card {
      display: flex;
      align-items: center;
      gap: 16px;
      min-height: 76px;
      padding: 13px 18px;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 20px;
      text-decoration: none;
      color: #0f172a;
      transition: border-color 0.18s ease, background-color 0.18s ease, box-shadow 0.18s ease, transform 0.18s ease;
    }
    .link-card:hover {
      background: #f8fafc;
      border-color: #cbd5e1;
      box-shadow: 0 4px 12px rgba(15, 23, 42, 0.05);
      transform: translateY(-1px);
    }
    .link-card:focus-visible {
      outline: 2px solid #16a34a;
      outline-offset: 2px;
    }
    .link-icon {
      width: 54px;
      height: 54px;
      border-radius: 14px;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      overflow: hidden;
    }
    .link-icon-neutral {
      border: 1px solid #e2e8f0;
    }
    .link-icon-google {
      border: 1px solid #f1f5f9;
      background: #ffffff;
    }
    .link-details {
      flex: 1;
      text-align: left;
      min-width: 0;
    }
    .link-label {
      font-size: 16px;
      font-weight: 700;
      color: #0f172a;
      line-height: 1.3;
      overflow-wrap: anywhere;
    }
    .link-meta {
      font-size: 13px;
      color: #64748b;
      margin-top: 2px;
      line-height: 1.35;
    }
    .link-arrow {
      display: flex;
      align-items: center;
      justify-content: center;
      color: #0f172a;
      flex-shrink: 0;
    }
    .footer {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-top: 26px;
      font-size: 12px;
      font-weight: 500;
      color: #64748b;
    }
    .footer::before,
    .footer::after {
      content: "";
      flex: 1;
      height: 1px;
      background: #e2e8f0;
    }${hasEmailLinks ? `${COPY_EMAIL_CSS}
    .link-card-email:hover {
      background: #ffffff;
      border-color: #e2e8f0;
      box-shadow: none;
      transform: none;
    }
    .email-address-text {
      color: #475569;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .copy-email-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      border: 1.5px solid #16a34a;
      background: #ffffff;
      color: #15803d;
      font-size: 13px;
      font-weight: 600;
      padding: 8px 14px;
      min-height: 44px;
      border-radius: 12px;
      white-space: nowrap;
    }
    .copy-email-btn:hover {
      background: #f0fdf4;
      border-color: #15803d;
      color: #14532d;
    }
    .copy-email-btn[data-copy-state="copied"] {
      background: #f0fdf4;
      border-color: #16a34a;
      color: #15803d;
    }
    .copy-email-btn[data-copy-state="error"] {
      background: #fef2f2;
      border-color: #dc2626;
      color: #b91c1c;
    }
    .copy-feedback {
      color: #64748b;
      margin-top: 12px;
    }
    .copy-feedback-success {
      color: #15803d;
    }
    .copy-feedback-error {
      color: #b91c1c;
    }` : ""}
    @media (max-width: 480px) {
      body {
        padding: 16px 10px;
      }
      .card-wrapper {
        border-radius: 24px;
        padding: 26px 16px 22px;
      }
      .heading {
        font-size: 22px;
      }
      .subtitle {
        font-size: 13.5px;
        margin-bottom: 20px;
      }
      .link-card {
        min-height: 68px;
        padding: 12px 14px;
        gap: 12px;
        border-radius: 18px;
      }
      .link-icon {
        width: 46px;
        height: 46px;
        border-radius: 12px;
      }
      .link-label {
        font-size: 15px;
      }
      .link-meta {
        font-size: 12.5px;
      }
      .copy-email-btn {
        padding: 8px 11px;
        font-size: 12.5px;
      }
    }
  </style>
</head>
<body>
  <div class="card-wrapper">
    <div class="brand-badge">TAPME CARD</div>
    ${!isUnavailable ? `<div class="biz-icon-wrap">${storefrontIconSvg}</div>` : ""}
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

function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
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

const VISIT_NONCE_REGEX = /^[A-Za-z0-9_-]{8,64}$/;

function generateVisitNonce(): string {
  return generateCspNonce();
}

async function computeReviewSelectionSeed(parts: {
  browserId: string | null;
  publicToken: string;
  category: BusinessCategory;
  language: ReviewLanguage;
  visitNonce: string | null;
}): Promise<number> {
  const seedInput = [
    parts.browserId ?? "no-bid",
    parts.publicToken,
    parts.category,
    parts.language,
    parts.visitNonce ?? "no-nonce",
  ].join("|");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(seedInput),
  );
  return new DataView(digest).getUint32(0, false);
}

function serializeSafeBootstrapJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function formatAspectChipLabel(enPhrase: string): string {
  const stripped = enPhrase.replace(/^the\s+/i, "").trim();
  if (!stripped) return enPhrase;
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

function getCategoryLogoSvg(category: BusinessCategory): string {
  switch (category) {
    case "cafe":
      return '<svg class="biz-logo-svg" viewBox="0 0 24 24" width="38" height="38" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 9l1-4h16l1 4"/><path d="M4 9v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9"/><path d="M9 21v-6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v6"/><path d="M3 9a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0"/></svg>';
    case "restaurant":
      return '<svg class="biz-logo-svg" viewBox="0 0 24 24" width="38" height="38" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"/></svg>';
    case "hotel":
      return '<svg class="biz-logo-svg" viewBox="0 0 24 24" width="38" height="38" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 22v-6.57"/><path d="M12 11h.01"/><path d="M12 7h.01"/><path d="M14 15.43V22"/><path d="M15 16a5 5 0 0 0-6 0"/><path d="M16 11h.01"/><path d="M16 7h.01"/><path d="M8 11h.01"/><path d="M8 7h.01"/><rect x="4" y="2" width="16" height="20" rx="2"/></svg>';
    case "salon":
      return '<svg class="biz-logo-svg" viewBox="0 0 24 24" width="38" height="38" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><path d="M8.12 8.12 12 12"/><path d="M20 4 8.12 15.88"/><circle cx="6" cy="18" r="3"/><path d="M14.8 14.8 20 20"/></svg>';
    default:
      return '<svg class="biz-logo-svg" viewBox="0 0 24 24" width="38" height="38" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 9l1-4h16l1 4"/><path d="M4 9v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9"/><path d="M9 21v-6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v6"/></svg>';
  }
}

function getAspectIconSvg(aspectKey: string): string {
  if (aspectKey === "coffee" || aspectKey === "beverages" || aspectKey === "ambience") {
    return '<svg class="aspect-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 8h1a4 4 0 1 1 0 8h-1"/><path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z"/><line x1="6" y1="2" x2="6" y2="4"/><line x1="10" y1="2" x2="10" y2="4"/><line x1="14" y1="2" x2="14" y2="4"/></svg>';
  }
  if (aspectKey === "food" || aspectKey === "taste" || aspectKey === "freshness" || aspectKey === "portion_size") {
    return '<svg class="aspect-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"/></svg>';
  }
  if (aspectKey === "staff_interaction" || aspectKey === "consultation") {
    return '<svg class="aspect-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>';
  }
  if (aspectKey === "cleanliness") {
    return '<svg class="aspect-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>';
  }
  if (aspectKey === "value") {
    return '<svg class="aspect-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>';
  }
  if (aspectKey === "service" || aspectKey === "check_in" || aspectKey === "delivery" || aspectKey === "appointment_experience") {
    return '<svg class="aspect-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>';
  }
  return '<svg class="aspect-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
}

export interface AiReviewPageOptions {
  publicToken: string;
  businessName: string;
  category: BusinessCategory;
  destinationUrl: string;
  nonce: string;
  visitNonce: string;
}

/**
 * Renders the self-contained, mobile-first AI Review Assistant HTML page.
 * - Uses strict nonce-based CSP and zero inline event handlers.
 * - Never embeds customer notes or drafts into initial HTML.
 * - Never uses localStorage, sessionStorage, or analytics.
 */
export function renderAiReviewAssistantHtmlPage(options: AiReviewPageOptions): string {
  const { publicToken, businessName, category, destinationUrl, nonce, visitNonce } = options;
  const escapedBusinessName = escapeHtml(businessName);
  const safeDestination = sanitizeHref(destinationUrl);
  const escapedNonce = escapeHtml(nonce);
  const aspects = CATEGORY_ASPECTS[category] ?? [];

  const aspectButtonsHtml = aspects
    .map((aspect) => {
      const label = escapeHtml(formatAspectChipLabel(aspect.enPhrase));
      const keyAttr = escapeHtml(aspect.key);
      const iconSvg = getAspectIconSvg(aspect.key);
      return `<button type="button" class="aspect-chip" data-aspect="${keyAttr}" aria-pressed="false">${iconSvg}<span>${label}</span></button>`;
    })
    .join("\n          ");

  const logoSvg = getCategoryLogoSvg(category);

  const bootstrapJson = serializeSafeBootstrapJson({
    token: publicToken,
    category,
    destinationUrl: safeDestination,
    visitNonce,
    maxAspects: 5,
    maxNoteLength: 120,
    maxExcludeIds: 50,
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapedBusinessName} — Review Assistant | TapMe</title>
  <style nonce="${escapedNonce}">
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background-color: #ffffff;
      color: #0f172a;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 8px 14px 20px;
      line-height: 1.45;
    }
    .page-container {
      width: 100%;
      max-width: 440px;
    }
    .top-nav {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      margin-bottom: 2px;
    }
    .back-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 44px;
      height: 44px;
      border-radius: 999px;
      border: 1px solid transparent;
      background: transparent;
      color: #0f172a;
      cursor: pointer;
    }
    .back-btn:hover { background: #f8fafc; }
    .biz-header {
      text-align: center;
      margin-bottom: 10px;
    }
    .biz-logo {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 38px;
      height: 38px;
      color: #0d8a4b;
      margin-bottom: 2px;
    }
    .heading {
      font-size: 19px;
      font-weight: 700;
      color: #0f172a;
      word-break: break-word;
    }
    .review-card {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      padding: 10px 12px 8px;
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.04);
      margin-bottom: 10px;
    }
    .review-card-head {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 6px;
      color: #0d8a4b;
      font-size: 14px;
      font-weight: 600;
    }
    .draft-textarea {
      width: 100%;
      min-height: 76px;
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      background: #ffffff;
      color: #0f172a;
      font-family: inherit;
      font-size: 14px;
      line-height: 1.45;
      padding: 8px 10px;
      resize: vertical;
    }
    .char-counter {
      text-align: right;
      font-size: 12px;
      color: #64748b;
      margin-top: 3px;
    }
    .lang-segmented,
    .length-segmented {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      margin-bottom: 10px;
    }
    .lang-seg-btn,
    .length-seg-btn {
      min-height: 44px;
      padding: 8px 12px;
      border-radius: 10px;
      border: 1px solid #e2e8f0;
      background: #ffffff;
      color: #334155;
      font-family: inherit;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
    }
    .lang-seg-btn:hover,
    .length-seg-btn:hover {
      border-color: #cbd5e1;
      background: #f8fafc;
    }
    .lang-seg-btn[aria-pressed="true"],
    .length-seg-btn[aria-pressed="true"] {
      background: #f0fdf4;
      border-color: #16a34a;
      color: #14532d;
      font-weight: 600;
    }
    .section-heading {
      font-size: 15px;
      font-weight: 700;
      color: #0f172a;
      margin-bottom: 2px;
    }
    .section-subheading {
      font-size: 12px;
      color: #64748b;
      margin-bottom: 8px;
    }
    fieldset { border: none; margin-bottom: 10px; }
    .chip-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
    }
    @media (max-width: 350px) {
      .chip-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .aspect-chip {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 4px;
      min-height: 54px;
      padding: 6px 5px;
      border-radius: 10px;
      border: 1px solid #e2e8f0;
      background: #ffffff;
      color: #334155;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      text-align: center;
      cursor: pointer;
    }
    .aspect-chip:hover:not(:disabled) {
      border-color: #cbd5e1;
      background: #f8fafc;
    }
    .aspect-chip[aria-pressed="true"] {
      background: #f0fdf4;
      border-color: #16a34a;
      color: #14532d;
      font-weight: 600;
    }
    .aspect-chip:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .note-card {
      background: #f0fdf4;
      border: 1px solid #bbf7d0;
      border-radius: 12px;
      padding: 10px 12px;
      margin-bottom: 16px;
    }
    .note-head {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 600;
      color: #0f172a;
      margin-bottom: 4px;
    }
    .note-head svg { color: #0d8a4b; flex-shrink: 0; }
    .note-row {
      display: flex;
      align-items: flex-end;
      gap: 8px;
    }
    .note-input {
      flex: 1;
      min-width: 0;
      border: none;
      background: transparent;
      color: #0f172a;
      font-family: inherit;
      font-size: 14px;
      padding: 4px 0;
    }
    .note-input::placeholder { color: #64748b; }
    .note-counter {
      font-size: 12px;
      color: #64748b;
      white-space: nowrap;
    }
    .primary-btn, .secondary-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      min-height: 48px;
      padding: 12px 16px;
      border-radius: 999px;
      font-family: inherit;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
    }
    .primary-btn {
      background: #0d8a4b;
      color: #ffffff;
      border: 1px solid #0d8a4b;
    }
    .primary-btn:hover:not(:disabled) { background: #0b733e; }
    .primary-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .secondary-btn {
      background: #ffffff;
      color: #0f172a;
      border: 1px solid #cbd5e1;
    }
    .secondary-btn:hover:not(:disabled) { background: #f8fafc; }
    .secondary-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .action-row {
      display: grid;
      grid-template-columns: 1fr 1.35fr;
      gap: 10px;
    }
    .alert-box {
      margin-top: 10px;
      padding: 10px 12px;
      border-radius: 10px;
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #991b1b;
      font-size: 13px;
    }
    .confirm-box {
      margin-top: 10px;
      padding: 12px;
      border-radius: 10px;
      background: #fffbeb;
      border: 1px solid #fde68a;
      color: #92400e;
      font-size: 13px;
    }
    .confirm-box .action-row {
      grid-template-columns: 1fr 1fr;
      margin-top: 10px;
    }
    .status-msg {
      margin-top: 8px;
      min-height: 18px;
      font-size: 13px;
      color: #0d8a4b;
      text-align: center;
    }
    .continue-google-wrap {
      margin-top: 10px;
    }
    .continue-google-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      min-height: 46px;
      padding: 10px 18px;
      border-radius: 12px;
      background: #f0fdf4;
      border: 1px solid #16a34a;
      color: #14532d;
      font-size: 14px;
      font-weight: 600;
      text-decoration: none;
      text-align: center;
    }
    .continue-google-btn:hover {
      background: #dcfce7;
      border-color: #15803d;
    }
    textarea:focus-visible, input:focus-visible, button:focus-visible, select:focus-visible, a:focus-visible {
      outline: 2px solid #0d8a4b;
      outline-offset: 2px;
    }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <main class="page-container">
    <nav class="top-nav" aria-label="Page controls">
      <button type="button" class="back-btn" id="back-btn" aria-label="Go back">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>
      </button>
    </nav>

    <header class="biz-header">
      <div class="biz-logo" aria-hidden="true">${logoSvg}</div>
      <h1 class="heading">${escapedBusinessName}</h1>
    </header>

    <section class="review-card" aria-labelledby="review-card-heading">
      <div class="review-card-head">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>
        <label id="review-card-heading" for="draft-output">Your Review</label>
      </div>
      <textarea id="draft-output" class="draft-textarea" rows="3" placeholder="Write your review here or generate a draft below..."></textarea>
      <div class="char-counter" id="draft-counter">0/300</div>
    </section>

    <div class="lang-segmented" id="language-group" role="group" aria-label="Review language">
      <button type="button" class="lang-seg-btn" data-lang="en" aria-pressed="true">English</button>
      <button type="button" class="lang-seg-btn" data-lang="hinglish" aria-pressed="false">Hinglish</button>
    </div>

    <div class="length-segmented" id="length-group" role="group" aria-label="Review length">
      <button type="button" class="length-seg-btn" data-length="short" aria-pressed="true">Short</button>
      <button type="button" class="length-seg-btn" data-length="long" aria-pressed="false">Long</button>
    </div>

    <fieldset>
      <legend class="section-heading">What did you like most?</legend>
      <p class="section-subheading">Select up to 5 aspects (<span id="aspect-counter">0/5</span>)</p>
      <div class="chip-grid" id="aspect-grid">
        ${aspectButtonsHtml}
      </div>
    </fieldset>

    <section class="note-card">
      <div class="note-head">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
        <label for="customer-note">Add a note (optional)</label>
      </div>
      <div class="note-row">
        <input type="text" id="customer-note" class="note-input" maxlength="120" placeholder="e.g. A small detail about your visit..." />
        <span class="note-counter" id="note-counter">0/120</span>
      </div>
    </section>

    <button type="button" class="primary-btn" id="generate-btn" disabled>
      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
      <span id="generate-btn-label">Generate Review</span>
    </button>

    <div class="action-row hidden" id="draft-actions">
      <button type="button" class="secondary-btn" id="regen-btn">Regenerate</button>
      <button type="button" class="primary-btn" id="copy-review-btn">Copy Review</button>
    </div>

    <div class="confirm-box hidden" id="regen-confirm">
      <p>You have edited this review. Replace it with a newly generated draft?</p>
      <div class="action-row">
        <button type="button" class="primary-btn" id="confirm-replace-btn">Replace Draft</button>
        <button type="button" class="secondary-btn" id="cancel-replace-btn">Keep My Edits</button>
      </div>
    </div>

    <div class="alert-box hidden" id="error-box" role="alert"></div>
    <div class="status-msg" id="status-msg" role="status" aria-live="polite"></div>
    <div class="continue-google-wrap" id="continue-google-wrap">
      <a id="continue-google-link" class="continue-google-btn" href="${safeDestination}" target="_blank" rel="noopener noreferrer">Continue to Google Reviews</a>
    </div>
  </main>

  <script type="application/json" id="review-config">${bootstrapJson}</script>
  <script nonce="${escapedNonce}">(function () {
    var cfgEl = document.getElementById("review-config");
    if (!cfgEl) return;
    var cfg = JSON.parse(cfgEl.textContent || "{}");
    var maxAspects = cfg.maxAspects || 5;
    var maxNoteLength = cfg.maxNoteLength || 120;
    var maxExcludeIds = cfg.maxExcludeIds || 50;

    var selectedAspects = [];
    var selectedLanguage = "en";
    var selectedLength = "short";
    var excludeIds = [];
    var lastTemplateId = null;
    var lastInputSignature = null;
    var hasGeneratedDraft = false;
    var hasManualEdits = false;
    var inFlight = false;
    var copyInFlight = false;

    var backBtn = document.getElementById("back-btn");
    var langGroup = document.getElementById("language-group");
    var lengthGroup = document.getElementById("length-group");
    var aspectGrid = document.getElementById("aspect-grid");
    var aspectCounter = document.getElementById("aspect-counter");
    var noteInput = document.getElementById("customer-note");
    var noteCounter = document.getElementById("note-counter");
    var generateBtn = document.getElementById("generate-btn");
    var generateBtnLabel = document.getElementById("generate-btn-label");
    var draftActions = document.getElementById("draft-actions");
    var draftOutput = document.getElementById("draft-output");
    var draftCounter = document.getElementById("draft-counter");
    var regenBtn = document.getElementById("regen-btn");
    var copyReviewBtn = document.getElementById("copy-review-btn");
    var regenConfirm = document.getElementById("regen-confirm");
    var confirmReplaceBtn = document.getElementById("confirm-replace-btn");
    var cancelReplaceBtn = document.getElementById("cancel-replace-btn");
    var errorBox = document.getElementById("error-box");
    var statusMsg = document.getElementById("status-msg");
    var continueGoogleLink = document.getElementById("continue-google-link");

    function getTrimmedNote() {
      return (noteInput.value || "").replace(/[\\x00-\\x1F\\x7F]/g, " ").trim();
    }

    function setError(message) {
      if (!message) {
        errorBox.textContent = "";
        errorBox.classList.add("hidden");
      } else {
        errorBox.textContent = message;
        errorBox.classList.remove("hidden");
      }
    }

    function setStatus(message) {
      statusMsg.textContent = message || "";
    }

    function getInputSignature(hasAspects, hasNote) {
      return selectedLanguage + "|" + selectedLength + "|" + (hasAspects ? "1" : "0") + "|" + (hasNote ? "1" : "0");
    }

    function updateUiState() {
      var trimmedNote = getTrimmedNote();
      noteCounter.textContent = noteInput.value.length + "/" + maxNoteLength;
      aspectCounter.textContent = selectedAspects.length + "/" + maxAspects;
      draftCounter.textContent = draftOutput.value.length + (selectedLength === "long" ? "/600" : "/300");

      var chips = aspectGrid.querySelectorAll(".aspect-chip");
      for (var i = 0; i < chips.length; i++) {
        var key = chips[i].getAttribute("data-aspect");
        var active = selectedAspects.indexOf(key) !== -1;
        chips[i].setAttribute("aria-pressed", active ? "true" : "false");
        chips[i].disabled = !active && selectedAspects.length >= maxAspects;
      }

      var hasFactual = selectedAspects.length > 0 || trimmedNote.length > 0;
      var showDraftActions = hasGeneratedDraft || draftOutput.value.trim().length > 0;

      if (showDraftActions) {
        generateBtn.classList.add("hidden");
        draftActions.classList.remove("hidden");
      } else {
        generateBtn.classList.remove("hidden");
        draftActions.classList.add("hidden");
      }

      generateBtn.disabled = inFlight || !hasFactual;
      generateBtnLabel.textContent = inFlight ? "Generating..." : "Generate Review";
      generateBtn.setAttribute("aria-busy", inFlight ? "true" : "false");
      regenBtn.disabled = inFlight;
      regenBtn.textContent = inFlight ? "Regenerating..." : "Regenerate";
      copyReviewBtn.disabled = inFlight || copyInFlight || !draftOutput.value.trim();
    }

    function mapErrorMessage(code, status) {
      if (status === 429 || code === "RATE_LIMITED") {
        return "Too many requests right now. Please wait a minute before generating another draft—you can still edit and copy your current review.";
      }
      switch (code) {
        case "NO_FACTUAL_INPUT":
          return "Please select at least one aspect or add a short note.";
        case "NO_ELIGIBLE_TEMPLATE":
          return "No matching draft template is available for your current selection. Please adjust your selections and try again.";
        case "CARD_UNAVAILABLE":
          return "Review assistant is currently unavailable for this card.";
        case "INVALID_BROWSER_ID":
        case "INVALID_TOKEN":
        case "INVALID_INPUT":
          return "Unable to generate a draft with these inputs. Please refresh the page and try again.";
        case "PAYLOAD_TOO_LARGE":
          return "Your note is too long to submit. Please shorten it and try again.";
        default:
          return "Unable to generate a review draft right now. Please try again.";
      }
    }

    function sendDraftRequest(payload) {
      return fetch("/api/public/cards/" + encodeURIComponent(cfg.token) + "/review-draft", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
        },
        body: JSON.stringify(payload),
      }).then(function (res) {
        return res.json().catch(function () { return null; }).then(function (json) {
          return { ok: res.ok, status: res.status, json: json };
        });
      });
    }

    function buildDraftPayload(hasAspects, hasNote, trimmedNote) {
      var payload = {
        language: selectedLanguage,
        length: selectedLength,
      };
      if (cfg.visitNonce) {
        payload.visitNonce = cfg.visitNonce;
      }
      if (hasAspects) {
        payload.aspects = selectedAspects.slice();
      }
      if (hasNote) {
        payload.customerNote = trimmedNote;
      }
      if (excludeIds.length > 0) {
        payload.excludeIds = excludeIds.slice(0, maxExcludeIds);
      }
      return payload;
    }

    function applyDraftSuccess(data, isRegenerate) {
      lastTemplateId = data.template_id || null;
      draftOutput.value = data.draft || "";
      hasGeneratedDraft = true;
      hasManualEdits = false;
      setStatus(isRegenerate ? "Generated a fresh draft." : "Draft ready—edit freely before continuing.");
    }

    function requestDraft(isRegenerate) {
      if (inFlight) return;
      setError("");
      setStatus("");
      regenConfirm.classList.add("hidden");

      var hasAspects = selectedAspects.length > 0;
      var trimmedNote = getTrimmedNote();
      var hasNote = trimmedNote.length > 0;

      if (!hasAspects && !hasNote) {
        setError("Please select at least one aspect or add a short note.");
        return;
      }

      var sig = getInputSignature(hasAspects, hasNote);
      var comboChanged = lastInputSignature !== null && sig !== lastInputSignature;

      if (comboChanged) {
        excludeIds = [];
        lastTemplateId = null;
      } else if (isRegenerate && lastTemplateId && excludeIds.indexOf(lastTemplateId) === -1) {
        if (excludeIds.length < maxExcludeIds) {
          excludeIds.push(lastTemplateId);
        }
      }

      lastInputSignature = sig;

      inFlight = true;
      updateUiState();

      sendDraftRequest(buildDraftPayload(hasAspects, hasNote, trimmedNote))
        .then(function (result) {
          if (result.ok && result.json && result.json.success && result.json.data) {
            applyDraftSuccess(result.json.data, isRegenerate);
            return;
          }

          var errCode = result.json && result.json.code ? result.json.code : "";
          if (result.status === 409 || errCode === "EXCLUSION_EXHAUSTED") {
            excludeIds = [];
            lastTemplateId = null;
            return sendDraftRequest(buildDraftPayload(hasAspects, hasNote, trimmedNote))
              .then(function (retryResult) {
                if (retryResult.ok && retryResult.json && retryResult.json.success && retryResult.json.data) {
                  applyDraftSuccess(retryResult.json.data, isRegenerate);
                  return;
                }
                var retryErrCode = retryResult.json && retryResult.json.code ? retryResult.json.code : "";
                setError(mapErrorMessage(retryErrCode, retryResult.status));
              });
          }

          setError(mapErrorMessage(errCode, result.status));
        })
        .catch(function () {
          setError("Connection issue while generating draft. Please check your internet and try again.");
        })
        .finally(function () {
          inFlight = false;
          updateUiState();
        });
    }

    backBtn.addEventListener("click", function () {
      if (window.history.length > 1) {
        window.history.back();
      }
    });

    langGroup.addEventListener("click", function (e) {
      var btn = e.target.closest(".lang-seg-btn");
      if (!btn) return;
      selectedLanguage = btn.getAttribute("data-lang") === "hinglish" ? "hinglish" : "en";
      var btns = langGroup.querySelectorAll(".lang-seg-btn");
      for (var i = 0; i < btns.length; i++) {
        btns[i].setAttribute("aria-pressed", btns[i] === btn ? "true" : "false");
      }
      updateUiState();
    });

    lengthGroup.addEventListener("click", function (e) {
      var btn = e.target.closest(".length-seg-btn");
      if (!btn) return;
      selectedLength = btn.getAttribute("data-length") === "long" ? "long" : "short";
      var btns = lengthGroup.querySelectorAll(".length-seg-btn");
      for (var i = 0; i < btns.length; i++) {
        btns[i].setAttribute("aria-pressed", btns[i] === btn ? "true" : "false");
      }
      updateUiState();
    });

    aspectGrid.addEventListener("click", function (e) {
      var btn = e.target.closest(".aspect-chip");
      if (!btn) return;
      var key = btn.getAttribute("data-aspect");
      var idx = selectedAspects.indexOf(key);
      if (idx !== -1) {
        selectedAspects.splice(idx, 1);
      } else if (selectedAspects.length < maxAspects) {
        selectedAspects.push(key);
      }
      updateUiState();
    });

    noteInput.addEventListener("input", function () {
      updateUiState();
    });

    draftOutput.addEventListener("input", function () {
      hasManualEdits = true;
      updateUiState();
    });

    generateBtn.addEventListener("click", function () {
      requestDraft(false);
    });

    regenBtn.addEventListener("click", function () {
      if (hasManualEdits) {
        regenConfirm.classList.remove("hidden");
        return;
      }
      requestDraft(true);
    });

    confirmReplaceBtn.addEventListener("click", function () {
      requestDraft(true);
    });

    cancelReplaceBtn.addEventListener("click", function () {
      regenConfirm.classList.add("hidden");
    });

    copyReviewBtn.addEventListener("click", function () {
      if (copyInFlight) return;
      var textToCopy = draftOutput.value || "";
      if (!textToCopy.trim()) {
        setError("Write or generate a review before copying.");
        return;
      }

      setError("");
      setStatus("");

      function selectDraftForManualCopy() {
        try {
          draftOutput.focus();
          if (typeof draftOutput.setSelectionRange === "function") {
            draftOutput.setSelectionRange(0, textToCopy.length);
          } else if (typeof draftOutput.select === "function") {
            draftOutput.select();
          }
        } catch (e) {}
      }

      function onCopySuccess() {
        copyInFlight = false;
        updateUiState();
        setStatus("Review copied! Now tap Continue to Google Reviews.");
      }

      function onCopyFailure() {
        copyInFlight = false;
        updateUiState();
        setStatus("");
        setError("Automatic copy was blocked. Please select and copy the text above manually, then tap Continue to Google Reviews.");
        selectDraftForManualCopy();
      }

      function execCommandFallbackCopy() {
        try {
          var ta = document.createElement("textarea");
          ta.value = textToCopy;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.top = "0";
          ta.style.left = "0";
          ta.style.opacity = "0";
          ta.style.fontSize = "16px";
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          if (typeof ta.setSelectionRange === "function") {
            ta.setSelectionRange(0, textToCopy.length);
          }
          var ok = typeof document.execCommand === "function" && document.execCommand("copy");
          document.body.removeChild(ta);
          return Boolean(ok);
        } catch (err) {
          return false;
        }
      }

      copyInFlight = true;
      updateUiState();

      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          Promise.resolve(navigator.clipboard.writeText(textToCopy)).then(
            onCopySuccess,
            function () {
              if (execCommandFallbackCopy()) {
                onCopySuccess();
              } else {
                onCopyFailure();
              }
            }
          );
        } catch (err) {
          if (execCommandFallbackCopy()) {
            onCopySuccess();
          } else {
            onCopyFailure();
          }
        }
      } else {
        if (execCommandFallbackCopy()) {
          onCopySuccess();
        } else {
          onCopyFailure();
        }
      }
    });

    updateUiState();
  })();</script>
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

    if (request.method === "GET" && isAiReviewEligibleCard(card)) {
      return createAiReviewAssistantResponse(request, token, card, destination);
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

    const eligibleGoogleLink = getEligibleGoogleReviewLink(card);
    if (request.method === "GET" && eligibleGoogleLink !== null) {
      return createAiReviewAssistantResponse(
        request,
        token,
        card,
        eligibleGoogleLink.destination_url,
      );
    }

    const headers: Record<string, string> = {
      Location: destination,
      "Cache-Control": "no-cache, no-store, must-revalidate",
    };

    // Direct HTTP 302 redirect to the destination only (no selection page)
    return new Response(null, {
      status: 302,
      headers,
    });
  }

  // 2 or more enabled destinations:
  // If AI Review is enabled and ?view=review is requested on GET, render the AI Review Assistant
  // using the authoritative configured Google Reviews URL from the database.
  const eligibleGoogleLink = getEligibleGoogleReviewLink(card);
  if (
    request.method === "GET" &&
    url.searchParams.get("view") === "review" &&
    eligibleGoogleLink !== null &&
    !shouldReturnJson(request, url)
  ) {
    return createAiReviewAssistantResponse(
      request,
      token,
      card,
      eligibleGoogleLink.destination_url,
    );
  }

  // Otherwise render the destination selection page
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
    aiReviewHref: eligibleGoogleLink
      ? `/r/${encodeURIComponent(token.trim())}?view=review`
      : undefined,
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

const MAX_REVIEW_DRAFT_BODY_BYTES = 2048;
const MAX_REVIEW_EXCLUDE_IDS = 50;

function reviewJsonResponse(payload: unknown, status: number): Response {
  return Response.json(payload, {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function isStrictHttpUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function createAiReviewAssistantResponse(
  request: Request,
  token: string,
  card: PublicCardResult,
  destinationUrl: string,
): Response {
  const nonce = generateCspNonce();
  const visitNonce = generateVisitNonce();
  const html = renderAiReviewAssistantHtmlPage({
    publicToken: token.trim(),
    businessName: card.businessName,
    category: card.businessCategory!,
    destinationUrl,
    nonce,
    visitNonce,
  });

  const htmlHeaders: Record<string, string> = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache, no-store, must-revalidate",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'none'; font-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  };

  const existingBrowserId = getCookie(request, REVIEW_BROWSER_COOKIE_NAME);
  if (!existingBrowserId || !isValidReviewBrowserId(existingBrowserId)) {
    htmlHeaders["Set-Cookie"] = createReviewBrowserCookie(
      generateReviewBrowserId(),
      request,
    );
  }

  return new Response(html, {
    status: 200,
    headers: htmlHeaders,
  });
}

export function getEligibleGoogleReviewLink(card: PublicCardResult): PublicLink | null {
  if (card.status !== "active") return null;
  if (card.configuredAt === null) return null;
  if (card.qrType !== "google_review" && card.qrType !== "all_in_one") return null;
  if (!card.aiReviewEnabled) return null;
  if (
    card.businessCategory === null ||
    !ALLOWED_BUSINESS_CATEGORIES.has(card.businessCategory)
  ) {
    return null;
  }

  if (card.qrType === "google_review") {
    if (card.rawEnabledLinkCount !== 1) return null;
    if (card.enabledLinks.length !== 1) return null;
    const link = card.enabledLinks[0];
    if (link.platform !== "google_reviews") return null;
    return isStrictHttpUrl(link.destination_url) ? link : null;
  }

  const googleLinks = card.enabledLinks.filter((l) => l.platform === "google_reviews");
  if (googleLinks.length !== 1) return null;
  return isStrictHttpUrl(googleLinks[0].destination_url) ? googleLinks[0] : null;
}

export function isAiReviewEligibleCard(card: PublicCardResult): boolean {
  return getEligibleGoogleReviewLink(card) !== null;
}

async function readBoundedJsonBody(
  request: Request,
  maxBytes: number,
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: number; code: string; error: string }
> {
  const contentLengthHeader = request.headers.get("Content-Length")?.trim();
  if (contentLengthHeader && /^\d+$/.test(contentLengthHeader)) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
        error: `Request body exceeds maximum size of ${maxBytes} bytes.`,
      };
    }
  }

  if (request.body === null) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_JSON",
      error: "Request body is required.",
    };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          status: 413,
          code: "PAYLOAD_TOO_LARGE",
          error: `Request body exceeds maximum size of ${maxBytes} bytes.`,
        };
      }
      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      status: 400,
      code: "INVALID_JSON",
      error: "Unable to read request body.",
    };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let decodedText: string;
  try {
    decodedText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(combined);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "INVALID_UTF8",
      error: "Request body contains invalid UTF-8.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodedText);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "INVALID_JSON",
      error: "Request body must be valid JSON.",
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_JSON",
      error: "Request body must be a JSON object.",
    };
  }

  return { ok: true, data: parsed as Record<string, unknown> };
}

/**
 * Handles POST /api/public/cards/:public_token/review-draft
 * - Public endpoint for generating factual Google Review drafts from customer inputs.
 * - Never stores drafts or customer notes in D1, and never logs them.
 * - Enforces three independent fail-open RateLimit layers: per-browser
 *   (PUBLIC_REVIEW_BROWSER_LIMITER), per-IP (PUBLIC_REVIEW_IP_LIMITER),
 *   and per-card post-eligibility (PUBLIC_REVIEW_CARD_LIMITER).
 */
export async function handlePublicReviewDraft(
  request: Request,
  env: AppEnv,
  publicToken: string,
): Promise<Response> {
  try {
    if (!isValidPublicToken(publicToken)) {
      return reviewJsonResponse(
        {
          success: false,
          code: "INVALID_TOKEN",
          error: "Invalid public token format.",
        },
        400,
      );
    }

    const browserIdCookie = getCookie(request, REVIEW_BROWSER_COOKIE_NAME);
    if (browserIdCookie !== null && !isValidReviewBrowserId(browserIdCookie)) {
      return reviewJsonResponse(
        {
          success: false,
          code: "INVALID_BROWSER_ID",
          error: "Invalid browser identifier.",
        },
        400,
      );
    }

    const contentType = request.headers.get("Content-Type") || "";
    const mediaType = contentType.split(";")[0].trim().toLowerCase();
    if (mediaType !== "application/json") {
      return reviewJsonResponse(
        {
          success: false,
          code: "UNSUPPORTED_MEDIA_TYPE",
          error: "Content-Type must be application/json.",
        },
        415,
      );
    }

    const clientLimits = await checkPublicReviewClientLimits(
      request,
      env,
      browserIdCookie,
    );
    if (!clientLimits.allowed) {
      return reviewJsonResponse(
        {
          success: false,
          code: "RATE_LIMITED",
          error: "Too many requests. Please wait a moment before generating another draft.",
        },
        429,
      );
    }

    const bodyResult = await readBoundedJsonBody(
      request,
      MAX_REVIEW_DRAFT_BODY_BYTES,
    );
    if (!bodyResult.ok) {
      return reviewJsonResponse(
        {
          success: false,
          code: bodyResult.code,
          error: bodyResult.error,
        },
        bodyResult.status,
      );
    }

    const cardLookup = await getPublicCardByToken(env, publicToken);
    if (!cardLookup.valid) {
      return reviewJsonResponse(
        {
          success: false,
          code: "INVALID_TOKEN",
          error: cardLookup.error,
        },
        400,
      );
    }

    if (!cardLookup.found || !isAiReviewEligibleCard(cardLookup.card)) {
      return reviewJsonResponse(
        {
          success: false,
          code: "CARD_UNAVAILABLE",
          error: "Review assistant is not available for this card.",
        },
        404,
      );
    }

    const cardLimit = await checkPublicReviewCardLimit(env, publicToken);
    if (!cardLimit.allowed) {
      return reviewJsonResponse(
        {
          success: false,
          code: "RATE_LIMITED",
          error: "Too many requests. Please wait a moment before generating another draft.",
        },
        429,
      );
    }

    const body = bodyResult.data;
    if (body.excludeIds !== undefined) {
      if (!Array.isArray(body.excludeIds)) {
        return reviewJsonResponse(
          {
            success: false,
            code: "INVALID_INPUT",
            error: "excludeIds must be an array.",
          },
          400,
        );
      }
      if (body.excludeIds.length > MAX_REVIEW_EXCLUDE_IDS) {
        return reviewJsonResponse(
          {
            success: false,
            code: "INVALID_INPUT",
            error: `excludeIds cannot exceed ${MAX_REVIEW_EXCLUDE_IDS} items.`,
          },
          400,
        );
      }
    }

    let cleanVisitNonce: string | null = null;
    if (body.visitNonce !== undefined) {
      if (typeof body.visitNonce !== "string" || !VISIT_NONCE_REGEX.test(body.visitNonce)) {
        return reviewJsonResponse(
          {
            success: false,
            code: "INVALID_INPUT",
            error: "Invalid visitNonce format.",
          },
          400,
        );
      }
      cleanVisitNonce = body.visitNonce;
    }

    let resolvedLength: "short" | "long" = "short";
    if (body.length !== undefined) {
      if (body.length !== "short" && body.length !== "long") {
        return reviewJsonResponse(
          {
            success: false,
            code: "INVALID_INPUT",
            error: "length must be 'short' or 'long'.",
          },
          400,
        );
      }
      resolvedLength = body.length;
    }

    const selectionSeed =
      typeof body.language === "string"
        ? await computeReviewSelectionSeed({
            browserId: browserIdCookie,
            publicToken,
            category: cardLookup.card.businessCategory!,
            language: body.language as ReviewLanguage,
            visitNonce: cleanVisitNonce,
          })
        : undefined;

    const engineResult = generateReviewDraft({
      category: cardLookup.card.businessCategory!,
      businessName: cardLookup.card.businessName,
      language: body.language as ReviewLanguage,
      tone: body.tone as ReviewTone | undefined,
      length: resolvedLength,
      aspects: body.aspects as readonly string[] | undefined,
      customerNote: body.customerNote as string | undefined,
      excludeIds: body.excludeIds as readonly string[] | undefined,
      selectionSeed,
    });

    if (!engineResult.ok) {
      if (engineResult.code === "EXCLUSION_EXHAUSTED") {
        return reviewJsonResponse(
          {
            success: false,
            code: engineResult.code,
            error: engineResult.error,
            ...(engineResult.availableCount !== undefined
              ? { availableCount: engineResult.availableCount }
              : {}),
          },
          409,
        );
      }

      return reviewJsonResponse(
        {
          success: false,
          code: engineResult.code,
          error: engineResult.error,
        },
        400,
      );
    }

    return reviewJsonResponse(
      {
        success: true,
        data: {
          template_id: engineResult.templateId,
          draft: engineResult.draft,
          category: engineResult.category,
          language: engineResult.language,
          tone: engineResult.tone,
          length: engineResult.length,
          used_aspects: engineResult.usedAspects,
        },
      },
      200,
    );
  } catch {
    console.error("Failed to generate public review draft.");
    return reviewJsonResponse(
      {
        success: false,
        code: "INTERNAL_ERROR",
        error: "Unable to generate review draft.",
      },
      500,
    );
  }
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
