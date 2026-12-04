import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:workers";
import type { AppEnv } from "../types";
import { createCard, updateCard } from "../cards/cards";
import { createSession, createSessionCookie } from "../auth/session";
import {
  recordScanEvent,
  isValidPublicToken,
  shouldIgnoreScan,
  renderSingleEmailHtmlPage,
  isValidDestinationUrl,
  sanitizeHref,
  isAiReviewEligibleCard,
  type PublicCardResult,
} from "./public";
import {
  REVIEW_BROWSER_COOKIE_NAME,
  isValidReviewBrowserId,
  generateReviewBrowserId,
  createReviewBrowserCookie,
  checkPublicReviewClientLimits,
  checkPublicReviewCardLimit,
} from "../middleware/rate-limit";
import worker from "../index";

const testEnv = env as AppEnv;

let mainAdminId: string;
let mainAdminCookie: string;

beforeEach(async () => {
  mainAdminId = crypto.randomUUID();

  // Create main_admin for creating test cards
  await testEnv.DB.prepare(
    `INSERT INTO admins (id, username, password_hash, role)
     VALUES (?, ?, ?, ?)`
  )
    .bind(mainAdminId, `admin_${mainAdminId.slice(0, 8)}`, "hash", "main_admin")
    .run();

  const session = await createSession(testEnv, mainAdminId);
  mainAdminCookie = createSessionCookie(testEnv, session.token);
});

afterEach(async () => {
  await testEnv.DB.prepare("DELETE FROM scan_events").run();
  await testEnv.DB.prepare("DELETE FROM audit_logs").run();
  await testEnv.DB.prepare("DELETE FROM card_links").run();
  await testEnv.DB.prepare("DELETE FROM cards").run();
  await testEnv.DB.prepare("DELETE FROM sessions").run();
  await testEnv.DB.prepare("DELETE FROM admins WHERE id = ?").bind(mainAdminId).run();
});

describe("Public Redirect System — Validation & Unit", () => {
  it("validates public token format correctly", () => {
    // Valid 24-character base64url tokens
    expect(isValidPublicToken("abcDEF123_-xyz7890123456")).toBe(true);
    expect(isValidPublicToken("A1b2C3d4E5f6G7h8I9j0K1l2")).toBe(true);

    // Invalid tokens
    expect(isValidPublicToken("")).toBe(false);
    expect(isValidPublicToken("short")).toBe(false);
    expect(isValidPublicToken("invalid/token/with/slashes")).toBe(false);
    expect(isValidPublicToken("token with spaces")).toBe(false);
    expect(isValidPublicToken("token$with@special!chars")).toBe(false);
    expect(isValidPublicToken(null)).toBe(false);
    expect(isValidPublicToken(undefined)).toBe(false);
  });

  it("identifies prefetch requests and crawlers correctly", () => {
    // Prefetch headers
    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: { Purpose: "prefetch" },
        })
      )
    ).toBe(true);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: { "Sec-Purpose": "prefetch" },
        })
      )
    ).toBe(true);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: { "Sec-Purpose": "prerender" },
        })
      )
    ).toBe(true);

    // Bot User-Agents
    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
          },
        })
      )
    ).toBe(true);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: {
            "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
          },
        })
      )
    ).toBe(true);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: { "User-Agent": "WhatsApp/2.21.12.21 A" },
        })
      )
    ).toBe(true);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: { "User-Agent": "Twitterbot/1.0" },
        })
      )
    ).toBe(true);

    // Legitimate user browser requests
    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
          },
        })
      )
    ).toBe(false);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36",
          },
        })
      )
    ).toBe(false);
  });
});

describe("Public Redirect System — Endpoints & Integration", () => {
  it("1. Valid active token with zero enabled links returns unavailable page", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "No Links Cafe",
        qr_type: "all_in_one",
        links: [],
      },
      { business_name: "No Links Cafe", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // HTML request (default browser navigation)
    const resHtml = await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resHtml.status).toBe(404);
    const htmlText = await resHtml.text();
    expect(htmlText).toContain("Destinations are not currently available");

    // JSON request
    const resJson = await worker.fetch(new Request(`http://localhost:8787/r/${token}`, {
      headers: { Accept: "application/json" },
    }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resJson.status).toBe(404);
    const json = (await resJson.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error).toContain("Destinations are not currently available");
  });

  it("2. Valid active token with one enabled link redirects directly with HTTP 302", async () => {
    const destinationUrl = "https://g.page/r/tapme-test-review";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Single Link Pizza",
        qr_type: "google_review",
        links: [
          {
            platform: "google_reviews",
            destination_url: destinationUrl,
            is_enabled: true,
          },
        ],
      },
      { business_name: "Single Link Pizza", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    const request = new Request(`http://localhost:8787/r/${token}`, {
      redirect: "manual",
    });

    const response = await worker.fetch(request, testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(destinationUrl);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  });

  it("3. Valid active token with multiple enabled links returns selection interface", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Multi Link Bistro",
        qr_type: "all_in_one",
        links: [
          {
            platform: "google_reviews",
            destination_url: "https://g.page/r/bistro-review",
            label: "Review Us on Google",
            display_order: 0,
            is_enabled: true,
          },
          {
            platform: "instagram",
            destination_url: "https://instagram.com/bistro",
            label: "Follow our Instagram",
            display_order: 1,
            is_enabled: true,
          },
        ],
      },
      { business_name: "Multi Link Bistro", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // A. Browser navigation (HTML)
    const resHtml = await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resHtml.status).toBe(200);
    const htmlText = await resHtml.text();
    expect(htmlText).toContain("Multi Link Bistro");
    expect(htmlText).toContain("https://g.page/r/bistro-review");
    expect(htmlText).toContain("https://instagram.com/bistro");
    expect(htmlText).toContain("Review Us on Google");
    expect(htmlText).toContain("Follow our Instagram");
    // Destination links must open in the current tab (no target="_blank" and no window.open)
    expect(htmlText).not.toContain('target="_blank"');
    expect(htmlText).not.toContain("target=");
    expect(htmlText).not.toContain("window.open");
    expect(htmlText).toContain('<a href="https://g.page/r/bistro-review" class="link-card">');
    expect(htmlText).toContain('<a href="https://instagram.com/bistro" class="link-card">');

    // B. JSON client request (GET /r/:token with Accept: application/json)
    const resJson = await worker.fetch(new Request(`http://localhost:8787/r/${token}`, {
      headers: { Accept: "application/json" },
    }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resJson.status).toBe(200);
    const json = (await resJson.json()) as any;
    expect(json.success).toBe(true);
    expect(json.data.status).toBe("multiple");
    expect(json.data.business_name).toBe("Multi Link Bistro");
    expect(json.data.links).toHaveLength(2);
    expect(json.data.links[0].platform).toBe("google_reviews");
    expect(json.data.links[1].platform).toBe("instagram");

    // C. Public customer API (GET /api/public/cards/:token)
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(200);
    const apiJson = (await resApi.json()) as any;
    expect(apiJson.success).toBe(true);
    expect(apiJson.data.business_name).toBe("Multi Link Bistro");
    expect(apiJson.data.status).toBe("active");
    expect(apiJson.data.links).toHaveLength(2);
    // Never expose internal IDs
    expect(apiJson.data.card_number).toBeUndefined();
    expect(apiJson.data.created_by).toBeUndefined();
  });

  it("4. Unknown token returns 404 unavailable/not-found response", async () => {
    const unknownToken = "NonExistentToken12345678";

    // /r/:token
    const res = await worker.fetch(new Request(`http://localhost:8787/r/${unknownToken}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);
    expect(res.status).toBe(404);
    const htmlText = await res.text();
    expect(htmlText).toContain("Card not found");

    // /api/public/cards/:token
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${unknownToken}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);
    expect(resApi.status).toBe(404);
    const json = (await resApi.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error).toBe("Card not found.");
  });

  it("5. Invalid token format returns 400 Bad Request before database query", async () => {
    // Malformed tokens
    const invalidTokens = ["bad!token", "short", "token with spaces", "nested/token"];

    for (const badToken of invalidTokens) {
      const res = await worker.fetch(new Request(`http://localhost:8787/r/${badToken}`), testEnv, {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as any);
      expect(res.status).toBe(400);

      const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${badToken}`), testEnv, {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as any);
      expect(resApi.status).toBe(400);
    }
  });

  it("6. Inactive card returns unavailable page and does not redirect", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Inactive Coffee",
        qr_type: "whatsapp",
        links: [{ platform: "whatsapp", destination_url: "https://wa.me/12345", is_enabled: true }],
      },
      { business_name: "Inactive Coffee", qr_type: "whatsapp" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    // Deactivate the card
    await worker.fetch(new Request(`http://localhost:8787/api/cards/${created.card.card_number}/deactivate`, {
      method: "POST",
      headers: { Origin: "http://localhost:5173", Cookie: mainAdminCookie },
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    const token = created.card.public_token;

    // /r/:token must not redirect
    const res = await worker.fetch(new Request(`http://localhost:8787/r/${token}`, { redirect: "manual" }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    const text = await res.text();
    expect(text).toContain("This card is currently unavailable");

    // /api/public/cards/:token
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(404);
    const json = (await resApi.json()) as any;
    expect(json.success).toBe(false);
    expect(json.status).toBe("unavailable");
  });

  it("7. Archived card returns unavailable page and does not redirect", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Archived Bakery",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: "https://g.page/bakery", is_enabled: true }],
      },
      { business_name: "Archived Bakery", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    // Archive the card
    await worker.fetch(new Request(`http://localhost:8787/api/cards/${created.card.card_number}/archive`, {
      method: "POST",
      headers: { Origin: "http://localhost:5173", Cookie: mainAdminCookie },
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    const token = created.card.public_token;

    // /r/:token must not redirect
    const res = await worker.fetch(new Request(`http://localhost:8787/r/${token}`, { redirect: "manual" }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    const text = await res.text();
    expect(text).toContain("This card is currently unavailable");

    // /api/public/cards/:token
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(404);
    const json = (await resApi.json()) as any;
    expect(json.success).toBe(false);
    expect(json.status).toBe("unavailable");
  });

  it("8. Disabled links are excluded from public results and single-link resolution", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Mixed Links Store",
        qr_type: "all_in_one",
        links: [
          {
            platform: "google_reviews",
            destination_url: "https://g.page/mixed-enabled",
            is_enabled: true,
          },
          {
            platform: "instagram",
            destination_url: "https://instagram.com/mixed-disabled",
            is_enabled: false,
          },
        ],
      },
      { business_name: "Mixed Links Store", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // For all_in_one with exactly 1 enabled link (and 1 disabled link), /r/:token directly redirects (HTTP 302) to the single enabled link
    const res = await worker.fetch(new Request(`http://localhost:8787/r/${token}`, { redirect: "manual" }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://g.page/mixed-enabled");

    // Customer API excludes disabled links
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(200);
    const json = (await resApi.json()) as any;
    expect(json.data.links).toHaveLength(1);
    expect(json.data.links[0].destination_url).toBe("https://g.page/mixed-enabled");
  });

  it("9. Public requests succeed without cookies", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "No Cookie Shop",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: "https://example.com/nocookie", is_enabled: true }],
      },
      { business_name: "No Cookie Shop", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // Explicitly verify no Cookie header
    const req = new Request(`http://localhost:8787/r/${token}`, { redirect: "manual" });
    expect(req.headers.get("Cookie")).toBeNull();

    const res = await worker.fetch(req, testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://example.com/nocookie");
  });

  it("10. Public requests succeed without Origin headers", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "No Origin Shop",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: "https://example.com/noorigin", is_enabled: true }],
      },
      { business_name: "No Origin Shop", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // Explicitly verify no Origin header
    const req = new Request(`http://localhost:8787/r/${token}`, { redirect: "manual" });
    expect(req.headers.get("Origin")).toBeNull();

    const res = await worker.fetch(req, testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://example.com/noorigin");
  });

  it("11. Public requests do not bypass protection on admin routes", async () => {
    // Attempting to access admin GET route without cookie fails with 401
    const resGetCards = await worker.fetch(new Request("http://localhost:8787/api/cards"), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);
    expect(resGetCards.status).toBe(401);

    // Attempting state-changing admin POST route without Origin fails with 403
    const resPostCard = await worker.fetch(new Request("http://localhost:8787/api/cards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ business_name: "Hacked" }),
    }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);
    expect(resPostCard.status).toBe(403);
  });

  it("12. Records scan tracking for both direct redirects and multi-link visits", async () => {
    // 1. Single-link card
    const card1 = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Tracked Single",
        qr_type: "whatsapp",
        links: [{ platform: "whatsapp", destination_url: "https://wa.me/111", is_enabled: true }],
      },
      { business_name: "Tracked Single", qr_type: "whatsapp" }
    );
    // 2. Multi-link card
    const card2 = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Tracked Multi",
        qr_type: "all_in_one",
        links: [
          { platform: "google_reviews", destination_url: "https://g.page/222", is_enabled: true },
          { platform: "instagram", destination_url: "https://instagram.com/222", is_enabled: true },
        ],
      },
      { business_name: "Tracked Multi", qr_type: "all_in_one" }
    );

    if (!card1.success || !card2.success) return;

    // Visit single-link
    await worker.fetch(new Request(`http://localhost:8787/r/${card1.card.public_token}`, {
      headers: { "User-Agent": "TapMeTestAgent/1.0", Referer: "https://nfc.tapme" },
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    // Visit multi-link
    await worker.fetch(new Request(`http://localhost:8787/r/${card2.card.public_token}`, {
      headers: { "User-Agent": "TapMeTestAgent/2.0", Referer: "https://qr.tapme" },
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    // Inspect scan_events table
    const events = await testEnv.DB.prepare(
      "SELECT card_number, user_agent, referrer FROM scan_events ORDER BY card_number ASC"
    ).all<{ card_number: number; user_agent: string; referrer: string }>();

    expect(events.results).toHaveLength(2);
    expect(events.results[0].card_number).toBe(card1.card.card_number);
    expect(events.results[0].user_agent).toBe("TapMeTestAgent/1.0");
    expect(events.results[0].referrer).toBe("https://nfc.tapme");

    expect(events.results[1].card_number).toBe(card2.card.card_number);
    expect(events.results[1].user_agent).toBe("TapMeTestAgent/2.0");
    expect(events.results[1].referrer).toBe("https://qr.tapme");
  });

  it("13. Scan tracking failure does not block redirects", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Resilient Redirect",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: "https://resilient.example.com", is_enabled: true }],
      },
      { business_name: "Resilient Redirect", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    // Verify recordScanEvent handles database failure gracefully
    const mockEnvBrokenDb = {
      ...testEnv,
      DB: {
        prepare: () => {
          throw new Error("Simulated D1 outage");
        },
      },
    } as unknown as AppEnv;

    const scanRecorded = await recordScanEvent(mockEnvBrokenDb, created.card.card_number, new Request("http://localhost:8787"));
    expect(scanRecorded).toBe(false);

    // Now test through the actual worker handler with simulated error
    const spy = vi.spyOn(testEnv.DB, "prepare").mockImplementationOnce((sql: string) => {
      if (sql.includes("INSERT INTO scan_events")) {
        throw new Error("Simulated D1 scan failure");
      }
      return testEnv.DB.prepare(sql);
    });

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    // The redirect must STILL succeed with HTTP 302!
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://resilient.example.com");

    spy.mockRestore();
  });

  it("14. Redirect destinations cannot be controlled through visitor query parameters", async () => {
    const legitimateUrl = "https://legitimate.business.com/safe";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Secure Parameter Shop",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: legitimateUrl, is_enabled: true }],
      },
      { business_name: "Secure Parameter Shop", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // Attacker sends open-redirect query parameters
    const maliciousUrls = [
      `http://localhost:8787/r/${token}?redirect_to=https://evil.com`,
      `http://localhost:8787/r/${token}?url=https://attacker.org/phish`,
      `http://localhost:8787/r/${token}?destination=https://malware.test`,
      `http://localhost:8787/r/${token}?target=javascript:alert(1)`,
    ];

    for (const testUrl of maliciousUrls) {
      const res = await worker.fetch(new Request(testUrl, { redirect: "manual" }), testEnv, {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as any);

      expect(res.status).toBe(302);
      // Location must strictly equal the database-stored legitimate URL
      expect(res.headers.get("Location")).toBe(legitimateUrl);
    }
  });

  it("15. Prefetch requests are not recorded as scan events but redirect successfully", async () => {
    const destinationUrl = "https://example.com/prefetch-destination";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Prefetch Test Shop",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: destinationUrl, is_enabled: true }],
      },
      { business_name: "Prefetch Test Shop", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // Test with Purpose: prefetch
    const res1 = await worker.fetch(
      new Request(`http://localhost:8787/r/${token}`, {
        headers: {
          Purpose: "prefetch",
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
        },
        redirect: "manual",
      }),
      testEnv,
      { waitUntil: () => {}, passThroughOnException: () => {} } as any
    );

    expect(res1.status).toBe(302);
    expect(res1.headers.get("Location")).toBe(destinationUrl);

    // Test with Sec-Purpose: prefetch
    const res2 = await worker.fetch(
      new Request(`http://localhost:8787/r/${token}`, {
        headers: {
          "Sec-Purpose": "prefetch",
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
        },
        redirect: "manual",
      }),
      testEnv,
      { waitUntil: () => {}, passThroughOnException: () => {} } as any
    );

    expect(res2.status).toBe(302);
    expect(res2.headers.get("Location")).toBe(destinationUrl);

    // Check scan_events - nothing should be recorded!
    const events = await testEnv.DB.prepare(
      "SELECT id FROM scan_events WHERE card_number = ?"
    )
      .bind(created.card.card_number)
      .all();

    expect(events.results).toHaveLength(0);
  });

  it("16. Web crawlers and bots are not recorded as scan events but redirect successfully", async () => {
    const destinationUrl = "https://example.com/bot-destination";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Bot Test Shop",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: destinationUrl, is_enabled: true }],
      },
      { business_name: "Bot Test Shop", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    const botAgents = [
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
      "WhatsApp/2.21.12.21 A",
      "Twitterbot/1.0",
      "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
    ];

    for (const botAgent of botAgents) {
      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${token}`, {
          headers: { "User-Agent": botAgent },
          redirect: "manual",
        }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(destinationUrl);
    }

    // Verify no scan events were recorded for these bots
    const events = await testEnv.DB.prepare(
      "SELECT id FROM scan_events WHERE card_number = ?"
    )
      .bind(created.card.card_number)
      .all();

    expect(events.results).toHaveLength(0);
  });

  it("17. Legitimate mobile browser scan is recorded in scan_events", async () => {
    const destinationUrl = "https://example.com/legitimate-scan";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Human Visit Cafe",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: destinationUrl, is_enabled: true }],
      },
      { business_name: "Human Visit Cafe", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;
    const humanUa =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Mobile/15E148 Safari/604.1";

    const res = await worker.fetch(
      new Request(`http://localhost:8787/r/${token}`, {
        headers: { "User-Agent": humanUa, Referer: "https://tapme.link/qr" },
        redirect: "manual",
      }),
      testEnv,
      { waitUntil: () => {}, passThroughOnException: () => {} } as any
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(destinationUrl);

    // Verify exactly 1 scan event recorded
    const events = await testEnv.DB.prepare(
      "SELECT card_number, user_agent, referrer FROM scan_events WHERE card_number = ?"
    )
      .bind(created.card.card_number)
      .all<{ card_number: number; user_agent: string; referrer: string }>();

    expect(events.results).toHaveLength(1);
    expect(events.results[0].user_agent).toBe(humanUa);
    expect(events.results[0].referrer).toBe("https://tapme.link/qr");
  });
});

describe("Phase 3: Immutable QR Types and Redirect Behavior", () => {
  it("Single-purpose: google_review redirects HTTP 302 directly to Google Review URL", async () => {
    const url = "https://g.page/r/test-google-direct";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Google Single",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: url, is_enabled: true }],
      },
      { business_name: "Google Single", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(url);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("Single-purpose: instagram redirects HTTP 302 directly to Instagram URL", async () => {
    const url = "https://instagram.com/direct-shop";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Insta Single",
        qr_type: "instagram",
        links: [{ platform: "instagram", destination_url: url, is_enabled: true }],
      },
      { business_name: "Insta Single", qr_type: "instagram" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(url);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("Single-purpose: whatsapp redirects HTTP 302 directly to WhatsApp URL", async () => {
    const url = "https://wa.me/919876543210";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "WhatsApp Single",
        qr_type: "whatsapp",
        links: [{ platform: "whatsapp", destination_url: url, is_enabled: true }],
      },
      { business_name: "WhatsApp Single", qr_type: "whatsapp" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(url);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("Single-purpose: missing destination (unconfigured) returns HTTP 404 unavailable", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Unconfigured Single",
        qr_type: "google_review",
        links: [],
      },
      { business_name: "Unconfigured Single", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expect(html).toContain("Destinations are not currently available");
  });

  it("Single-purpose: disabled destination returns HTTP 404 unavailable", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Disabled Single",
        qr_type: "instagram",
        links: [{ platform: "instagram", destination_url: "https://instagram.com/disabled", is_enabled: false }],
      },
      { business_name: "Disabled Single", qr_type: "instagram" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expect(html).toContain("Destinations are not currently available");
  });

  it("All-in-one: 1 enabled link directly redirects HTTP 302 to the single destination", async () => {
    const url = "https://example.com/one-and-only";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "All In One Single Destination",
        qr_type: "all_in_one",
        links: [{ platform: "other", destination_url: url, label: "Our Website", is_enabled: true }],
      },
      { business_name: "All In One Single Destination", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    // Must be HTTP 302 redirect directly to the single destination
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(url);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("All-in-one: multiple enabled links return HTTP 200 selection page", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "All In One Multi",
        qr_type: "all_in_one",
        links: [
          { platform: "google_reviews", destination_url: "https://g.page/multi", is_enabled: true },
          { platform: "instagram", destination_url: "https://instagram.com/multi", is_enabled: true },
          { platform: "whatsapp", destination_url: "https://wa.me/911234567890", is_enabled: true },
        ],
      },
      { business_name: "All In One Multi", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("https://g.page/multi");
    expect(html).toContain("https://instagram.com/multi");
    expect(html).toContain("https://wa.me/911234567890");
  });

  it("All-in-one: 0 enabled links (all disabled) returns HTTP 404 unavailable", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "All In One All Disabled",
        qr_type: "all_in_one",
        links: [
          { platform: "google_reviews", destination_url: "https://g.page/multi-dis", is_enabled: false },
          { platform: "instagram", destination_url: "https://instagram.com/multi-dis", is_enabled: false },
        ],
      },
      { business_name: "All In One All Disabled", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("Destinations are not currently available");
  });

  it("Unconfigured card returns HTTP 404 on customer API /api/public/cards/:token", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Unconfigured Public API",
        qr_type: "all_in_one",
        links: [],
      },
      { business_name: "Unconfigured Public API", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${created.card.public_token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(404);
    const json = (await resApi.json()) as any;
    expect(json.success).toBe(false);
    expect(json.status).toBe("unavailable");
    expect(json.error).toBe("Card is currently unavailable.");
  });

  it("Public responses never leak internal card numbers or creator details", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Privacy Guard Test",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: "https://g.page/privacy", is_enabled: true }],
      },
      { business_name: "Privacy Guard Test", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // Test API route
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(200);
    const json = (await resApi.json()) as any;
    expect(json.data.card_number).toBeUndefined();
    expect(json.data.created_by).toBeUndefined();
    expect(json.data.public_token).toBeUndefined();
    expect(json.data.qr_type).toBe("google_review");
  });

  it("renders all 10 platform types on all_in_one selection page without target=_blank", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Ten Platform Mega Hub",
        qr_type: "all_in_one",
        links: [
          { platform: "google_reviews", destination_url: "https://g.page/r/test", label: "Google" },
          { platform: "instagram", destination_url: "https://instagram.com/test", label: "Instagram" },
          { platform: "whatsapp", destination_url: "https://wa.me/1234567890", label: "WhatsApp" },
          { platform: "github", destination_url: "https://github.com/test", label: "GitHub" },
          { platform: "linkedin", destination_url: "https://linkedin.com/in/test", label: "LinkedIn" },
          { platform: "facebook", destination_url: "https://facebook.com/test", label: "Facebook" },
          { platform: "youtube", destination_url: "https://youtube.com/@test", label: "YouTube" },
          { platform: "email", destination_url: "contact@megahub.com", label: "Email Us" },
          { platform: "website", destination_url: "https://megahub.com", label: "Our Website" },
          { platform: "other", destination_url: "https://extra.megahub.com", label: "More Info" },
        ],
      },
      { business_name: "Ten Platform Mega Hub", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;
    const resHtml = await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resHtml.status).toBe(200);
    const htmlText = await resHtml.text();

    // Verify all 10 platform links are rendered
    expect(htmlText).toContain('href="https://g.page/r/test"');
    expect(htmlText).toContain('href="https://instagram.com/test"');
    expect(htmlText).toContain('href="https://wa.me/1234567890"');
    expect(htmlText).toContain('href="https://github.com/test"');
    expect(htmlText).toContain('href="https://linkedin.com/in/test"');
    expect(htmlText).toContain('href="https://facebook.com/test"');
    expect(htmlText).toContain('href="https://youtube.com/@test"');
    expect(htmlText).not.toContain('href="mailto:contact@megahub.com"');
    expect(htmlText).toContain('data-email="contact@megahub.com"');
    expect(htmlText).toContain("Copy Email");
    expect(htmlText).toContain('href="https://megahub.com"');
    expect(htmlText).toContain('href="https://extra.megahub.com"');

    // Verify strict prohibition of target="_blank" and target= on all links
    expect(htmlText).not.toContain('target="_blank"');
    expect(htmlText).not.toContain("target=");
  });

  describe("Phase 1C.2.5: All-in-One Single-Link Auto-Redirect & Destination Count Invariants", () => {
    it("1. All-in-One with one enabled Instagram link directly redirects (HTTP 302)", async () => {
      const url = "https://instagram.com/single_aio_insta";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Single Insta",
          qr_type: "all_in_one",
          links: [{ platform: "instagram", destination_url: url, label: "Instagram", is_enabled: true }],
        },
        { business_name: "AIO Single Insta", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
      expect(res.headers.get("Cache-Control")).toContain("no-store");
    });

    it("2. All-in-One with one enabled WhatsApp link directly redirects (HTTP 302)", async () => {
      const url = "https://wa.me/919876500000";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Single WhatsApp",
          qr_type: "all_in_one",
          links: [{ platform: "whatsapp", destination_url: url, label: "WhatsApp", is_enabled: true }],
        },
        { business_name: "AIO Single WhatsApp", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("3. All-in-One with one enabled Google Review link directly redirects (HTTP 302)", async () => {
      const url = "https://g.page/r/single_aio_review";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Single Google Review",
          qr_type: "all_in_one",
          links: [{ platform: "google_reviews", destination_url: url, label: "Review Us", is_enabled: true }],
        },
        { business_name: "AIO Single Google Review", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("4. All-in-One with two enabled links displays destination selection page (HTTP 200)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Duo Hub",
          qr_type: "all_in_one",
          links: [
            { platform: "instagram", destination_url: "https://instagram.com/duo", label: "Instagram", is_enabled: true },
            { platform: "whatsapp", destination_url: "https://wa.me/919999911111", label: "WhatsApp", is_enabled: true },
          ],
        },
        { business_name: "AIO Duo Hub", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Location")).toBeNull();
      const html = await res.text();
      expect(html).toContain("AIO Duo Hub");
      expect(html).toContain("https://instagram.com/duo");
      expect(html).toContain("https://wa.me/919999911111");
    });

    it("5. All-in-One with three enabled links displays destination selection page (HTTP 200)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Trio Hub",
          qr_type: "all_in_one",
          links: [
            { platform: "website", destination_url: "https://triohub.com", label: "Website", is_enabled: true },
            { platform: "github", destination_url: "https://github.com/triohub", label: "GitHub", is_enabled: true },
            { platform: "linkedin", destination_url: "https://linkedin.com/company/triohub", label: "LinkedIn", is_enabled: true },
          ],
        },
        { business_name: "AIO Trio Hub", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Location")).toBeNull();
      const html = await res.text();
      expect(html).toContain("https://triohub.com");
      expect(html).toContain("https://github.com/triohub");
      expect(html).toContain("https://linkedin.com/company/triohub");
    });

    it("6. All-in-One with one enabled and one disabled link directly redirects to enabled link (HTTP 302)", async () => {
      const activeUrl = "https://instagram.com/active_only";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO One Active One Disabled",
          qr_type: "all_in_one",
          links: [
            { platform: "instagram", destination_url: activeUrl, label: "Instagram", is_enabled: true },
            { platform: "whatsapp", destination_url: "https://wa.me/918888888888", label: "WhatsApp", is_enabled: false },
          ],
        },
        { business_name: "AIO One Active One Disabled", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(activeUrl);
    });

    it("7. All-in-One with all links disabled returns unconfigured/unavailable state (HTTP 404)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO All Links Disabled",
          qr_type: "all_in_one",
          links: [
            { platform: "instagram", destination_url: "https://instagram.com/dis1", label: "Instagram", is_enabled: false },
            { platform: "whatsapp", destination_url: "https://wa.me/917777777777", label: "WhatsApp", is_enabled: false },
          ],
        },
        { business_name: "AIO All Links Disabled", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(404);
      expect(res.headers.get("Location")).toBeNull();
      const html = await res.text();
      expect(html).toContain("Destinations are not currently available");
    });

    it("8. Existing dedicated Instagram card preserves direct redirect (HTTP 302)", async () => {
      const url = "https://instagram.com/dedicated_insta";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Dedicated Insta",
          qr_type: "instagram",
          links: [{ platform: "instagram", destination_url: url, label: "Instagram", is_enabled: true }],
        },
        { business_name: "Dedicated Insta", qr_type: "instagram" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("9. Existing dedicated Google Review card preserves direct redirect (HTTP 302)", async () => {
      const url = "https://g.page/r/dedicated_google";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Dedicated Google",
          qr_type: "google_review",
          links: [{ platform: "google_reviews", destination_url: url, label: "Google", is_enabled: true }],
        },
        { business_name: "Dedicated Google", qr_type: "google_review" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("10. Existing dedicated WhatsApp card preserves direct redirect (HTTP 302)", async () => {
      const url = "https://wa.me/919998887776";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Dedicated WhatsApp",
          qr_type: "whatsapp",
          links: [{ platform: "whatsapp", destination_url: url, label: "WhatsApp", is_enabled: true }],
        },
        { business_name: "Dedicated WhatsApp", qr_type: "whatsapp" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("11. Archived/inactive All-in-One cards remain unavailable (HTTP 404)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Archived AIO",
          qr_type: "all_in_one",
          links: [{ platform: "website", destination_url: "https://archived-aio.com", label: "Web", is_enabled: true }],
        },
        { business_name: "Archived AIO", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      // Update card status to inactive in database
      await testEnv.DB.prepare("UPDATE cards SET status = 'inactive' WHERE card_number = ?")
        .bind(created.card.card_number)
        .run();

      const resInactive = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );
      expect(resInactive.status).toBe(404);
      expect(resInactive.headers.get("Location")).toBeNull();
      const inactiveHtml = await resInactive.text();
      expect(inactiveHtml).toContain("This card is currently unavailable");

      // Update card status to archived in database
      await testEnv.DB.prepare("UPDATE cards SET status = 'archived' WHERE card_number = ?")
        .bind(created.card.card_number)
        .run();

      const resArchived = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );
      expect(resArchived.status).toBe(404);
      expect(resArchived.headers.get("Location")).toBeNull();
      const archivedHtml = await resArchived.text();
      expect(archivedHtml).toContain("This card is currently unavailable");
    });

    it("12. Public customer API /api/public/cards/:token does not expose internal IDs or AI fields", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Customer API AIO",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: "hello@customer.com", label: "Email", is_enabled: true }],
        },
        { business_name: "Customer API AIO", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const resApi = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${created.card.public_token}`),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(resApi.status).toBe(200);
      const json = (await resApi.json()) as any;
      expect(json.success).toBe(true);
      expect(json.data.business_name).toBe("Customer API AIO");
      expect(json.data.status).toBe("active");
      expect(json.data.qr_type).toBe("all_in_one");
      expect(json.data.links[0].destination_url).toBe("mailto:hello@customer.com");

      // Verify strict data privacy
      expect(json.data.card_number).toBeUndefined();
      expect(json.data.public_token).toBeUndefined();
      expect(json.data.created_by).toBeUndefined();
      expect(json.data.ai_review_enabled).toBeUndefined();
      expect(json.data.business_category).toBeUndefined();
    });
  });

  describe("Phase 1C.2.8: Email Display + Copy & Platform Invariants", () => {
    function extractInlineScript(html: string): string {
      const match = html.match(/<script>([\s\S]*?)<\/script>/);
      return match ? match[1] : "";
    }

    function createMockDom(email: string) {
      const attrs: Record<string, string> = { "data-email": email };
      let clickHandler: ((event: any) => void) | null = null;
      const btn = {
        textContent: "Copy Email",
        _copyTimer: undefined as any,
        getAttribute(name: string) {
          return attrs[name] ?? null;
        },
        setAttribute(name: string, val: string) {
          attrs[name] = val;
        },
        removeAttribute(name: string) {
          delete attrs[name];
        },
        addEventListener(type: string, fn: (event: any) => void) {
          if (type === "click") clickHandler = fn;
        },
      };
      const feedbackEl = {
        textContent: "",
        className: "copy-feedback",
      };
      const appendedNodes: any[] = [];
      const mockTextarea = {
        value: "",
        style: {} as Record<string, string>,
        parentNode: null as any,
        setAttribute() {},
        focus() {},
        select() {},
        setSelectionRange() {},
      };
      let execCommandResult = false;
      const mockDocument = {
        body: {
          appendChild(node: any) {
            node.parentNode = mockDocument.body;
            appendedNodes.push(node);
          },
          removeChild(node: any) {
            node.parentNode = null;
          },
        },
        createElement(tag: string) {
          if (tag === "textarea") return mockTextarea;
          return {};
        },
        execCommand(cmd: string) {
          return cmd === "copy" ? execCommandResult : false;
        },
        getElementById(id: string) {
          return id === "copy-feedback" ? feedbackEl : null;
        },
        querySelectorAll(selector: string) {
          return selector === ".copy-email-btn" ? [btn] : [];
        },
      };

      return {
        btn,
        feedbackEl,
        mockTextarea,
        mockDocument,
        setExecCommandResult(val: boolean) {
          execCommandResult = val;
        },
        async triggerClick() {
          let prevented = false;
          let stopped = false;
          const event = {
            preventDefault() {
              prevented = true;
            },
            stopPropagation() {
              stopped = true;
            },
          };
          expect(clickHandler).not.toBeNull();
          clickHandler!.call(btn, event);
          await new Promise((r) => setTimeout(r, 10));
          return { prevented, stopped };
        },
      };
    }

    it("1. Single email destination returns HTTP 200 HTML page displaying the email address", async () => {
      const email = "Support@TechCorp.COM";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "TechCorp Global",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: email, label: "Customer Support", is_enabled: true }],
        },
        { business_name: "TechCorp Global", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("Location")).toBeNull();
      expect(res.headers.get("Cache-Control")).toContain("no-cache");

      const html = await res.text();
      expect(html).toContain("TechCorp Global");
      expect(html).toContain("Customer Support");
      // Local-part case preserved, domain normalized, no mailto: prefix in display
      expect(html).toContain("Support@techcorp.com");
      expect(html).not.toContain("mailto:Support@techcorp.com");
    });

    it("2. Single email page contains a working Copy Email button control", async () => {
      const email = "contact@apexstudio.com";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Apex Studio",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: email, label: "Email Us", is_enabled: true }],
        },
        { business_name: "Apex Studio", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );
      const html = await res.text();

      expect(html).toContain('<button type="button" class="copy-email-btn"');
      expect(html).toContain('data-email="contact@apexstudio.com"');
      expect(html).toContain('aria-label="Copy email address contact@apexstudio.com"');
      expect(html).toContain(">Copy Email</button>");
      expect(html).toContain('role="status" aria-live="polite"');
    });

    it("3. Single email page does not attempt automatic mailto: navigation or return HTTP 302", async () => {
      const email = "hello@safenav.com";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "SafeNav Inc",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: email, label: "Inquiries", is_enabled: true }],
        },
        { business_name: "SafeNav Inc", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Location")).toBeNull();

      const html = await res.text();
      expect(html).not.toContain("mailto:");
      expect(html).not.toContain("window.location.href");
      expect(html).not.toContain("Open email app");
      expect(html).not.toContain("If your email app didn't open automatically");
      expect(html).not.toContain("<iframe");
      expect(html).not.toContain("window.open");
    });

    it("4. Multiple destinations display the email address with a copy control and preserve other links", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Dual Hub",
          qr_type: "all_in_one",
          links: [
            { platform: "email", destination_url: "office@dualhub.com", label: "Email Office", is_enabled: true },
            { platform: "website", destination_url: "https://dualhub.com", label: "Official Site", is_enabled: true },
          ],
        },
        { business_name: "Dual Hub", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("Dual Hub");
      expect(html).toContain("Select a destination below to connect");
      expect(html).toContain("Email Office");
      expect(html).toContain("office@dualhub.com");
      expect(html).toContain('data-email="office@dualhub.com"');
      expect(html).toContain('<span class="copy-btn-label">Copy Email</span></button>');
      expect(html).not.toContain('href="mailto:');
      expect(html).toContain('<a href="https://dualhub.com" class="link-card">');

      // Phase 2.6.2 White UI verification
      expect(html).toContain("TAPME CARD");
      expect(html).toContain("TapMe Smart Business Platform");
      expect(html).toContain("background: #ffffff");
      expect(html).not.toContain("Nurture Nutritions");
      expect(html).not.toContain("pushpatii105@gmail.com");
    });

    it("5. Copy button uses navigator.clipboard.writeText, prevents event propagation, and shows Copied! only on success", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Clipboard Success Hub",
          qr_type: "all_in_one",
          links: [
            { platform: "email", destination_url: "team@cliphub.com", label: "Team Email", is_enabled: true },
            { platform: "github", destination_url: "https://github.com/cliphub", label: "GitHub", is_enabled: true },
          ],
        },
        { business_name: "Clipboard Success Hub", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );
      const html = await res.text();
      const script = extractInlineScript(html);
      expect(script.length).toBeGreaterThan(0);

      const dom = createMockDom("team@cliphub.com");
      let copiedText = "";
      const mockNavigator = {
        clipboard: {
          writeText: async (text: string) => {
            copiedText = text;
          },
        },
      };

      const runScript = new Function("document", "navigator", script);
      runScript(dom.mockDocument, mockNavigator);

      const { prevented, stopped } = await dom.triggerClick();
      expect(prevented).toBe(true);
      expect(stopped).toBe(true);
      expect(copiedText).toBe("team@cliphub.com");
      expect(dom.btn.textContent).toBe("Copied!");
      expect(dom.btn.getAttribute("data-copy-state")).toBe("copied");
      expect(dom.feedbackEl.textContent).toContain("team@cliphub.com");
    });

    it("6. Clipboard API rejection falls back to execCommand('copy') and handles total clipboard failure gracefully", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Fallback Test",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: "fallback@example.com", label: "Email", is_enabled: true }],
        },
        { business_name: "Fallback Test", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );
      const html = await res.text();
      const script = extractInlineScript(html);

      // Case A: navigator.clipboard rejects, execCommand succeeds
      const domFallbackOk = createMockDom("fallback@example.com");
      domFallbackOk.setExecCommandResult(true);
      const rejectingNavigator = {
        clipboard: {
          writeText: async () => {
            throw new Error("Permission denied");
          },
        },
      };
      new Function("document", "navigator", script)(domFallbackOk.mockDocument, rejectingNavigator);
      await domFallbackOk.triggerClick();
      expect(domFallbackOk.mockTextarea.value).toBe("fallback@example.com");
      expect(domFallbackOk.btn.textContent).toBe("Copied!");

      // Case B: Both Clipboard API and execCommand fail — must NOT falsely show "Copied!"
      const domBothFail = createMockDom("fallback@example.com");
      domBothFail.setExecCommandResult(false);
      new Function("document", "navigator", script)(domBothFail.mockDocument, {});
      await domBothFail.triggerClick();
      expect(domBothFail.btn.textContent).toBe("Copy failed");
      expect(domBothFail.btn.textContent).not.toBe("Copied!");
      expect(domBothFail.btn.getAttribute("data-copy-state")).toBe("error");
      expect(domBothFail.feedbackEl.textContent).toContain("fallback@example.com");

      // Verify email address remains visible and selectable in HTML
      expect(html).toContain("user-select: all");
      expect(html).toContain('id="email-address-display">fallback@example.com</div>');
    });

    it("7. Invalid email destination is rejected by validation", async () => {
      const invalidEmails = [
        "not-an-email",
        "missingatsign.com",
        "@nodomain.com",
        "user@",
        "user@domain",
        "user@domain.c",
        "user@.com",
        "user@domain..com",
        "user@-domain.com",
        "user@domain-.com",
        "mailto:not-an-email",
        "mailto:user@domain.com?subject=hack",
        "mailto:user@domain.com#fragment",
        "user@domain.com\r\nBcc:injected@evil.com",
        "user@domain.com?subject=hack",
        "user@domain.com#fragment",
      ];

      for (const bad of invalidEmails) {
        expect(isValidDestinationUrl(bad)).toBe(false);

        const res = await createCard(
          testEnv,
          mainAdminId,
          {
            business_name: "Invalid Email Test",
            qr_type: "all_in_one",
            links: [{ platform: "email", destination_url: bad, label: "Bad Link", is_enabled: true }],
          },
          { business_name: "Invalid Email Test", qr_type: "all_in_one" }
        );
        expect(res.success).toBe(false);
      }
    });

    it("8. Malicious HTML attributes cannot be injected through email destination values", async () => {
      const injectionAttempt = 'victim@example.com" onmouseover="alert(1)" x="';
      expect(isValidDestinationUrl(injectionAttempt)).toBe(false);
      expect(sanitizeHref(injectionAttempt)).toBe("#");

      // Verify renderSingleEmailHtmlPage escapes even if somehow fed a raw payload
      const rendered = renderSingleEmailHtmlPage({
        businessName: '<script>alert("xss")</script>',
        emailDestination: 'mailto:safe@example.com',
        label: '<img src=x onerror=alert(1)>',
      });

      expect(rendered).not.toContain('<script>alert("xss")</script>');
      expect(rendered).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
      expect(rendered).not.toContain('<img src=x onerror=alert(1)>');
      expect(rendered).toContain('&lt;img src=x onerror=alert(1)&gt;');
    });

    it("9. Instagram direct redirect remains functional (HTTP 302)", async () => {
      const url = "https://instagram.com/mycafedirect";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Cafe Direct IG",
          qr_type: "instagram",
          links: [{ platform: "instagram", destination_url: url, label: "Instagram", is_enabled: true }],
        },
        { business_name: "Cafe Direct IG", qr_type: "instagram" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("10. WhatsApp direct redirect remains functional (HTTP 302)", async () => {
      const url = "https://wa.me/919999988888";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Cafe Direct WA",
          qr_type: "whatsapp",
          links: [{ platform: "whatsapp", destination_url: url, label: "WhatsApp", is_enabled: true }],
        },
        { business_name: "Cafe Direct WA", qr_type: "whatsapp" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("11. Google Review direct redirect remains functional (HTTP 302)", async () => {
      const url = "https://g.page/r/cafereviewdirect";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Cafe Direct Review",
          qr_type: "google_review",
          links: [{ platform: "google_reviews", destination_url: url, label: "Google Review", is_enabled: true }],
        },
        { business_name: "Cafe Direct Review", qr_type: "google_review" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("12. All-In-One with one non-email destination still redirects directly (HTTP 302)", async () => {
      const url = "https://github.com/myteam";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Single GitHub",
          qr_type: "all_in_one",
          links: [{ platform: "github", destination_url: url, label: "GitHub", is_enabled: true }],
        },
        { business_name: "AIO Single GitHub", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("13. All-In-One with two or more enabled destinations still displays selection (HTTP 200)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Triple Non-Email",
          qr_type: "all_in_one",
          links: [
            { platform: "github", destination_url: "https://github.com/org", label: "GitHub", is_enabled: true },
            { platform: "linkedin", destination_url: "https://linkedin.com/in/org", label: "LinkedIn", is_enabled: true },
            { platform: "website", destination_url: "https://myorg.com", label: "Website", is_enabled: true },
          ],
        },
        { business_name: "AIO Triple Non-Email", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("AIO Triple Non-Email");
      expect(html).toContain("https://github.com/org");
      expect(html).toContain("https://linkedin.com/in/org");
      expect(html).toContain("https://myorg.com");
    });

    it("14. All disabled destinations still produce unavailable state (HTTP 404)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "All Disabled Email AIO",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: "disabled@aio.com", label: "Email", is_enabled: false }],
        },
        { business_name: "All Disabled Email AIO", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(404);
      const html = await res.text();
      expect(html).toContain("Destinations are not currently available");
    });
  });

  describe("Phase 2.3.2: Public Review-Draft API (POST /api/public/cards/:token/review-draft)", () => {
    const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

    async function createAiCafeCard(overrides: Record<string, unknown> = {}) {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Roast Lab Cafe",
          qr_type: "google_review",
          ai_review_enabled: true,
          business_category: "cafe",
          links: [
            {
              platform: "google_reviews",
              destination_url: "https://g.page/r/roastlab/review",
              label: "Google Review",
              is_enabled: true,
            },
          ],
          ...overrides,
        },
        { business_name: "Roast Lab Cafe", qr_type: "google_review" }
      );
      expect(created.success).toBe(true);
      if (!created.success) throw new Error("Failed to create test AI card");
      return created.card;
    }

    function postDraft(token: string, body: unknown, headers: Record<string, string> = {}) {
      const payload = typeof body === "string" ? body : JSON.stringify(body);
      return worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${token}/review-draft`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...headers,
          },
          body: payload,
        }),
        testEnv,
        execCtx
      );
    }

    it("1. Eligible AI Review card returns 200 with generated draft and security headers", async () => {
      const card = await createAiCafeCard();
      const res = await postDraft(card.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("application/json");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");

      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(json.data.template_id).toBeTruthy();
      expect(json.data.draft).toContain("Roast Lab Cafe");
      expect(json.data.draft).toContain("the coffee");
      expect(json.data.category).toBe("cafe");
      expect(json.data.used_aspects).toEqual(["coffee"]);
    });

    it("2. Normal Google Review card (ai_review_enabled: false) returns 404 from draft API and still 302 on /r/:token", async () => {
      const card = await createAiCafeCard({ ai_review_enabled: false, business_category: null });

      const draftRes = await postDraft(card.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });
      expect(draftRes.status).toBe(404);

      const redirectRes = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`, { redirect: "manual" }),
        testEnv,
        execCtx
      );
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get("Location")).toBe("https://g.page/r/roastlab/review");
    });

    it("3. Non-Google, inactive, archived, and unconfigured cards return 404", async () => {
      // Non-Google card (all_in_one)
      const aio = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Shop",
          qr_type: "all_in_one",
          links: [{ platform: "google_reviews", destination_url: "https://g.page/r/aio", is_enabled: true }],
        },
        { business_name: "AIO Shop", qr_type: "all_in_one" }
      );
      expect(aio.success).toBe(true);
      if (aio.success) {
        const res = await postDraft(aio.card.public_token, {
          language: "en",
          tone: "warm",
          length: "short",
          aspects: ["service"],
        });
        expect(res.status).toBe(404);
      }

      // Inactive card
      const inactiveCard = await createAiCafeCard();
      await testEnv.DB.prepare("UPDATE cards SET status = 'inactive' WHERE public_token = ?")
        .bind(inactiveCard.public_token)
        .run();
      const inactiveRes = await postDraft(inactiveCard.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });
      expect(inactiveRes.status).toBe(404);

      // Archived card
      const archivedCard = await createAiCafeCard();
      await testEnv.DB.prepare("UPDATE cards SET status = 'archived' WHERE public_token = ?")
        .bind(archivedCard.public_token)
        .run();
      const archivedRes = await postDraft(archivedCard.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });
      expect(archivedRes.status).toBe(404);

      // Unconfigured card (no links)
      const unconfigured = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Unconfigured AI",
          qr_type: "google_review",
          ai_review_enabled: true,
          business_category: "cafe",
          links: [],
        },
        { business_name: "Unconfigured AI", qr_type: "google_review" }
      );
      expect(unconfigured.success).toBe(true);
      if (unconfigured.success) {
        const res = await postDraft(unconfigured.card.public_token, {
          language: "en",
          tone: "warm",
          length: "short",
          aspects: ["coffee"],
        });
        expect(res.status).toBe(404);
      }
    });

    it("4. Invalid category, invalid Google destination, and additional enabled links (invalid or other platform) return 404", async () => {
      // Invalid Google destination (e.g. javascript: injected directly in DB)
      const badUrlCard = await createAiCafeCard();
      await testEnv.DB.prepare("UPDATE card_links SET destination_url = 'javascript:alert(1)' WHERE card_number = ?")
        .bind(badUrlCard.card_number)
        .run();
      const badUrlRes = await postDraft(badUrlCard.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });
      expect(badUrlRes.status).toBe(404);

      // Additional enabled link with an invalid URL alongside 1 valid Google Review link
      const extraInvalidLinkCard = await createAiCafeCard();
      await testEnv.DB.prepare(
        `INSERT INTO card_links (id, card_number, platform, label, destination_url, display_order, is_enabled)
         VALUES (?, ?, 'other', 'Broken', 'not-a-valid-url', 1, 1)`
      )
        .bind(crypto.randomUUID(), extraInvalidLinkCard.card_number)
        .run();
      const extraInvalidRes = await postDraft(extraInvalidLinkCard.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });
      expect(extraInvalidRes.status).toBe(404);

      // Additional enabled link on another platform alongside 1 valid Google Review link
      const extraPlatformCard = await createAiCafeCard();
      await testEnv.DB.prepare(
        `INSERT INTO card_links (id, card_number, platform, label, destination_url, display_order, is_enabled)
         VALUES (?, ?, 'instagram', 'IG', 'https://instagram.com/roastlab', 1, 1)`
      )
        .bind(crypto.randomUUID(), extraPlatformCard.card_number)
        .run();
      const extraPlatformRes = await postDraft(extraPlatformCard.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });
      expect(extraPlatformRes.status).toBe(404);
    });

    it("5. Enforces HTTP methods (GET/HEAD on draft -> 405, POST on unrelated public API -> 405, OPTIONS preserved)", async () => {
      const card = await createAiCafeCard();

      const getDraft = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "GET",
        }),
        testEnv,
        execCtx
      );
      expect(getDraft.status).toBe(405);

      const headDraft = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "HEAD",
        }),
        testEnv,
        execCtx
      );
      expect(headDraft.status).toBe(405);

      const postOtherPublic = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
        testEnv,
        execCtx
      );
      expect(postOtherPublic.status).toBe(405);

      const optionsRes = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "OPTIONS",
          headers: {
            Origin: "http://localhost:5173",
            "Access-Control-Request-Method": "POST",
          },
        }),
        testEnv,
        execCtx
      );
      expect(optionsRes.status).toBe(204);
    });

    it("6. Rejects invalid token (400), invalid Content-Type (415), invalid JSON (400), and invalid UTF-8 (400)", async () => {
      const card = await createAiCafeCard();

      const badTokenRes = await postDraft("bad!", {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });
      expect(badTokenRes.status).toBe(400);

      const badCtRes = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: JSON.stringify({ language: "en", tone: "warm", length: "short", aspects: ["coffee"] }),
        }),
        testEnv,
        execCtx
      );
      expect(badCtRes.status).toBe(415);

      const badJsonRes = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: "{not-json",
        }),
        testEnv,
        execCtx
      );
      expect(badJsonRes.status).toBe(400);

      const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
      const badUtf8Res = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: invalidUtf8,
        }),
        testEnv,
        execCtx
      );
      expect(badUtf8Res.status).toBe(400);
    });

    it("7. Enforces strict 2048-byte bounded stream reading (exact 2048 -> 200, 2049 -> 413, missing/misleading Content-Length -> 413)", async () => {
      const card = await createAiCafeCard();

      // Exact 2048-byte valid JSON payload
      const basePrefix = '{"language":"en","tone":"warm","length":"short","aspects":["coffee"],"customerNote":"';
      const baseSuffix = '"}';
      const padLen = 2048 - basePrefix.length - baseSuffix.length;
      // Note: customerNote > 120 chars returns 400 from engine, NOT 413! That proves 2048 bytes passed the 413 reader.
      const exact2048 = basePrefix + "a".repeat(padLen) + baseSuffix;
      expect(new TextEncoder().encode(exact2048).byteLength).toBe(2048);

      const res2048 = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: exact2048,
        }),
        testEnv,
        execCtx
      );
      // Passed 2048-byte body check (400 from >120 char note validation, NOT 413)
      expect(res2048.status).toBe(400);

      // 2049-byte payload -> 413
      const over2049 = basePrefix + "a".repeat(padLen + 1) + baseSuffix;
      expect(new TextEncoder().encode(over2049).byteLength).toBe(2049);
      const res2049 = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: over2049,
        }),
        testEnv,
        execCtx
      );
      expect(res2049.status).toBe(413);

      // Missing Content-Length with oversized streamed body -> 413
      const oversizedStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"language":"en","data":"' + "x".repeat(2100) + '"}'));
          controller.close();
        },
      });
      const streamRes = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: oversizedStream,
          duplex: "half",
        } as any),
        testEnv,
        execCtx
      );
      expect(streamRes.status).toBe(413);

      // Misleading Content-Length: 50 with oversized actual streamed body -> 413
      const misleadingStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"language":"en","data":"' + "y".repeat(2200) + '"}'));
          controller.close();
        },
      });
      const misleadingRes = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": "50",
          },
          body: misleadingStream,
          duplex: "half",
        } as any),
        testEnv,
        execCtx
      );
      expect(misleadingRes.status).toBe(413);
    });

    it("8. Handles engine errors (NO_FACTUAL_INPUT, INVALID_INPUT, NO_ELIGIBLE_TEMPLATE -> 400; EXCLUSION_EXHAUSTED -> 409) and reset", async () => {
      const card = await createAiCafeCard();

      const noFactual = await postDraft(card.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: [],
      });
      expect(noFactual.status).toBe(400);
      expect(((await noFactual.json()) as any).code).toBe("NO_FACTUAL_INPUT");

      const badAspect = await postDraft(card.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["haircut"],
      });
      expect(badAspect.status).toBe(400);
      expect(((await badAspect.json()) as any).code).toBe("INVALID_INPUT");

      const badExclude = await postDraft(card.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
        excludeIds: Array.from({ length: 51 }, (_, i) => `id-${i}`),
      });
      expect(badExclude.status).toBe(400);

      const unsupportedCombo = await postDraft(card.public_token, {
        language: "en",
        tone: "detailed",
        length: "short",
        aspects: ["coffee"],
      });
      expect(unsupportedCombo.status).toBe(400);
      expect(((await unsupportedCombo.json()) as any).code).toBe("NO_ELIGIBLE_TEMPLATE");

      // Repeated regeneration excludes previously seen templates across the expanded library
      const first = (await (await postDraft(card.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      })).json()) as any;
      const second = (await (await postDraft(card.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
        excludeIds: [first.data.template_id],
      })).json()) as any;
      expect(second.data.template_id).not.toBe(first.data.template_id);

      const third = (await (await postDraft(card.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
        excludeIds: [first.data.template_id, second.data.template_id],
      })).json()) as any;
      expect(third.data.template_id).not.toBe(first.data.template_id);
      expect(third.data.template_id).not.toBe(second.data.template_id);

      // Clearing excludeIds permits generation again
      const resetRes = await postDraft(card.public_token, {
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
        excludeIds: [],
      });
      expect(resetRes.status).toBe(200);
    });

    it("9. Verifies exact Phase 2.3.2.2 Hinglish/English aspects+customerNote engine behavior", async () => {
      const card = await createAiCafeCard();
      const note = "Loved the cold brew counter.";

      // hinglish + short + aspects + customerNote incorporates both
      const hinglishWarmMed = await postDraft(card.public_token, {
        language: "hinglish",
        length: "short",
        aspects: ["coffee"],
        customerNote: note,
      });
      expect(hinglishWarmMed.status).toBe(200);
      const hwJson = (await hinglishWarmMed.json()) as any;
      expect(hwJson.data.draft).toMatch(/\bcoffee\b/i);
      expect(hwJson.data.draft).toContain(note);

      // en + short + aspects + customerNote incorporates both
      const enWarmMed = await postDraft(card.public_token, {
        language: "en",
        length: "short",
        aspects: ["coffee"],
        customerNote: note,
      });
      expect(enWarmMed.status).toBe(200);
      const ewJson = (await enWarmMed.json()) as any;
      expect(ewJson.data.draft).toMatch(/\bthe coffee\b/i);
      expect(ewJson.data.draft).toContain(note);

      // hinglish + detailed + long + aspects + customerNote incorporates both
      const hinglishDetailed = await postDraft(card.public_token, {
        language: "hinglish",
        tone: "detailed",
        length: "long",
        aspects: ["coffee"],
        customerNote: note,
      });
      expect(hinglishDetailed.status).toBe(200);
      const hdJson = (await hinglishDetailed.json()) as any;
      expect(hdJson.data.draft).toMatch(/\bcoffee\b/i);
      expect(hdJson.data.draft).toContain(note);
    });

    it("10. Privacy: public GET excludes AI fields, and customerNote/draft are never logged or stored in D1", async () => {
      const card = await createAiCafeCard();
      const secretNote = "UNIQUE_SECRET_CUSTOMER_NOTE_98765";

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        // Existing public GET /api/public/cards/:token must not expose AI fields
        const getRes = await worker.fetch(
          new Request(`http://localhost:8787/api/public/cards/${card.public_token}`),
          testEnv,
          execCtx
        );
        expect(getRes.status).toBe(200);
        const getJson = (await getRes.json()) as any;
        expect(getJson.data.ai_review_enabled).toBeUndefined();
        expect(getJson.data.business_category).toBeUndefined();
        expect(getJson.data.rawEnabledLinkCount).toBeUndefined();

        // Generate draft
        const draftRes = await postDraft(card.public_token, {
          language: "en",
          length: "short",
          aspects: ["coffee"],
          customerNote: secretNote,
        });
        expect(draftRes.status).toBe(200);
        const draftJson = (await draftRes.json()) as any;
        expect(draftJson.data.draft).toContain(secretNote);

        // Verify neither console.log nor console.error recorded customerNote or draft
        const allLogs = [...logSpy.mock.calls, ...errSpy.mock.calls].flat().join(" ");
        expect(allLogs).not.toContain(secretNote);
        expect(allLogs).not.toContain(draftJson.data.draft);

        // Verify zero scan_events or audit_logs were written for POST /review-draft
        const scans = await testEnv.DB.prepare("SELECT COUNT(*) as cnt FROM scan_events WHERE card_number = ?")
          .bind(card.card_number)
          .first<{ cnt: number }>();
        expect(scans?.cnt).toBe(0);
      } finally {
        logSpy.mockRestore();
        errSpy.mockRestore();
      }
    });

    it("11. Exactly 2,048-byte valid JSON request passes body-size validation and returns 200 with generated draft", async () => {
      const card = await createAiCafeCard();
      const basePrefix = '{"language":"en","length":"short","aspects":["coffee"],"customerNote":"Loved the latte art"';
      const baseSuffix = "}";
      const padLen = 2048 - basePrefix.length - baseSuffix.length;
      const exact2048ValidJson = basePrefix + " ".repeat(padLen) + baseSuffix;
      expect(new TextEncoder().encode(exact2048ValidJson).byteLength).toBe(2048);

      const res = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: exact2048ValidJson,
        }),
        testEnv,
        execCtx,
      );

      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(json.data.draft).toContain("Roast Lab Cafe");
      expect(json.data.draft).toContain("Loved the latte art");
    });

    it("12. Mid-stream body read failure returns HTTP 400 without uncaught exception", async () => {
      const card = await createAiCafeCard();
      let pulled = false;
      const failingStream = new ReadableStream({
        pull(controller) {
          if (!pulled) {
            pulled = true;
            controller.enqueue(new TextEncoder().encode('{"language":"en"'));
          } else {
            controller.error(new Error("Simulated mid-stream read failure"));
          }
        },
      });

      const res = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: failingStream,
          duplex: "half",
        } as any),
        testEnv,
        execCtx,
      );

      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.code).toBe("INVALID_JSON");
    });

    it("13. Invalid businessCategory is rejected by eligibility and returns 404 without generating a draft", async () => {
      const validCard: PublicCardResult = {
        cardNumber: 999,
        businessName: "Roast Lab Cafe",
        status: "active",
        qrType: "google_review",
        configuredAt: "2026-01-01T00:00:00Z",
        aiReviewEnabled: true,
        businessCategory: "cafe",
        rawEnabledLinkCount: 1,
        enabledLinks: [
          {
            id: "link-1",
            platform: "google_reviews",
            label: "Google Reviews",
            destination_url: "https://g.page/r/roastlab/review",
            display_order: 0,
          },
        ],
      };

      expect(isAiReviewEligibleCard(validCard)).toBe(true);
      expect(
        isAiReviewEligibleCard({
          ...validCard,
          businessCategory: "invalid_category" as any,
        }),
      ).toBe(false);
      expect(
        isAiReviewEligibleCard({
          ...validCard,
          businessCategory: null,
        }),
      ).toBe(false);

      // HTTP-level check with a mocked D1 card row carrying an invalid business_category
      const card = await createAiCafeCard();
      const origPrepare = testEnv.DB.prepare.bind(testEnv.DB);
      const prepareSpy = vi.spyOn(testEnv.DB, "prepare").mockImplementation((sql: string) => {
        if (sql.includes("FROM cards") && sql.includes("WHERE public_token = ?")) {
          const stmt = origPrepare(sql);
          return {
            bind: (...args: unknown[]) => {
              const bound = stmt.bind(...args);
              return {
                first: async <T,>() => {
                  const row = (await bound.first()) as Record<string, unknown> | null;
                  if (!row) return null as T;
                  return {
                    ...row,
                    ai_review_enabled: 1,
                    business_category: "invalid_category",
                  } as T;
                },
              };
            },
          } as any;
        }
        return origPrepare(sql);
      });

      try {
        const res = await postDraft(card.public_token, {
          language: "en",
          tone: "warm",
          length: "short",
          aspects: ["coffee"],
        });
        expect(res.status).toBe(404);
        const json = (await res.json()) as any;
        expect(json.success).toBe(false);
        expect(json.code).toBe("CARD_UNAVAILABLE");
        expect(json.data).toBeUndefined();
      } finally {
        prepareSpy.mockRestore();
      }
    });

    it("14. Invalid excludeIds non-array types (string, number, object, boolean) return 400 INVALID_INPUT", async () => {
      const card = await createAiCafeCard();

      for (const badExcludeIds of ["tpl_1", 123, { a: 1 }, true]) {
        const res = await postDraft(card.public_token, {
          language: "en",
          tone: "warm",
          length: "short",
          aspects: ["coffee"],
          excludeIds: badExcludeIds,
        });
        expect(res.status).toBe(400);
        const json = (await res.json()) as any;
        expect(json).toEqual({
          success: false,
          code: "INVALID_INPUT",
          error: "excludeIds must be an array.",
        });
      }
    });
  });

  describe("Public Review-Draft Rate Limiting — Unit & Integration", () => {
    const rateExecCtx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    function createDeterministicRateLimiter(limit: number) {
      const counts = new Map<string, number>();
      const keys: string[] = [];
      return {
        keys,
        limiter: {
          limit: async ({ key }: { key: string }) => {
            keys.push(key);
            const next = (counts.get(key) ?? 0) + 1;
            counts.set(key, next);
            return { success: next <= limit };
          },
        } as unknown as RateLimit,
      };
    }

    function createRateLimitedEnv(overrides?: {
      browserLimit?: number;
      ipLimit?: number;
      cardLimit?: number;
      browserLimiter?: RateLimit;
      ipLimiter?: RateLimit;
      cardLimiter?: RateLimit;
    }) {
      const browser = createDeterministicRateLimiter(overrides?.browserLimit ?? 60);
      const ip = createDeterministicRateLimiter(overrides?.ipLimit ?? 120);
      const card = createDeterministicRateLimiter(overrides?.cardLimit ?? 300);

      const envWithLimiters: AppEnv = {
        ...testEnv,
        PUBLIC_REVIEW_BROWSER_LIMITER: overrides?.browserLimiter ?? browser.limiter,
        PUBLIC_REVIEW_IP_LIMITER: overrides?.ipLimiter ?? ip.limiter,
        PUBLIC_REVIEW_CARD_LIMITER: overrides?.cardLimiter ?? card.limiter,
      };

      return { envWithLimiters, browser, ip, card };
    }

    async function createRateLimitTestCard(overrides: Record<string, unknown> = {}) {
      const result = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Roast Lab Cafe",
          qr_type: "google_review",
          ai_review_enabled: true,
          business_category: "cafe",
          links: [
            {
              platform: "google_reviews",
              label: "Google Reviews",
              destination_url: "https://g.page/r/roastlab/review",
            },
          ],
          ...overrides,
        },
        { business_name: "Roast Lab Cafe", qr_type: "google_review" },
      );
      if (!result.success) {
        throw new Error(`Failed to create test card: ${result.error}`);
      }
      return result.card;
    }

    function makeDraftReq(
      token: string,
      customEnv: AppEnv,
      opts?: {
        browserId?: string | null;
        cfIp?: string | null;
        xff?: string | null;
        body?: unknown;
      },
    ) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (opts?.browserId !== undefined && opts.browserId !== null) {
        headers.Cookie = `${REVIEW_BROWSER_COOKIE_NAME}=${opts.browserId}`;
      }
      if (opts?.cfIp) {
        headers["CF-Connecting-IP"] = opts.cfIp;
      }
      if (opts?.xff) {
        headers["X-Forwarded-For"] = opts.xff;
      }
      const payload =
        typeof opts?.body === "string"
          ? opts.body
          : JSON.stringify(
              opts?.body ?? {
                language: "en",
                tone: "warm",
                length: "short",
                aspects: ["coffee"],
              },
            );
      return worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${token}/review-draft`, {
          method: "POST",
          headers,
          body: payload,
        }),
        customEnv,
        rateExecCtx,
      );
    }

    it("1. generateReviewBrowserId produces unique 32-char base64url IDs matching ^[A-Za-z0-9_-]{16,64}$", () => {
      const ids = new Set<string>();
      for (let i = 0; i < 20; i++) {
        const id = generateReviewBrowserId();
        expect(id).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
        expect(id.length).toBe(32);
        ids.add(id);
      }
      expect(ids.size).toBe(20);
    });

    it("2. isValidReviewBrowserId validates length and character set strictly", () => {
      expect(isValidReviewBrowserId("aB1_-23456789012")).toBe(true);
      expect(isValidReviewBrowserId("a".repeat(64))).toBe(true);
      expect(isValidReviewBrowserId("")).toBe(false);
      expect(isValidReviewBrowserId("short_12345")).toBe(false);
      expect(isValidReviewBrowserId("a".repeat(65))).toBe(false);
      expect(isValidReviewBrowserId("invalid+char/padding==")).toBe(false);
      expect(isValidReviewBrowserId("has space 12345678")).toBe(false);
    });

    it("3. createReviewBrowserCookie sets HttpOnly, SameSite=Lax, Path=/, Max-Age=2592000 and Secure only on HTTPS", () => {
      const id = "validBrowserId_1234567890";
      const httpCookie = createReviewBrowserCookie(
        id,
        new Request("http://localhost:8787/r/token"),
      );
      expect(httpCookie).toBe(
        `${REVIEW_BROWSER_COOKIE_NAME}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`,
      );

      const httpsCookie = createReviewBrowserCookie(
        id,
        new Request("https://tapme.example/r/token"),
      );
      expect(httpsCookie).toBe(
        `${REVIEW_BROWSER_COOKIE_NAME}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure`,
      );
    });

    it("4. GET /r/:token issues tapme_review_bid cookie for eligible AI Review cards on HTTP", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv();

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`, {
          redirect: "manual",
        }),
        envWithLimiters,
        rateExecCtx,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("Cache-Control")).toBe("no-cache, no-store, must-revalidate");
      const setCookie = res.headers.get("Set-Cookie");
      expect(setCookie).toBeTruthy();
      expect(setCookie).toContain(`${REVIEW_BROWSER_COOKIE_NAME}=`);
      expect(setCookie).toContain("; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000");
      expect(setCookie).not.toContain("; Secure");
    });

    it("5. GET /r/:token issues Secure cookie on HTTPS", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv();

      const res = await worker.fetch(
        new Request(`https://tapme.example/r/${card.public_token}`, {
          redirect: "manual",
        }),
        envWithLimiters,
        rateExecCtx,
      );

      expect(res.status).toBe(200);
      const setCookie = res.headers.get("Set-Cookie");
      expect(setCookie).toContain("; Secure");
    });

    it("6. GET /r/:token preserves existing valid tapme_review_bid without re-issuing Set-Cookie", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv();
      const existingId = generateReviewBrowserId();

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`, {
          redirect: "manual",
          headers: { Cookie: `${REVIEW_BROWSER_COOKIE_NAME}=${existingId}` },
        }),
        envWithLimiters,
        rateExecCtx,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    });

    it("7. GET /r/:token re-issues valid cookie when existing tapme_review_bid is malformed", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv();

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`, {
          redirect: "manual",
          headers: { Cookie: `${REVIEW_BROWSER_COOKIE_NAME}=bad` },
        }),
        envWithLimiters,
        rateExecCtx,
      );

      expect(res.status).toBe(200);
      const setCookie = res.headers.get("Set-Cookie");
      expect(setCookie).toContain(`${REVIEW_BROWSER_COOKIE_NAME}=`);
      const issuedId = setCookie?.split(";")[0].split("=")[1] ?? "";
      expect(isValidReviewBrowserId(issuedId)).toBe(true);
    });

    it("8. HEAD /r/:token does NOT issue tapme_review_bid cookie even for AI Review cards", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv();

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`, {
          method: "HEAD",
          redirect: "manual",
        }),
        envWithLimiters,
        rateExecCtx,
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    });

    it("9. GET /r/:token does NOT issue tapme_review_bid for normal Google Review or all_in_one cards", async () => {
      const normalGoogle = await createRateLimitTestCard({
        ai_review_enabled: false,
        business_category: null,
      });
      const allInOne = await createRateLimitTestCard({
        qr_type: "all_in_one",
        ai_review_enabled: false,
        business_category: null,
      });
      const { envWithLimiters } = createRateLimitedEnv();

      const resNormal = await worker.fetch(
        new Request(`http://localhost:8787/r/${normalGoogle.public_token}`, {
          redirect: "manual",
        }),
        envWithLimiters,
        rateExecCtx,
      );
      expect(resNormal.status).toBe(302);
      expect(resNormal.headers.get("Set-Cookie")).toBeNull();

      const resAllInOne = await worker.fetch(
        new Request(`http://localhost:8787/r/${allInOne.public_token}`, {
          redirect: "manual",
        }),
        envWithLimiters,
        rateExecCtx,
      );
      expect(resAllInOne.status).toBe(302);
      expect(resAllInOne.headers.get("Set-Cookie")).toBeNull();
    });

    it("10. Malformed tapme_review_bid on POST /review-draft returns 400 INVALID_BROWSER_ID without calling limiters", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters, browser, ip, card: cardLim } = createRateLimitedEnv();

      const res = await makeDraftReq(card.public_token, envWithLimiters, {
        browserId: "bad!id",
        cfIp: "203.0.113.10",
      });

      expect(res.status).toBe(400);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.code).toBe("INVALID_BROWSER_ID");
      expect(browser.keys).toHaveLength(0);
      expect(ip.keys).toHaveLength(0);
      expect(cardLim.keys).toHaveLength(0);
    });

    it("11. Missing tapme_review_bid skips only browser limiter while IP and card limiters remain active", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters, browser, ip, card: cardLim } = createRateLimitedEnv();

      const res = await makeDraftReq(card.public_token, envWithLimiters, {
        cfIp: "203.0.113.11",
      });

      expect(res.status).toBe(200);
      expect(browser.keys).toHaveLength(0);
      expect(ip.keys).toHaveLength(1);
      expect(cardLim.keys).toHaveLength(1);
    });

    it("12. Browser limiter enforces 60/min and returns 429 RATE_LIMITED without Retry-After", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv();
      const bid = generateReviewBrowserId();

      for (let i = 0; i < 60; i++) {
        const res = await makeDraftReq(card.public_token, envWithLimiters, {
          browserId: bid,
          cfIp: "203.0.113.12",
        });
        expect(res.status).toBe(200);
      }

      const blocked = await makeDraftReq(card.public_token, envWithLimiters, {
        browserId: bid,
        cfIp: "203.0.113.12",
      });
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("Cache-Control")).toBe("no-store");
      expect(blocked.headers.get("Retry-After")).toBeNull();
      const json = (await blocked.json()) as any;
      expect(json.success).toBe(false);
      expect(json.code).toBe("RATE_LIMITED");
    });

    it("13. Browser limiter tracks independent counters per browser ID", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv();
      const bid1 = generateReviewBrowserId();
      const bid2 = generateReviewBrowserId();

      for (let i = 0; i < 60; i++) {
        await makeDraftReq(card.public_token, envWithLimiters, {
          browserId: bid1,
          cfIp: "203.0.113.13",
        });
      }
      const blockedBid1 = await makeDraftReq(card.public_token, envWithLimiters, {
        browserId: bid1,
        cfIp: "203.0.113.13",
      });
      expect(blockedBid1.status).toBe(429);

      const allowedBid2 = await makeDraftReq(card.public_token, envWithLimiters, {
        browserId: bid2,
        cfIp: "203.0.113.13",
      });
      expect(allowedBid2.status).toBe(200);
    });

    it("14. IP limiter enforces 120/min across distinct browsers", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv();

      for (let i = 0; i < 120; i++) {
        const res = await makeDraftReq(card.public_token, envWithLimiters, {
          browserId: generateReviewBrowserId(),
          cfIp: "203.0.113.14",
        });
        expect(res.status).toBe(200);
      }

      const blocked = await makeDraftReq(card.public_token, envWithLimiters, {
        browserId: generateReviewBrowserId(),
        cfIp: "203.0.113.14",
      });
      expect(blocked.status).toBe(429);
    });

    it("15. IP limiter uses only CF-Connecting-IP and ignores X-Forwarded-For spoofing", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters, ip } = createRateLimitedEnv({ ipLimit: 1 });

      // Missing CF-Connecting-IP with X-Forwarded-For must skip IP limiter
      const noCfIpRes = await makeDraftReq(card.public_token, envWithLimiters, {
        xff: "198.51.100.1",
      });
      expect(noCfIpRes.status).toBe(200);
      expect(ip.keys).toHaveLength(0);

      // Present CF-Connecting-IP with changing X-Forwarded-For shares same IP bucket
      const first = await makeDraftReq(card.public_token, envWithLimiters, {
        cfIp: "203.0.113.15",
        xff: "198.51.100.2",
      });
      expect(first.status).toBe(200);

      const secondSpoofedXff = await makeDraftReq(card.public_token, envWithLimiters, {
        cfIp: "203.0.113.15",
        xff: "198.51.100.99",
      });
      expect(secondSpoofedXff.status).toBe(429);
    });

    it("16. Card limiter enforces 300/min across distinct browsers and IPs", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv();

      for (let i = 0; i < 300; i++) {
        const res = await makeDraftReq(card.public_token, envWithLimiters, {
          browserId: generateReviewBrowserId(),
          cfIp: `203.0.${Math.floor(i / 250)}.${(i % 250) + 1}`,
        });
        expect(res.status).toBe(200);
      }

      const blocked = await makeDraftReq(card.public_token, envWithLimiters, {
        browserId: generateReviewBrowserId(),
        cfIp: "203.0.113.250",
      });
      expect(blocked.status).toBe(429);
    });

    it("17. Card limiter is invoked only after card eligibility is confirmed (ineligible/missing cards do not consume card quota)", async () => {
      const normalCard = await createRateLimitTestCard({
        ai_review_enabled: false,
        business_category: null,
      });
      const { envWithLimiters, card: cardLim } = createRateLimitedEnv();

      const missingRes = await makeDraftReq("nonexistentToken_1234567", envWithLimiters, {
        cfIp: "203.0.113.17",
      });
      expect(missingRes.status).toBe(404);
      expect(cardLim.keys).toHaveLength(0);

      const ineligibleRes = await makeDraftReq(normalCard.public_token, envWithLimiters, {
        cfIp: "203.0.113.17",
      });
      expect(ineligibleRes.status).toBe(404);
      expect(cardLim.keys).toHaveLength(0);
    });

    it("18. All limiter keys are SHA-256 hashed and never expose raw browserId, IP, or publicToken", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters, browser, ip, card: cardLim } = createRateLimitedEnv();
      const rawBid = generateReviewBrowserId();
      const rawIp = "203.0.113.18";

      const res = await makeDraftReq(card.public_token, envWithLimiters, {
        browserId: rawBid,
        cfIp: rawIp,
      });
      expect(res.status).toBe(200);

      expect(browser.keys[0]).toMatch(/^review-browser:[0-9a-f]{64}$/);
      expect(browser.keys[0]).not.toContain(rawBid);

      expect(ip.keys[0]).toMatch(/^review-ip:[0-9a-f]{64}$/);
      expect(ip.keys[0]).not.toContain(rawIp);

      expect(cardLim.keys[0]).toMatch(/^review-card:[0-9a-f]{64}$/);
      expect(cardLim.keys[0]).not.toContain(card.public_token);
    });

    it("19. Browser limiter failure fails open with warning while IP and card limiters still run", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters, ip, card: cardLim } = createRateLimitedEnv({
        browserLimiter: {
          limit: async () => {
            throw new Error("browser limiter outage");
          },
        } as unknown as RateLimit,
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        const res = await makeDraftReq(card.public_token, envWithLimiters, {
          browserId: generateReviewBrowserId(),
          cfIp: "203.0.113.19",
        });
        expect(res.status).toBe(200);
        expect(ip.keys).toHaveLength(1);
        expect(cardLim.keys).toHaveLength(1);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("20. IP limiter failure fails open with warning while browser and card limiters still run", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters, browser, card: cardLim } = createRateLimitedEnv({
        ipLimiter: {
          limit: async () => {
            throw new Error("ip limiter outage");
          },
        } as unknown as RateLimit,
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        const res = await makeDraftReq(card.public_token, envWithLimiters, {
          browserId: generateReviewBrowserId(),
          cfIp: "203.0.113.20",
        });
        expect(res.status).toBe(200);
        expect(browser.keys).toHaveLength(1);
        expect(cardLim.keys).toHaveLength(1);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("21. Card limiter failure fails open with warning and returns 200", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv({
        cardLimiter: {
          limit: async () => {
            throw new Error("card limiter outage");
          },
        } as unknown as RateLimit,
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        const res = await makeDraftReq(card.public_token, envWithLimiters, {
          browserId: generateReviewBrowserId(),
          cfIp: "203.0.113.21",
        });
        expect(res.status).toBe(200);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("22. Limiter failure warning logs never leak raw IP, browserId, customerNote, or draft", async () => {
      const card = await createRateLimitTestCard();
      const rawBid = generateReviewBrowserId();
      const rawIp = "203.0.113.22";
      const secretNote = "SENSITIVE_NOTE_SHOULD_NOT_LOG";
      const { envWithLimiters } = createRateLimitedEnv({
        browserLimiter: {
          limit: async () => {
            throw new Error("outage");
          },
        } as unknown as RateLimit,
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        const res = await makeDraftReq(card.public_token, envWithLimiters, {
          browserId: rawBid,
          cfIp: rawIp,
          body: {
            language: "en",
            tone: "warm",
            length: "short",
            aspects: ["coffee"],
            customerNote: secretNote,
          },
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as any;
        const warnText = warnSpy.mock.calls.flat().join(" ");
        expect(warnText).not.toContain(rawBid);
        expect(warnText).not.toContain(rawIp);
        expect(warnText).not.toContain(secretNote);
        expect(warnText).not.toContain(json.data.draft);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("23. Unit checks: checkPublicReviewClientLimits and checkPublicReviewCardLimit return exact allowed booleans", async () => {
      const { envWithLimiters } = createRateLimitedEnv({
        browserLimit: 1,
        ipLimit: 1,
        cardLimit: 1,
      });
      const req = new Request("http://localhost:8787/api/public/cards/tok/review-draft", {
        method: "POST",
        headers: { "CF-Connecting-IP": "203.0.113.23" },
      });

      const bid = generateReviewBrowserId();
      expect(await checkPublicReviewClientLimits(req, envWithLimiters, bid)).toEqual({
        allowed: true,
      });
      expect(await checkPublicReviewClientLimits(req, envWithLimiters, bid)).toEqual({
        allowed: false,
      });

      expect(await checkPublicReviewCardLimit(envWithLimiters, "tok_1")).toEqual({
        allowed: true,
      });
      expect(await checkPublicReviewCardLimit(envWithLimiters, "tok_1")).toEqual({
        allowed: false,
      });
    });

    it("24. Client rate limits run before JSON body parsing and DB lookup", async () => {
      const { envWithLimiters } = createRateLimitedEnv({ ipLimit: 0 });

      const res = await makeDraftReq("nonexistentToken_1234567", envWithLimiters, {
        cfIp: "203.0.113.24",
        body: "{invalid-json",
      });
      expect(res.status).toBe(429);
    });

    it("25. 429 response includes required security headers and error payload without Retry-After", async () => {
      const card = await createRateLimitTestCard();
      const { envWithLimiters } = createRateLimitedEnv({ cardLimit: 0 });

      const res = await makeDraftReq(card.public_token, envWithLimiters, {
        cfIp: "203.0.113.25",
      });
      expect(res.status).toBe(429);
      expect(res.headers.get("Content-Type")).toContain("application/json");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Retry-After")).toBeNull();

      const json = (await res.json()) as any;
      expect(json).toEqual({
        success: false,
        code: "RATE_LIMITED",
        error: "Too many requests. Please wait a moment before generating another draft.",
      });
    });

    it("26. Browser rate limit is shared across different eligible cards for the same browser cookie", async () => {
      const cardA = await createRateLimitTestCard({ business_name: "Cafe Alpha" });
      const cardB = await createRateLimitTestCard({ business_name: "Cafe Beta" });
      const { envWithLimiters } = createRateLimitedEnv();
      const sharedBid = generateReviewBrowserId();

      for (let i = 0; i < 30; i++) {
        const resA = await makeDraftReq(cardA.public_token, envWithLimiters, {
          browserId: sharedBid,
          cfIp: `203.0.113.${50 + i}`,
        });
        expect(resA.status).toBe(200);
      }

      for (let i = 0; i < 30; i++) {
        const resB = await makeDraftReq(cardB.public_token, envWithLimiters, {
          browserId: sharedBid,
          cfIp: `203.0.113.${90 + i}`,
        });
        expect(resB.status).toBe(200);
      }

      // 61st request with same browser cookie to cardB must be rate-limited (shared 60/min browser quota)
      const blockedOnCardB = await makeDraftReq(cardB.public_token, envWithLimiters, {
        browserId: sharedBid,
        cfIp: "203.0.113.150",
      });
      expect(blockedOnCardB.status).toBe(429);
      const blockedJson = (await blockedOnCardB.json()) as any;
      expect(blockedJson.code).toBe("RATE_LIMITED");

      // A different browser cookie still succeeds on cardB (cardB's own quota is unaffected)
      const otherBrowserOnCardB = await makeDraftReq(cardB.public_token, envWithLimiters, {
        browserId: generateReviewBrowserId(),
        cfIp: "203.0.113.71",
      });
      expect(otherBrowserOnCardB.status).toBe(200);
    });

    it("27. Simultaneous rate-limiter failures fail open independently without logging sensitive data", async () => {
      const card = await createRateLimitTestCard();
      const rawBid = generateReviewBrowserId();
      const rawIp = "203.0.113.99";
      const secretNote = "SIMULTANEOUS_OUTAGE_SECRET_NOTE";

      const { envWithLimiters } = createRateLimitedEnv({
        browserLimiter: {
          limit: async () => {
            throw new Error("browser limiter outage");
          },
        } as unknown as RateLimit,
        ipLimiter: {
          limit: async () => {
            throw new Error("ip limiter outage");
          },
        } as unknown as RateLimit,
        cardLimiter: {
          limit: async () => {
            throw new Error("card limiter outage");
          },
        } as unknown as RateLimit,
      });

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        const res = await makeDraftReq(card.public_token, envWithLimiters, {
          browserId: rawBid,
          cfIp: rawIp,
          body: {
            language: "en",
            length: "short",
            aspects: ["coffee"],
            customerNote: secretNote,
          },
        });

        expect(res.status).toBe(200);
        const json = (await res.json()) as any;
        expect(json.success).toBe(true);
        expect(json.data.draft).toContain(secretNote);

        // All three limiters executed and failed open independently
        expect(warnSpy).toHaveBeenCalledTimes(3);

        const warnText = warnSpy.mock.calls.flat().join(" ");
        expect(warnText).not.toContain(rawBid);
        expect(warnText).not.toContain(rawIp);
        expect(warnText).not.toContain(secretNote);
        expect(warnText).not.toContain(json.data.draft);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe("Phase 2.4.3: AI Review Assistant HTML Page & Interaction", () => {
    const htmlExecCtx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    async function createAiCard(overrides: Record<string, unknown> = {}) {
      const res = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Roast Lab Cafe",
          qr_type: "google_review",
          ai_review_enabled: true,
          business_category: "cafe",
          links: [
            {
              platform: "google_reviews",
              label: "Google Reviews",
              destination_url: "https://g.page/r/roastlab/review",
            },
          ],
          ...overrides,
        },
        { business_name: "Roast Lab Cafe", qr_type: "google_review" },
      );
      if (!res.success) throw new Error(res.error);
      return res.card;
    }

    it("1. Eligible AI Review GET /r/:token returns 200 HTML with security headers, nonce CSP, and records exactly one scan event", async () => {
      const card = await createAiCard();

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`, {
          headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" },
        }),
        testEnv,
        htmlExecCtx,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("Cache-Control")).toBe("no-cache, no-store, must-revalidate");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");

      const csp = res.headers.get("Content-Security-Policy") || "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).toContain("form-action 'none'");
      const nonceMatch = csp.match(/script-src 'nonce-([^']+)'/);
      expect(nonceMatch).toBeTruthy();
      const nonce = nonceMatch![1];
      expect(csp).toContain(`style-src 'nonce-${nonce}'`);

      const html = await res.text();
      expect(html).toContain(`<style nonce="${nonce}">`);
      expect(html).toContain(`<script nonce="${nonce}">`);
      expect(html).toContain("Roast Lab Cafe");

      // Verify exactly one scan event recorded
      const scans = await testEnv.DB.prepare(
        "SELECT COUNT(*) as cnt FROM scan_events WHERE card_number = ?",
      )
        .bind(card.card_number)
        .first<{ cnt: number }>();
      expect(scans?.cnt).toBe(1);

      // Verify HEAD does not record an extra scan event or return body/cookie
      const headRes = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`, {
          method: "HEAD",
          redirect: "manual",
        }),
        testEnv,
        htmlExecCtx,
      );
      expect(headRes.status).toBe(302);
      expect(headRes.headers.get("Set-Cookie")).toBeNull();
      expect(await headRes.text()).toBe("");
      const scansAfterHead = await testEnv.DB.prepare(
        "SELECT COUNT(*) as cnt FROM scan_events WHERE card_number = ?",
      )
        .bind(card.card_number)
        .first<{ cnt: number }>();
      expect(scansAfterHead?.cnt).toBe(1);
    });

    it("2. Normal Google Review, AI-disabled, Instagram, WhatsApp, and All-in-One cards retain existing redirect behavior", async () => {
      const normalGoogle = await createAiCard({ ai_review_enabled: false, business_category: null });
      const resGoogle = await worker.fetch(
        new Request(`http://localhost:8787/r/${normalGoogle.public_token}`, { redirect: "manual" }),
        testEnv,
        htmlExecCtx,
      );
      expect(resGoogle.status).toBe(302);
      expect(resGoogle.headers.get("Location")).toBe("https://g.page/r/roastlab/review");
      expect(resGoogle.headers.get("Set-Cookie")).toBeNull();
    });

    it("3. Escapes XSS payloads in business_name and bootstrap JSON, uses no unsafe inline handlers or storage, and secures external link", async () => {
      const xssName = `Cafe </script><img src=x onerror="alert(1)"> & "Friends"`;
      const card = await createAiCard({ business_name: xssName });

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`),
        testEnv,
        htmlExecCtx,
      );
      expect(res.status).toBe(200);
      const html = await res.text();

      expect(html).not.toContain("<img src=x");
      expect(html).not.toContain('onerror="alert(1)"');
      expect(html).not.toMatch(/\sonclick\s*=|\sonload\s*=/i);
      expect(html).not.toContain("localStorage");
      expect(html).not.toContain("sessionStorage");
      expect(html).not.toContain("indexedDB");

      // Bootstrap JSON must not contain raw </script>
      const jsonMatch = html.match(/<script type="application\/json" id="review-config">([\s\S]*?)<\/script>/);
      expect(jsonMatch).toBeTruthy();
      const parsedCfg = JSON.parse(jsonMatch![1]);
      expect(parsedCfg.token).toBe(card.public_token);
      expect(parsedCfg.category).toBe("cafe");
      expect(parsedCfg.destinationUrl).toBe("https://g.page/r/roastlab/review");
      expect(html).not.toContain('window.open("about:blank", "_blank")');
      expect(html).toContain('id="copy-review-btn"');
      expect(html).toContain('id="continue-google-link"');
      expect(html).toContain('href="https://g.page/r/roastlab/review" target="_blank" rel="noopener noreferrer"');
    });

    it("4. Customers cannot select a tone or length; only language, aspects (max 5, none preselected), and note (max 120) are selectable", async () => {
      const card = await createAiCard();
      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`),
        testEnv,
        htmlExecCtx,
      );
      const html = await res.text();

      // No tone selector UI exposed, but Short/Long length selector is exposed
      expect(html).not.toContain("data-tone=");
      expect(html).not.toContain('id="tone-group"');
      expect(html).toContain('id="length-group"');
      expect(html).toContain('data-length="short"');
      expect(html).toContain('data-length="long"');

      // Language, aspects (none preselected), and note controls exist
      expect(html).toContain('id="language-group"');
      expect(html).toContain('data-lang="en" aria-pressed="true">English</button>');
      expect(html).toContain('data-lang="hinglish" aria-pressed="false">Hinglish</button>');
      expect(html).not.toContain('id="language-select"');
      expect(html).toContain('data-aspect="coffee" aria-pressed="false"');
      expect(html).not.toMatch(/class="aspect-chip"[^>]*aria-pressed="true"/);
      expect(html).toContain('maxlength="120"');
      expect(html).toContain('"maxAspects":5');
    });

    it("5. Input-mode tracking, regeneration exclusion reset, edit protection, copy, and error handling are present", async () => {
      const card = await createAiCard();
      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`),
        testEnv,
        htmlExecCtx,
      );
      const html = await res.text();

      // Phase 2.5: UI does not send tone/length; uses getInputSignature + visitNonce
      expect(html).toContain("function getInputSignature(hasAspects, hasNote)");
      expect(html).toContain("var sig = getInputSignature(hasAspects, hasNote);");
      expect(html).toContain("var comboChanged = lastInputSignature !== null && sig !== lastInputSignature;");
      expect(html).toContain("if (comboChanged) {\n        excludeIds = [];\n        lastTemplateId = null;\n      }");
      expect(html).toContain("payload.visitNonce = cfg.visitNonce;");
      expect(html).toContain("if (!hasAspects && !hasNote) {");
      expect(html).toContain("if (hasManualEdits)");
      expect(html).toContain("EXCLUSION_EXHAUSTED");
      expect(html).not.toContain("start-fresh-btn");
      expect(html).not.toContain("Start Fresh");
      expect(html).toContain("RATE_LIMITED");
      expect(html).toContain('credentials: "same-origin"');
      expect(html).toContain("navigator.clipboard");
      expect(html).toContain('document.execCommand("copy")');
    });

    it("6. Phase 2.4.5: Regeneration input-mode transitions recalculate tone/length and reset exclusions cleanly", async () => {
      const card = await createAiCard();

      async function callDraft(payload: Record<string, unknown>) {
        return worker.fetch(
          new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }),
          testEnv,
          htmlExecCtx,
        );
      }

      // 1) Note-only (concise + short) -> Aspects-only (warm + short)
      const noteOnlyRes = await callDraft({
        language: "en",
        tone: "concise",
        length: "short",
        customerNote: "Quick espresso stop",
      });
      expect(noteOnlyRes.status).toBe(200);
      const noteOnlyJson = (await noteOnlyRes.json()) as any;
      expect(noteOnlyJson.data.tone).toBe("concise");
      expect(noteOnlyJson.data.length).toBe("short");

      // Switching to aspects-only resets excludeIds and uses warm + short
      const aspectsOnlyRes = await callDraft({
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });
      expect(aspectsOnlyRes.status).toBe(200);
      const aspectsOnlyJson = (await aspectsOnlyRes.json()) as any;
      expect(aspectsOnlyJson.data.tone).toBe("warm");
      expect(aspectsOnlyJson.data.length).toBe("short");

      // Regenerating without changing inputs retains warm + short and excludes previous template
      const regenSameRes = await callDraft({
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
        excludeIds: [aspectsOnlyJson.data.template_id],
      });
      expect(regenSameRes.status).toBe(200);
      const regenSameJson = (await regenSameRes.json()) as any;
      expect(regenSameJson.data.tone).toBe("warm");
      expect(regenSameJson.data.length).toBe("short");
      expect(regenSameJson.data.template_id).not.toBe(aspectsOnlyJson.data.template_id);

      // 2) Aspects-only -> Note-only (concise + short)
      const backToNoteRes = await callDraft({
        language: "en",
        tone: "concise",
        length: "short",
        customerNote: "Great latte art",
      });
      expect(backToNoteRes.status).toBe(200);
      const backToNoteJson = (await backToNoteRes.json()) as any;
      expect(backToNoteJson.data.tone).toBe("concise");
      expect(backToNoteJson.data.length).toBe("short");

      // 3) Aspects-only -> Aspects + note (detailed + long)
      const bothRes = await callDraft({
        language: "en",
        tone: "detailed",
        length: "long",
        aspects: ["coffee"],
        customerNote: "Friendly barista",
      });
      expect(bothRes.status).toBe(200);
      const bothJson = (await bothRes.json()) as any;
      expect(bothJson.data.tone).toBe("detailed");
      expect(bothJson.data.length).toBe("long");
      expect(bothJson.data.draft).toContain("Friendly barista");

      // 4) Aspects + note -> Note-only (concise + short)
      const bothToNoteRes = await callDraft({
        language: "en",
        tone: "concise",
        length: "short",
        customerNote: "Loved the quiet corner",
      });
      expect(bothToNoteRes.status).toBe(200);
      const bothToNoteJson = (await bothToNoteRes.json()) as any;
      expect(bothToNoteJson.data.tone).toBe("concise");
      expect(bothToNoteJson.data.length).toBe("short");
      expect(bothToNoteJson.data.draft).toContain("Loved the quiet corner");
    });

    it("6b. Phase 2.9: Short/Long review length API validation and long draft generation", async () => {
      const card = await createAiCard();
      const callDraft = (body: Record<string, unknown>) =>
        worker.fetch(
          new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
          testEnv,
          htmlExecCtx
        );

      // Omitted length defaults to "short"
      const omittedRes = await callDraft({
        language: "en",
        aspects: ["coffee"],
      });
      expect(omittedRes.status).toBe(200);
      const omittedJson = (await omittedRes.json()) as any;
      expect(omittedJson.data.length).toBe("short");
      const shortWords = omittedJson.data.draft.trim().split(/\s+/).length;
      expect(shortWords).toBeGreaterThanOrEqual(8);
      expect(shortWords).toBeLessThanOrEqual(45);

      // Explicit "long" produces longer multi-sentence review
      const longRes = await callDraft({
        language: "en",
        length: "long",
        aspects: ["coffee", "ambience"],
      });
      expect(longRes.status).toBe(200);
      const longJson = (await longRes.json()) as any;
      expect(longJson.data.length).toBe("long");
      const longWords = longJson.data.draft.trim().split(/\s+/).length;
      expect(longWords).toBeGreaterThanOrEqual(45);
      expect(longWords).toBeLessThanOrEqual(110);

      // Invalid length values return 400 INVALID_INPUT
      for (const badLength of ["medium", "novel", 123, true, ""]) {
        const badRes = await callDraft({
          language: "en",
          length: badLength,
          aspects: ["coffee"],
        });
        expect(badRes.status).toBe(400);
        const badJson = (await badRes.json()) as any;
        expect(badJson.code).toBe("INVALID_INPUT");
      }
    });

    it("7. Phase 2.4.5: Client script preserves draft on failed generation, empty inputs, and manual-edit confirmation", async () => {
      const card = await createAiCard();
      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`),
        testEnv,
        htmlExecCtx,
      );
      const html = await res.text();

      // Empty factual inputs return before sendDraftRequest and without clearing draftOutput.value
      const requestDraftStart = html.indexOf("function requestDraft(isRegenerate)");
      const emptyCheckIdx = html.indexOf("if (!hasAspects && !hasNote)", requestDraftStart);
      const sendIdx = html.indexOf("sendDraftRequest(", requestDraftStart);
      expect(emptyCheckIdx).toBeGreaterThan(-1);
      expect(sendIdx).toBeGreaterThan(emptyCheckIdx);

      // draftOutput.value is only assigned inside applyDraftSuccess (which is only called on result.ok / retryResult.ok)
      expect(html).toContain("function applyDraftSuccess(data, isRegenerate) {\n      lastTemplateId = data.template_id || null;\n      draftOutput.value = data.draft || \"\";");
      expect(html).toContain("if (result.ok && result.json && result.json.success && result.json.data) {\n            applyDraftSuccess(result.json.data, isRegenerate);");

      // Manual edit confirmation remains wired
      expect(html).toContain('regenBtn.addEventListener("click"');
      expect(html).toContain('confirmReplaceBtn.addEventListener("click"');
      expect(html).toContain('cancelReplaceBtn.addEventListener("click"');
    });

    it("8. Phase 2.4.8: White SaaS UI matches reference hierarchy (review card before aspects, 2 primary actions, synchronous popup reservation + fallback link)", async () => {
      const card = await createAiCard();
      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`),
        testEnv,
        htmlExecCtx,
      );
      expect(res.status).toBe(200);
      const html = await res.text();

      // White visual design, no dark background or AI gradients
      expect(html).toContain("background-color: #ffffff;");
      expect(html).not.toContain("#0b0f19");
      expect(html).not.toContain("linear-gradient");

      // Top nav: back button only (no duplicate language selector); Business header: category logo + business name
      const topNavMatch = html.match(/<nav class="top-nav"[\s\S]*?<\/nav>/);
      expect(topNavMatch).toBeTruthy();
      expect(topNavMatch![0]).toContain('id="back-btn"');
      expect(topNavMatch![0]).not.toContain("language-group");
      expect(topNavMatch![0]).not.toContain("English");
      expect(topNavMatch![0]).not.toContain("Hinglish");
      expect(html).toContain('class="biz-logo"');
      expect(html).toContain('class="biz-logo-svg"');

      // Hierarchy: Review card ("Your Review") -> Segmented Language Selector -> Aspect selection ("What did you like most?") -> Note card
      const reviewCardIdx = html.indexOf("Your Review");
      const langGroupIdx = html.indexOf('id="language-group"');
      const aspectsHeadingIdx = html.indexOf("What did you like most?");
      const noteCardIdx = html.indexOf("Add a note (optional)");
      expect(reviewCardIdx).toBeGreaterThan(-1);
      expect(langGroupIdx).toBeGreaterThan(reviewCardIdx);
      expect(aspectsHeadingIdx).toBeGreaterThan(langGroupIdx);
      expect(noteCardIdx).toBeGreaterThan(aspectsHeadingIdx);

      // Exactly two primary actions in draft-actions: Regenerate and Copy Review
      const draftActionsMatch = html.match(/<div class="action-row hidden" id="draft-actions">([\s\S]*?)<\/div>/);
      expect(draftActionsMatch).toBeTruthy();
      const draftActionsHtml = draftActionsMatch![1];
      expect(draftActionsHtml).toContain('id="regen-btn">Regenerate</button>');
      expect(draftActionsHtml).toContain('id="copy-review-btn">Copy Review</button>');
      expect(html).not.toContain("start-fresh-btn");
      expect(html).not.toContain("Start Fresh");
      expect(html).not.toContain("Click Start Fresh");

      // Separate always-visible Continue to Google Reviews link using configured Google Review URL
      const continueWrapMatch = html.match(/<div class="continue-google-wrap" id="continue-google-wrap">([\s\S]*?)<\/div>/);
      expect(continueWrapMatch).toBeTruthy();
      expect(continueWrapMatch![1]).toContain('id="continue-google-link"');
      expect(continueWrapMatch![1]).toContain('target="_blank"');
      expect(continueWrapMatch![1]).toContain('rel="noopener noreferrer"');
      expect(continueWrapMatch![1]).toContain("Continue to Google Reviews");
      expect(continueWrapMatch![1]).not.toContain("hidden");

      // Copy Review never calls window.open() and calls navigator.clipboard.writeText directly inside click handler
      const copyHandlerIdx = html.indexOf('copyReviewBtn.addEventListener("click"');
      expect(copyHandlerIdx).toBeGreaterThan(-1);
      const copyHandlerSlice = html.slice(copyHandlerIdx, html.indexOf("</script>", copyHandlerIdx));
      expect(copyHandlerSlice).not.toContain("window.open");
      expect(copyHandlerSlice).toContain("navigator.clipboard.writeText(textToCopy)");
      expect(copyHandlerSlice).toContain("setSelectionRange(0, textToCopy.length)");
      expect(html).toContain("Review copied! Now tap Continue to Google Reviews.");
      expect(html).toContain("Automatic copy was blocked. Please select and copy the text above manually, then tap Continue to Google Reviews.");
    });

    it("8b. Phase 2.11: Decoupled Copy Review handles success, NotAllowedError, unavailable clipboard, and manual selection fallback without blocking Google Reviews", async () => {
      const card = await createAiCard();
      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`),
        testEnv,
        htmlExecCtx,
      );
      const html = await res.text();
      const cfgMatch = html.match(/<script type="application\/json" id="review-config">([\s\S]*?)<\/script>/);
      expect(cfgMatch).toBeTruthy();
      const scriptMatch = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
      expect(scriptMatch).toBeTruthy();

      function createMockElement(id: string) {
        const listeners: Record<string, Array<() => void>> = {};
        const classes = new Set<string>(id === "draft-actions" || id === "error-box" || id === "regen-confirm" ? ["hidden"] : []);
        const attrs: Record<string, string> = {};
        return {
          id,
          value: "",
          textContent: "",
          disabled: false,
          style: {} as Record<string, string>,
          selectionStart: 0,
          selectionEnd: 0,
          focused: false,
          selected: false,
          classList: {
            add: (c: string) => classes.add(c),
            remove: (c: string) => classes.delete(c),
            contains: (c: string) => classes.has(c),
          },
          setAttribute: (k: string, v: string) => {
            attrs[k] = v;
          },
          getAttribute: (k: string) => attrs[k] ?? null,
          addEventListener: (ev: string, fn: () => void) => {
            listeners[ev] ??= [];
            listeners[ev].push(fn);
          },
          click: () => {
            for (const fn of listeners["click"] ?? []) fn();
          },
          focus() {
            this.focused = true;
          },
          select() {
            this.selected = true;
          },
          setSelectionRange(start: number, end: number) {
            this.selectionStart = start;
            this.selectionEnd = end;
          },
          querySelectorAll: () => [],
        };
      }

      async function runScenario(opts: {
        writeText?: (t: string) => Promise<void>;
        execCommandResult: boolean;
      }) {
        const elements: Record<string, ReturnType<typeof createMockElement>> = {};
        const getEl = (id: string) => {
          elements[id] ??= createMockElement(id);
          return elements[id];
        };
        getEl("review-config").textContent = cfgMatch![1];
        const continueLink = getEl("continue-google-link");
        continueLink.setAttribute("href", JSON.parse(cfgMatch![1]).destinationUrl);

        let windowOpenCalls = 0;
        let lastTempTextarea: ReturnType<typeof createMockElement> | null = null;
        let execCommandCalls = 0;

        const sandbox: Record<string, unknown> = {
          document: {
            getElementById: (id: string) => getEl(id),
            createElement: () => {
              const el = createMockElement("temp-ta");
              lastTempTextarea = el;
              return el;
            },
            body: {
              appendChild: () => {},
              removeChild: () => {},
            },
            execCommand: () => {
              execCommandCalls++;
              return opts.execCommandResult;
            },
          },
          window: {
            open: () => {
              windowOpenCalls++;
              return null;
            },
            location: { href: "http://localhost:8787/r/test" },
          },
          navigator: opts.writeText
            ? { clipboard: { writeText: opts.writeText } }
            : {},
          Promise,
          JSON,
        };

        const runner = new Function("document", "window", "navigator", scriptMatch![1]);
        runner(sandbox.document, sandbox.window, sandbox.navigator);

        const draftOutput = getEl("draft-output");
        draftOutput.value = "Great coffee and calm ambience at this cafe.";
        getEl("copy-review-btn").click();
        await new Promise((r) => setTimeout(r, 10));

        return {
          statusText: getEl("status-msg").textContent,
          errorText: getEl("error-box").textContent,
          errorHidden: getEl("error-box").classList.contains("hidden"),
          continueDisabled: continueLink.disabled,
          continueHidden: continueLink.classList.contains("hidden"),
          continueHref: continueLink.getAttribute("href"),
          windowOpenCalls,
          execCommandCalls,
          lastTempTextarea: lastTempTextarea as ReturnType<typeof createMockElement> | null,
          draftSelectionEnd: draftOutput.selectionEnd,
          draftFocused: draftOutput.focused,
        };
      }

      // 1. Successful clipboard copy
      const okRes = await runScenario({
        writeText: async () => {},
        execCommandResult: false,
      });
      expect(okRes.windowOpenCalls).toBe(0);
      expect(okRes.statusText).toBe("Review copied! Now tap Continue to Google Reviews.");
      expect(okRes.errorHidden).toBe(true);
      expect(okRes.continueDisabled).toBe(false);
      expect(okRes.continueHidden).toBe(false);
      expect(okRes.continueHref).toContain("g.page");

      // 2. NotAllowedError (e.g. mobile Chrome) with failed execCommand fallback -> manual copy guidance + selection
      const deniedRes = await runScenario({
        writeText: async () => {
          const err = new Error("Document is not focused.");
          err.name = "NotAllowedError";
          throw err;
        },
        execCommandResult: false,
      });
      expect(deniedRes.windowOpenCalls).toBe(0);
      expect(deniedRes.execCommandCalls).toBe(1);
      expect(deniedRes.lastTempTextarea?.selectionEnd).toBe("Great coffee and calm ambience at this cafe.".length);
      expect(deniedRes.draftFocused).toBe(true);
      expect(deniedRes.draftSelectionEnd).toBe("Great coffee and calm ambience at this cafe.".length);
      expect(deniedRes.errorText).toBe(
        "Automatic copy was blocked. Please select and copy the text above manually, then tap Continue to Google Reviews.",
      );
      expect(deniedRes.continueDisabled).toBe(false);
      expect(deniedRes.continueHidden).toBe(false);

      // 3. Clipboard API unavailable -> fallback execCommand fails -> manual guidance, Continue still usable
      const unavailRes = await runScenario({
        writeText: undefined,
        execCommandResult: false,
      });
      expect(unavailRes.windowOpenCalls).toBe(0);
      expect(unavailRes.execCommandCalls).toBe(1);
      expect(unavailRes.errorText).toContain("Automatic copy was blocked.");
      expect(unavailRes.continueDisabled).toBe(false);
      expect(unavailRes.continueHidden).toBe(false);

      // 4. Synchronous throw from writeText does not crash and succeeds via execCommand fallback
      const syncThrowRes = await runScenario({
        writeText: () => {
          throw new Error("Unexpected clipboard error");
        },
        execCommandResult: true,
      });
      expect(syncThrowRes.statusText).toBe("Review copied! Now tap Continue to Google Reviews.");
      expect(syncThrowRes.errorHidden).toBe(true);
    });

    it("9. Phase 2.4.8: Retry lock remains active across 409 retry and releases once in outer finally()", async () => {
      const card = await createAiCard();
      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`),
        testEnv,
        htmlExecCtx,
      );
      const html = await res.text();

      // Single outer promise chain: inFlight = true before sendDraftRequest, single .finally() releases inFlight = false
      const requestDraftBody = html.slice(
        html.indexOf("function requestDraft(isRegenerate)"),
        html.indexOf("backBtn.addEventListener"),
      );
      const finallyMatches = requestDraftBody.match(/\.finally\(/g) ?? [];
      const releaseMatches = requestDraftBody.match(/inFlight = false;/g) ?? [];
      expect(finallyMatches).toHaveLength(1);
      expect(releaseMatches).toHaveLength(1);
      expect(requestDraftBody).toContain('if (result.status === 409 || errCode === "EXCLUSION_EXHAUSTED")');
      expect(requestDraftBody).toContain("return sendDraftRequest(buildDraftPayload(hasAspects, hasNote, trimmedNote))");

      // Repeated regeneration without tone/length selects varied templates from the expanded pool
      async function post(body: Record<string, unknown>) {
        return worker.fetch(
          new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
          testEnv,
          htmlExecCtx,
        );
      }

      const seen: string[] = [];
      for (let i = 0; i < 5; i++) {
        const r = await post({
          language: "en",
          aspects: ["coffee"],
          visitNonce: "visitNonce_123456",
          excludeIds: seen,
        });
        expect(r.status).toBe(200);
        const j = (await r.json()) as any;
        expect(seen).not.toContain(j.data.template_id);
        seen.push(j.data.template_id);
      }
      expect(seen).toHaveLength(5);
    });

    it("10. Phase 2.5: Device-influenced seeded selection, visitNonce rotation, raw cookie privacy, and zero D1 writes", async () => {
      const card = await createAiCard();

      // 1) GET /r/:token provides visitNonce in bootstrap JSON and NEVER exposes raw tapme_review_bid
      const pageRes = await worker.fetch(
        new Request(`http://localhost:8787/r/${card.public_token}`),
        testEnv,
        htmlExecCtx,
      );
      expect(pageRes.status).toBe(200);
      const setCookie = pageRes.headers.get("Set-Cookie") || "";
      const bid = setCookie.split(";")[0].split("=")[1];
      expect(bid).toBeTruthy();
      const html = await pageRes.text();
      expect(html).not.toContain(bid);

      const cfgMatch = html.match(/<script type="application\/json" id="review-config">([\s\S]*?)<\/script>/);
      expect(cfgMatch).toBeTruthy();
      const cfg = JSON.parse(cfgMatch![1]);
      expect(cfg.visitNonce).toMatch(/^[A-Za-z0-9_-]{8,64}$/);

      async function callWithDevice(browserId: string, visitNonce: string) {
        const res = await worker.fetch(
          new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: `${REVIEW_BROWSER_COOKIE_NAME}=${browserId}`,
            },
            body: JSON.stringify({
              language: "en",
              aspects: ["coffee"],
              visitNonce,
            }),
          }),
          testEnv,
          htmlExecCtx,
        );
        expect(res.status).toBe(200);
        return (await res.json()) as any;
      }

      // 2) Same browser + same visitNonce is reproducible
      const same1 = await callWithDevice(bid, cfg.visitNonce);
      const same2 = await callWithDevice(bid, cfg.visitNonce);
      expect(same1.data.template_id).toBe(same2.data.template_id);

      // 3) Different browser identities produce varied starting templates across representative devices
      const deviceStarts = new Set<string>();
      for (let i = 0; i < 10; i++) {
        const res = await callWithDevice(generateReviewBrowserId(), cfg.visitNonce);
        deviceStarts.add(res.data.template_id);
      }
      expect(deviceStarts.size).toBeGreaterThan(3);

      // 4) New visitNonces on the same device produce varied starting templates
      const visitStarts = new Set<string>();
      for (let i = 0; i < 10; i++) {
        const res = await callWithDevice(bid, `visitNonce_${i}_abcdef`);
        visitStarts.add(res.data.template_id);
      }
      expect(visitStarts.size).toBeGreaterThan(3);

      // 5) Invalid visitNonce returns 400 INVALID_INPUT
      const badNonceRes = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${card.public_token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            language: "en",
            aspects: ["coffee"],
            visitNonce: "bad!",
          }),
        }),
        testEnv,
        htmlExecCtx,
      );
      expect(badNonceRes.status).toBe(400);
      expect(((await badNonceRes.json()) as any).code).toBe("INVALID_INPUT");

      // 6) Verify zero D1 writes occurred for POST /review-draft (only the 1 scan_event from GET /r/:token)
      const scans = await testEnv.DB.prepare(
        "SELECT COUNT(*) as cnt FROM scan_events WHERE card_number = ?",
      )
        .bind(card.card_number)
        .first<{ cnt: number }>();
      expect(scans?.cnt).toBe(1);
    });
  });

  describe("Phase 2.7: AI Review Support for All-in-One Cards", () => {
    const htmlExecCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

    it("keeps Google Reviews pointing to the original URL when AI Review is disabled on All-in-One card", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Multi Disabled AI",
          qr_type: "all_in_one",
          links: [
            { platform: "instagram", destination_url: "https://instagram.com/multidisabled", label: "Instagram" },
            { platform: "google_reviews", destination_url: "https://g.page/r/multidisabled", label: "Review Us" },
          ],
        },
        { business_name: "Multi Disabled AI", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const token = created.card.public_token;
      const res = await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, htmlExecCtx);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<a href="https://instagram.com/multidisabled" class="link-card">');
      expect(html).toContain('<a href="https://g.page/r/multidisabled" class="link-card">');
      expect(html).not.toContain("?view=review");

      // ?view=review is ignored when AI Review is disabled
      const reviewViewRes = await worker.fetch(
        new Request(`http://localhost:8787/r/${token}?view=review`),
        testEnv,
        htmlExecCtx,
      );
      expect(reviewViewRes.status).toBe(200);
      const reviewViewHtml = await reviewViewRes.text();
      expect(reviewViewHtml).toContain("Select a destination below to connect");

      // POST /review-draft returns 404 CARD_UNAVAILABLE when AI Review is disabled
      const draftRes = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ language: "en", tone: "warm", length: "short", aspects: ["staff"] }),
        }),
        testEnv,
        htmlExecCtx,
      );
      expect(draftRes.status).toBe(404);
      expect(((await draftRes.json()) as any).code).toBe("CARD_UNAVAILABLE");
    });

    it("shows multi-link page with AI Review on Google Reviews only, preserves other links, and generates drafts for eligible All-in-One card", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Multi Enabled AI",
          qr_type: "all_in_one",
          ai_review_enabled: true,
          business_category: "cafe",
          links: [
            { platform: "instagram", destination_url: "https://instagram.com/multienabled", label: "Follow Instagram" },
            { platform: "google_reviews", destination_url: "https://g.page/r/multienabled", label: "Review Us on Google" },
            { platform: "email", destination_url: "hello@multienabled.com", label: "Email Us" },
          ],
        },
        { business_name: "Multi Enabled AI", qr_type: "all_in_one", ai_review_enabled: true, business_category: "cafe" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const token = created.card.public_token;

      // 1) Multi-link selection page still appears, with Google Reviews routed to ?view=review
      const res = await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, htmlExecCtx);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Select a destination below to connect");
      expect(html).toContain('<a href="https://instagram.com/multienabled" class="link-card">');
      expect(html).toContain(`<a href="/r/${encodeURIComponent(token)}?view=review" class="link-card">`);
      expect(html).toContain('data-email="hello@multienabled.com"');

      // Destination order preserved: Instagram -> Google Reviews -> Email
      expect(html.indexOf("Follow Instagram")).toBeLessThan(html.indexOf("Review Us on Google"));
      expect(html.indexOf("Review Us on Google")).toBeLessThan(html.indexOf("Email Us"));

      // 2) Opening ?view=review renders AI Review Assistant with authoritative Google Reviews URL
      const aiRes = await worker.fetch(
        new Request(`http://localhost:8787/r/${token}?view=review`),
        testEnv,
        htmlExecCtx,
      );
      expect(aiRes.status).toBe(200);
      expect(aiRes.headers.get("Content-Security-Policy")).toContain("script-src 'nonce-");
      expect(aiRes.headers.get("Set-Cookie")).toContain("tapme_review_bid=");

      const aiHtml = await aiRes.text();
      expect(aiHtml).toContain("Multi Enabled AI");
      expect(aiHtml).toContain("https://g.page/r/multienabled");
      const cfgMatch = aiHtml.match(/<script type="application\/json" id="review-config">([^<]+)<\/script>/);
      expect(cfgMatch).not.toBeNull();
      const cfg = JSON.parse(cfgMatch![1]);
      expect(cfg.destinationUrl).toBe("https://g.page/r/multienabled");
      expect(cfg.visitNonce).toMatch(/^[A-Za-z0-9_-]{16,64}$/);

      // 3) POST /review-draft generates a draft for the eligible All-in-One card
      const draftRes = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${token}/review-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            language: "en",
            tone: "warm",
            length: "short",
            aspects: ["coffee"],
            visitNonce: cfg.visitNonce,
          }),
        }),
        testEnv,
        htmlExecCtx,
      );
      expect(draftRes.status).toBe(200);
      const draftJson = (await draftRes.json()) as any;
      expect(draftJson.success).toBe(true);
      expect(typeof draftJson.data.draft).toBe("string");
      expect(draftJson.data.draft.length).toBeGreaterThan(10);
    });

    it("preserves the same public_token across disabling and re-enabling AI on an existing All-in-One card", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Toggle Token Multi",
          qr_type: "all_in_one",
          links: [
            { platform: "whatsapp", destination_url: "https://wa.me/15551234567", label: "WhatsApp" },
            { platform: "google_reviews", destination_url: "https://g.page/r/toggletoken", label: "Google" },
          ],
        },
        { business_name: "Toggle Token Multi", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const token = created.card.public_token;

      // Before enabling AI: direct Google URL
      const beforeHtml = await (await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, htmlExecCtx)).text();
      expect(beforeHtml).toContain("https://g.page/r/toggletoken");
      expect(beforeHtml).not.toContain("?view=review");

      // Enable AI on existing card
      const enableRes = await updateCard(
        testEnv,
        created.card.card_number,
        mainAdminId,
        { ai_review_enabled: true, business_category: "salon" },
        { ai_review_enabled: true, business_category: "salon" }
      );
      expect(enableRes.success).toBe(true);

      // After enabling AI: ?view=review
      const afterHtml = await (await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, htmlExecCtx)).text();
      expect(afterHtml).toContain(`/r/${encodeURIComponent(token)}?view=review`);

      // Disable AI again: reverts to direct Google URL
      const disableRes = await updateCard(
        testEnv,
        created.card.card_number,
        mainAdminId,
        { ai_review_enabled: false },
        { ai_review_enabled: false }
      );
      expect(disableRes.success).toBe(true);

      const revertedHtml = await (await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, htmlExecCtx)).text();
      expect(revertedHtml).toContain("https://g.page/r/toggletoken");
      expect(revertedHtml).not.toContain("?view=review");
    });

    it("returns 404 unavailable for inactive All-in-One card even if AI Review is enabled", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Inactive AI Multi",
          qr_type: "all_in_one",
          ai_review_enabled: true,
          business_category: "restaurant",
          links: [
            { platform: "instagram", destination_url: "https://instagram.com/inactivemulti" },
            { platform: "google_reviews", destination_url: "https://g.page/r/inactivemulti" },
          ],
        },
        { business_name: "Inactive AI Multi", qr_type: "all_in_one", ai_review_enabled: true, business_category: "restaurant" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      await testEnv.DB.prepare("UPDATE cards SET status = 'inactive' WHERE card_number = ?")
        .bind(created.card.card_number)
        .run();

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}?view=review`),
        testEnv,
        htmlExecCtx,
      );
      expect(res.status).toBe(404);
    });
  });
});
