/**
 * TapMe Security Hardening — Stage 1B
 * Authentication HTTP Integration Tests
 *
 * Comprehensive end-to-end integration tests for the authentication HTTP endpoints:
 * - POST /api/auth/login
 * - POST /api/auth/logout
 * - GET /api/auth/me
 * - Concurrent session handling
 * - Origin / CSRF enforcement
 * - Rate limiting enforcement
 *
 * Strictly tests HTTP request and response structures, status codes,
 * cookies, database state transitions, and error sanitization.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import type { AppEnv } from "../types";
import { hashPassword } from "./password";
import { createSession, createSessionCookie } from "./session";
import worker from "../index";

const testEnv = env as AppEnv;

const ctx = {
	waitUntil: () => {},
	passThroughOnException: () => {},
} as any;

const TRUSTED_ORIGIN = "http://localhost:5173";
const UNTRUSTED_ORIGIN = "https://evil-attacker.com";

// Helper to extract session token from Set-Cookie header string
function parseCookieToken(cookieHeader: string | null): string | null {
	if (!cookieHeader) return null;
	const match = cookieHeader.match(/tapme_session=([A-Za-z0-9_-]+)/);
	return match ? match[1] : null;
}

// Track created admin IDs for clean teardown
let testAdminIds: string[] = [];

beforeEach(() => {
	testAdminIds = [];
});

afterEach(async () => {
	// Clean up all test data created during test execution
	if (testAdminIds.length > 0) {
		const placeholders = testAdminIds.map(() => "?").join(",");
		await testEnv.DB.prepare(
			`DELETE FROM sessions WHERE admin_id IN (${placeholders})`
		)
			.bind(...testAdminIds)
			.run();
		await testEnv.DB.prepare(
			`DELETE FROM admins WHERE id IN (${placeholders})`
		)
			.bind(...testAdminIds)
			.run();
	}
});

// Helper to create test accounts in D1 with properly hashed passwords
async function createTestAdmin(options: {
	role?: "main_admin" | "staff";
	status?: "active" | "disabled";
	deletedAt?: string | null;
	password?: string;
}): Promise<{ id: string; username: string; rawPassword: string }> {
	const id = crypto.randomUUID();
	const role = options.role ?? "main_admin";
	const username = `${role}_${id.slice(0, 8)}`;
	const rawPassword = options.password ?? "ValidTestPassword123!";
	const passwordHash = await hashPassword(rawPassword, testEnv.PASSWORD_PEPPER);
	const status = options.status ?? "active";
	const deletedAt = options.deletedAt ?? null;

	await testEnv.DB.prepare(
		`INSERT INTO admins (id, username, password_hash, role, status, deleted_at)
		 VALUES (?, ?, ?, ?, ?, ?)`
	)
		.bind(id, username, passwordHash, role, status, deletedAt)
		.run();

	testAdminIds.push(id);
	return { id, username, rawPassword };
}

describe("Authentication HTTP Integration Suite (Stage 1B)", () => {
	// =========================================================================
	// 1. POST /api/auth/login
	// =========================================================================
	describe("POST /api/auth/login", () => {
		it("logs in successfully with valid main_admin credentials", async () => {
			const { id, username, rawPassword } = await createTestAdmin({
				role: "main_admin",
			});

			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": `10.0.1.${testAdminIds.length}`,
				},
				body: JSON.stringify({
					username,
					password: rawPassword,
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(200);

			const json = (await response.json()) as any;
			expect(json.success).toBe(true);
			expect(json.data.id).toBe(id);
			expect(json.data.username).toBe(username);
			expect(json.data.role).toBe("main_admin");

			// Ensure sensitive credentials are never in the response body
			expect(json.data.password).toBeUndefined();
			expect(json.data.password_hash).toBeUndefined();
			expect(json.data.token).toBeUndefined();

			// Verify Set-Cookie header
			const setCookie = response.headers.get("Set-Cookie");
			expect(setCookie).not.toBeNull();
			expect(setCookie).toContain("tapme_session=");
			expect(setCookie).toContain("HttpOnly");
			expect(setCookie).toContain("Secure");
			expect(setCookie).toContain("SameSite=Lax");
			expect(setCookie).toContain("Path=/");
			expect(setCookie).toContain("Max-Age=86400");

			// Verify session in database
			const token = parseCookieToken(setCookie);
			expect(token).toBeTruthy();

			const sessionRow = await testEnv.DB.prepare(
				"SELECT admin_id, expires_at FROM sessions WHERE admin_id = ?"
			)
				.bind(id)
				.first<{ admin_id: string; expires_at: string }>();

			expect(sessionRow).not.toBeNull();
			expect(sessionRow!.admin_id).toBe(id);

			// Verify expiration is roughly 24 hours in the future
			const expiresAt = new Date(sessionRow!.expires_at).getTime();
			const now = Date.now();
			expect(expiresAt).toBeGreaterThan(now + 23 * 3600 * 1000);
			expect(expiresAt).toBeLessThanOrEqual(now + 25 * 3600 * 1000);

			// Verify last_login_at timestamp updated
			const adminRow = await testEnv.DB.prepare(
				"SELECT last_login_at FROM admins WHERE id = ?"
			)
				.bind(id)
				.first<{ last_login_at: string | null }>();

			expect(adminRow?.last_login_at).not.toBeNull();
		});

		it("logs in successfully with valid staff credentials", async () => {
			const { id, username, rawPassword } = await createTestAdmin({
				role: "staff",
			});

			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": `10.0.2.${testAdminIds.length}`,
				},
				body: JSON.stringify({
					username,
					password: rawPassword,
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(200);

			const json = (await response.json()) as any;
			expect(json.success).toBe(true);
			expect(json.data.id).toBe(id);
			expect(json.data.role).toBe("staff");

			const setCookie = response.headers.get("Set-Cookie");
			expect(setCookie).toContain("tapme_session=");
		});

		it("rejects invalid password with 401 and generic error message", async () => {
			const { id, username } = await createTestAdmin({
				role: "main_admin",
			});

			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": `10.0.3.${testAdminIds.length}`,
				},
				body: JSON.stringify({
					username,
					password: "WrongPassword123!",
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(401);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toBe("Invalid username or password.");

			// No cookie should be issued on failure
			expect(response.headers.get("Set-Cookie")).toBeNull();

			// No session should be created in the database
			const sessionCount = await testEnv.DB.prepare(
				"SELECT count(*) as count FROM sessions WHERE admin_id = ?"
			)
				.bind(id)
				.first<{ count: number }>();

			expect(sessionCount?.count).toBe(0);
		});

		it("rejects nonexistent username with 401 and generic error message", async () => {
			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": "10.0.4.1",
				},
				body: JSON.stringify({
					username: "ghost_user_does_not_exist",
					password: "SomePassword123!",
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(401);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toBe("Invalid username or password.");
			expect(response.headers.get("Set-Cookie")).toBeNull();
		});

		it("rejects missing username with 400", async () => {
			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": "10.0.5.1",
				},
				body: JSON.stringify({
					password: "ValidPassword123!",
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(400);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toContain("Username and password are required");
			expect(response.headers.get("Set-Cookie")).toBeNull();
		});

		it("rejects missing password with 400", async () => {
			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": "10.0.5.2",
				},
				body: JSON.stringify({
					username: "admin_user",
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(400);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toContain("Username and password are required");
			expect(response.headers.get("Set-Cookie")).toBeNull();
		});

		it("rejects malformed JSON body with 400", async () => {
			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": "10.0.5.3",
				},
				body: "{ broken json string",
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(400);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toBe("Invalid request body.");
			expect(response.headers.get("Set-Cookie")).toBeNull();
		});

		it("rejects empty JSON object body with 400", async () => {
			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": "10.0.5.4",
				},
				body: JSON.stringify({}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(400);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toContain("Username and password are required");
		});

		it("rejects disabled staff account with 401", async () => {
			const { id, username, rawPassword } = await createTestAdmin({
				role: "staff",
				status: "disabled",
			});

			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": "10.0.6.1",
				},
				body: JSON.stringify({
					username,
					password: rawPassword,
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(401);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toBe("Invalid username or password.");
			expect(response.headers.get("Set-Cookie")).toBeNull();

			const sessionCount = await testEnv.DB.prepare(
				"SELECT count(*) as count FROM sessions WHERE admin_id = ?"
			)
				.bind(id)
				.first<{ count: number }>();
			expect(sessionCount?.count).toBe(0);
		});

		it("rejects soft-deleted staff account with 401", async () => {
			const { id, username, rawPassword } = await createTestAdmin({
				role: "staff",
				status: "disabled",
				deletedAt: new Date().toISOString(),
			});

			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": "10.0.6.2",
				},
				body: JSON.stringify({
					username,
					password: rawPassword,
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(401);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toBe("Invalid username or password.");
			expect(response.headers.get("Set-Cookie")).toBeNull();

			const sessionCount = await testEnv.DB.prepare(
				"SELECT count(*) as count FROM sessions WHERE admin_id = ?"
			)
				.bind(id)
				.first<{ count: number }>();
			expect(sessionCount?.count).toBe(0);
		});

		it("rejects disabled main_admin account with 401", async () => {
			const { id, username, rawPassword } = await createTestAdmin({
				role: "main_admin",
				status: "disabled",
			});

			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					"CF-Connecting-IP": "10.0.6.3",
				},
				body: JSON.stringify({
					username,
					password: rawPassword,
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(401);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toBe("Invalid username or password.");
			expect(response.headers.get("Set-Cookie")).toBeNull();

			const sessionCount = await testEnv.DB.prepare(
				"SELECT count(*) as count FROM sessions WHERE admin_id = ?"
			)
				.bind(id)
				.first<{ count: number }>();
			expect(sessionCount?.count).toBe(0);
		});

		it("rejects login request missing Origin header with 403 (CSRF guard)", async () => {
			const { username, rawPassword } = await createTestAdmin({
				role: "main_admin",
			});

			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					// No Origin header
					"CF-Connecting-IP": "10.0.7.1",
				},
				body: JSON.stringify({
					username,
					password: rawPassword,
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(403);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toContain("Forbidden: untrusted origin");
			expect(response.headers.get("Set-Cookie")).toBeNull();
		});

		it("rejects login request with untrusted Origin header with 403 (CSRF guard)", async () => {
			const { username, rawPassword } = await createTestAdmin({
				role: "main_admin",
			});

			const request = new Request("http://localhost:8787/api/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: UNTRUSTED_ORIGIN,
					"CF-Connecting-IP": "10.0.7.2",
				},
				body: JSON.stringify({
					username,
					password: rawPassword,
				}),
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(403);

			const json = (await response.json()) as any;
			expect(json.success).toBe(false);
			expect(json.error).toContain("Forbidden: untrusted origin");
			expect(response.headers.get("Set-Cookie")).toBeNull();
		});

		it("enforces account-level rate limiting after threshold is exceeded", async () => {
			// Account limiter has limit: 5 in wrangler.jsonc
			const testIp = "192.168.10.1";
			const targetUsername = `ratelimit_target_${crypto.randomUUID().slice(0, 8)}`;

			const responses: Response[] = [];

			for (let i = 0; i < 6; i++) {
				const req = new Request("http://localhost:8787/api/auth/login", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: TRUSTED_ORIGIN,
						"CF-Connecting-IP": testIp,
					},
					body: JSON.stringify({
						username: targetUsername,
						password: "AnyPassword123!",
					}),
				});

				responses.push(await worker.fetch(req, testEnv, ctx));
			}

			// First 5 attempts should reach authentication (401 because user doesn't exist)
			for (let i = 0; i < 5; i++) {
				expect(responses[i].status).toBe(401);
			}

			// 6th attempt should be blocked by AUTH_ACCOUNT_LIMITER (429)
			expect(responses[5].status).toBe(429);
			const rateLimitedJson = (await responses[5].json()) as any;
			expect(rateLimitedJson.success).toBe(false);
			expect(rateLimitedJson.error).toContain("Too many login attempts");
		});

		it("enforces IP-level rate limiting after IP threshold is exceeded", async () => {
			// IP limiter has limit: 10 in wrangler.jsonc
			const testIp = "192.168.20.1";

			const responses: Response[] = [];

			// Use different usernames to test IP-level exhaustion without tripping account limit (5)
			for (let i = 0; i < 11; i++) {
				const req = new Request("http://localhost:8787/api/auth/login", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: TRUSTED_ORIGIN,
						"CF-Connecting-IP": testIp,
					},
					body: JSON.stringify({
						username: `user_diff_${i}_${crypto.randomUUID().slice(0, 6)}`,
						password: "AnyPassword123!",
					}),
				});

				responses.push(await worker.fetch(req, testEnv, ctx));
			}

			// First 10 attempts return 401
			for (let i = 0; i < 10; i++) {
				expect(responses[i].status).toBe(401);
			}

			// 11th attempt should be blocked by AUTH_IP_LIMITER (429)
			expect(responses[10].status).toBe(429);
			const rateLimitedJson = (await responses[10].json()) as any;
			expect(rateLimitedJson.success).toBe(false);
			expect(rateLimitedJson.error).toContain("Too many login attempts");
		});
	});

	// =========================================================================
	// 2. POST /api/auth/logout
	// =========================================================================
	describe("POST /api/auth/logout", () => {
		it("logs out valid authenticated session, deleting session row and expiring cookie", async () => {
			const { id } = await createTestAdmin({ role: "main_admin" });
			const session = await createSession(testEnv, id);
			const cookie = createSessionCookie(testEnv, session.token);

			// Verify session exists before logout
			const beforeCount = await testEnv.DB.prepare(
				"SELECT count(*) as count FROM sessions WHERE admin_id = ?"
			)
				.bind(id)
				.first<{ count: number }>();
			expect(beforeCount?.count).toBe(1);

			const request = new Request("http://localhost:8787/api/auth/logout", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					Cookie: cookie,
				},
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(200);

			const json = (await response.json()) as any;
			expect(json.success).toBe(true);
			expect(json.data.message).toBe("Logged out.");

			// Verify Set-Cookie header clears the cookie with Max-Age=0
			const setCookie = response.headers.get("Set-Cookie");
			expect(setCookie).not.toBeNull();
			expect(setCookie).toContain("tapme_session=;");
			expect(setCookie).toContain("Max-Age=0");
			expect(setCookie).toContain("HttpOnly");
			expect(setCookie).toContain("Secure");
			expect(setCookie).toContain("Path=/");

			// Verify session record is deleted from database
			const afterCount = await testEnv.DB.prepare(
				"SELECT count(*) as count FROM sessions WHERE admin_id = ?"
			)
				.bind(id)
				.first<{ count: number }>();
			expect(afterCount?.count).toBe(0);
		});

		it("handles logout cleanly without authentication (unauthenticated client)", async () => {
			const request = new Request("http://localhost:8787/api/auth/logout", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					// No Cookie header
				},
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(200);

			const json = (await response.json()) as any;
			expect(json.success).toBe(true);
			expect(json.data.message).toBe("Logged out.");

			// Still emits Max-Age=0 cookie to clear client state
			const setCookie = response.headers.get("Set-Cookie");
			expect(setCookie).toContain("Max-Age=0");
		});

		it("handles logout with corrupted/malformed session cookie cleanly", async () => {
			const request = new Request("http://localhost:8787/api/auth/logout", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: TRUSTED_ORIGIN,
					Cookie: "tapme_session=!!!corrupted_token_value!!!",
				},
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(200);

			const json = (await response.json()) as any;
			expect(json.success).toBe(true);
			expect(json.data.message).toBe("Logged out.");
			expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
		});

		it("prevents reuse of session token after logout across all endpoints", async () => {
			const { id } = await createTestAdmin({ role: "main_admin" });
			const session = await createSession(testEnv, id);
			const cookie = createSessionCookie(testEnv, session.token);

			// 1. Verify token works on /api/auth/me prior to logout
			const preMe = await worker.fetch(
				new Request("http://localhost:8787/api/auth/me", {
					method: "GET",
					headers: { Cookie: cookie },
				}),
				testEnv,
				ctx
			);
			expect(preMe.status).toBe(200);

			// 2. Perform logout
			const logoutRes = await worker.fetch(
				new Request("http://localhost:8787/api/auth/logout", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: TRUSTED_ORIGIN,
						Cookie: cookie,
					},
				}),
				testEnv,
				ctx
			);
			expect(logoutRes.status).toBe(200);

			// 3. Attempt reuse of token on /api/auth/me -> MUST BE 401
			const postMe = await worker.fetch(
				new Request("http://localhost:8787/api/auth/me", {
					method: "GET",
					headers: { Cookie: cookie },
				}),
				testEnv,
				ctx
			);
			expect(postMe.status).toBe(401);
			const meJson = (await postMe.json()) as any;
			expect(meJson.error).toContain("Invalid or expired session");

			// 4. Attempt reuse of token on protected card API -> MUST BE 401
			const postCards = await worker.fetch(
				new Request("http://localhost:8787/api/cards", {
					method: "GET",
					headers: { Cookie: cookie },
				}),
				testEnv,
				ctx
			);
			expect(postCards.status).toBe(401);
		});

		it("rejects logout request missing Origin header with 403 (CSRF guard)", async () => {
			const request = new Request("http://localhost:8787/api/auth/logout", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					// No Origin header
				},
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(403);
			const json = (await response.json()) as any;
			expect(json.error).toContain("Forbidden: untrusted origin");
		});
	});

	// =========================================================================
	// 3. GET /api/auth/me
	// =========================================================================
	describe("GET /api/auth/me", () => {
		it("returns user identity for valid main_admin session without sensitive fields", async () => {
			const { id, username } = await createTestAdmin({ role: "main_admin" });
			const session = await createSession(testEnv, id);
			const cookie = createSessionCookie(testEnv, session.token);

			const request = new Request("http://localhost:8787/api/auth/me", {
				method: "GET",
				headers: { Cookie: cookie },
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(200);

			const json = (await response.json()) as any;
			expect(json.success).toBe(true);
			expect(json.data.id).toBe(id);
			expect(json.data.username).toBe(username);
			expect(json.data.role).toBe("main_admin");

			// Strict assertion: sensitive internal fields are NEVER exposed
			expect(json.data.password).toBeUndefined();
			expect(json.data.password_hash).toBeUndefined();
			expect(json.data.salt).toBeUndefined();
			expect(json.data.pepper).toBeUndefined();
			expect(json.data.token).toBeUndefined();
			expect(json.data.token_hash).toBeUndefined();
			expect(json.data.deleted_at).toBeUndefined();
		});

		it("returns user identity for valid staff session", async () => {
			const { id, username } = await createTestAdmin({ role: "staff" });
			const session = await createSession(testEnv, id);
			const cookie = createSessionCookie(testEnv, session.token);

			const request = new Request("http://localhost:8787/api/auth/me", {
				method: "GET",
				headers: { Cookie: cookie },
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(200);

			const json = (await response.json()) as any;
			expect(json.success).toBe(true);
			expect(json.data.id).toBe(id);
			expect(json.data.username).toBe(username);
			expect(json.data.role).toBe("staff");
		});

		it("rejects request without session cookie with 401", async () => {
			const request = new Request("http://localhost:8787/api/auth/me", {
				method: "GET",
				// No Cookie header
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(401);

			const json = (await response.json()) as any;
			expect(json.error).toBe("Authentication required.");
		});

		it("rejects invalid session token format with 401 and clears cookie", async () => {
			const request = new Request("http://localhost:8787/api/auth/me", {
				method: "GET",
				headers: {
					Cookie: "tapme_session=short_bad_token",
				},
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(401);

			const json = (await response.json()) as any;
			expect(json.error).toBe("Invalid or expired session.");

			const setCookie = response.headers.get("Set-Cookie");
			expect(setCookie).toContain("Max-Age=0");
		});

		it("rejects expired session with 401 and clears cookie", async () => {
			const { id } = await createTestAdmin({ role: "main_admin" });

			// Create a session expired 1 hour ago
			const expiredTime = new Date(Date.now() - 3600 * 1000).toISOString();
			const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
			const token = btoa(String.fromCharCode(...tokenBytes))
				.replace(/\+/g, "-")
				.replace(/\//g, "_")
				.replace(/=/g, "");

			const tokenHashBuffer = await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(token)
			);
			const tokenHash = Array.from(new Uint8Array(tokenHashBuffer))
				.map((b) => b.toString(16).padStart(2, "0"))
				.join("");

			await testEnv.DB.prepare(
				`INSERT INTO sessions (id, admin_id, token_hash, expires_at)
				 VALUES (?, ?, ?, ?)`
			)
				.bind(crypto.randomUUID(), id, tokenHash, expiredTime)
				.run();

			const cookie = createSessionCookie(testEnv, token);

			const request = new Request("http://localhost:8787/api/auth/me", {
				method: "GET",
				headers: { Cookie: cookie },
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(401);

			const json = (await response.json()) as any;
			expect(json.error).toBe("Invalid or expired session.");
			expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
		});

		it("rejects revoked session with 401 (record deleted from D1)", async () => {
			const { id } = await createTestAdmin({ role: "main_admin" });
			const session = await createSession(testEnv, id);
			const cookie = createSessionCookie(testEnv, session.token);

			// Delete session from D1 directly
			await testEnv.DB.prepare("DELETE FROM sessions WHERE admin_id = ?")
				.bind(id)
				.run();

			const request = new Request("http://localhost:8787/api/auth/me", {
				method: "GET",
				headers: { Cookie: cookie },
			});

			const response = await worker.fetch(request, testEnv, ctx);
			expect(response.status).toBe(401);

			const json = (await response.json()) as any;
			expect(json.error).toBe("Invalid or expired session.");
			expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
		});

		it("rejects active session if account status was changed to disabled", async () => {
			const { id } = await createTestAdmin({ role: "staff", status: "active" });
			const session = await createSession(testEnv, id);
			const cookie = createSessionCookie(testEnv, session.token);

			// Verify session works initially
			const initialRes = await worker.fetch(
				new Request("http://localhost:8787/api/auth/me", {
					method: "GET",
					headers: { Cookie: cookie },
				}),
				testEnv,
				ctx
			);
			expect(initialRes.status).toBe(200);

			// Disable account in D1 without touching sessions table
			await testEnv.DB.prepare("UPDATE admins SET status = 'disabled' WHERE id = ?")
				.bind(id)
				.run();

			// Subsequent request must be rejected with 401
			const postDisableRes = await worker.fetch(
				new Request("http://localhost:8787/api/auth/me", {
					method: "GET",
					headers: { Cookie: cookie },
				}),
				testEnv,
				ctx
			);
			expect(postDisableRes.status).toBe(401);

			const json = (await postDisableRes.json()) as any;
			expect(json.error).toBe("Invalid or expired session.");
			expect(postDisableRes.headers.get("Set-Cookie")).toContain("Max-Age=0");
		});
	});

	// =========================================================================
	// 4. Concurrent Sessions (Multi-Device Isolation)
	// =========================================================================
	describe("Concurrent Sessions Management", () => {
		it("maintains independent active sessions across multiple devices for the same user", async () => {
			const { id, username, rawPassword } = await createTestAdmin({
				role: "main_admin",
			});

			// Device A logs in
			const loginA = await worker.fetch(
				new Request("http://localhost:8787/api/auth/login", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: TRUSTED_ORIGIN,
						"CF-Connecting-IP": "10.100.1.1",
					},
					body: JSON.stringify({ username, password: rawPassword }),
				}),
				testEnv,
				ctx
			);
			expect(loginA.status).toBe(200);
			const cookieA = loginA.headers.get("Set-Cookie");
			expect(cookieA).not.toBeNull();

			// Device B logs in
			const loginB = await worker.fetch(
				new Request("http://localhost:8787/api/auth/login", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: TRUSTED_ORIGIN,
						"CF-Connecting-IP": "10.100.2.1",
					},
					body: JSON.stringify({ username, password: rawPassword }),
				}),
				testEnv,
				ctx
			);
			expect(loginB.status).toBe(200);
			const cookieB = loginB.headers.get("Set-Cookie");
			expect(cookieB).not.toBeNull();

			// Tokens must be distinct
			const tokenA = parseCookieToken(cookieA);
			const tokenB = parseCookieToken(cookieB);
			expect(tokenA).not.toBe(tokenB);

			// Verify two session records exist in D1 for this user
			const sessionCount = await testEnv.DB.prepare(
				"SELECT count(*) as count FROM sessions WHERE admin_id = ?"
			)
				.bind(id)
				.first<{ count: number }>();
			expect(sessionCount?.count).toBe(2);

			// Both sessions authenticate successfully on /api/auth/me
			const meA = await worker.fetch(
				new Request("http://localhost:8787/api/auth/me", {
					method: "GET",
					headers: { Cookie: cookieA! },
				}),
				testEnv,
				ctx
			);
			expect(meA.status).toBe(200);

			const meB = await worker.fetch(
				new Request("http://localhost:8787/api/auth/me", {
					method: "GET",
					headers: { Cookie: cookieB! },
				}),
				testEnv,
				ctx
			);
			expect(meB.status).toBe(200);

			// Logout on Device A
			const logoutA = await worker.fetch(
				new Request("http://localhost:8787/api/auth/logout", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: TRUSTED_ORIGIN,
						Cookie: cookieA!,
					},
				}),
				testEnv,
				ctx
			);
			expect(logoutA.status).toBe(200);

			// Verify Device A session is invalidated
			const meAAfter = await worker.fetch(
				new Request("http://localhost:8787/api/auth/me", {
					method: "GET",
					headers: { Cookie: cookieA! },
				}),
				testEnv,
				ctx
			);
			expect(meAAfter.status).toBe(401);

			// Verify Device B session REMAINS ACTIVE and authenticated
			const meBAfter = await worker.fetch(
				new Request("http://localhost:8787/api/auth/me", {
					method: "GET",
					headers: { Cookie: cookieB! },
				}),
				testEnv,
				ctx
			);
			expect(meBAfter.status).toBe(200);
			const jsonB = (await meBAfter.json()) as any;
			expect(jsonB.success).toBe(true);
			expect(jsonB.data.id).toBe(id);

			// Verify exactly 1 session remains in D1
			const remainingCount = await testEnv.DB.prepare(
				"SELECT count(*) as count FROM sessions WHERE admin_id = ?"
			)
				.bind(id)
				.first<{ count: number }>();
			expect(remainingCount?.count).toBe(1);
		});
	});

	// =========================================================================
	// 5. Distributed Brute-Force Rate Limiting Analysis (Stage 1B.1)
	// =========================================================================
	describe("Distributed Brute-Force Rate Limiting Analysis (Stage 1B.1)", () => {
		it("DEMONSTRATES BYPASS: Distributed requests across multiple IPs bypass the account limiter", async () => {
			const targetUsername = `victim_admin_${crypto.randomUUID().slice(0, 8)}`;
			// Send 8 failed login attempts from 8 distinct IP addresses
			// Configured threshold for AUTH_ACCOUNT_LIMITER is 5 in wrangler.jsonc
			const responses: Response[] = [];

			for (let i = 1; i <= 8; i++) {
				const req = new Request("http://localhost:8787/api/auth/login", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: TRUSTED_ORIGIN,
						"CF-Connecting-IP": `198.51.100.${i}`,
					},
					body: JSON.stringify({
						username: targetUsername,
						password: `WrongGuessAttempt_${i}!`,
					}),
				});

				responses.push(await worker.fetch(req, testEnv, ctx));
			}

			// In a true account-level limiter, attempts 6, 7, and 8 would be blocked with HTTP 429.
			// However, because accountKey incorporates the client IP (hash(ip:username)),
			// each distinct IP receives an independent quota of 5 attempts.
			// Consequently, ALL 8 attempts reach the authentication layer and return HTTP 401.
			for (let i = 0; i < 8; i++) {
				expect(responses[i].status).toBe(401);
			}

			// Verify that zero requests were blocked with 429
			const blockedCount = responses.filter((r) => r.status === 429).length;
			expect(blockedCount).toBe(0);
		});

		it("VERIFIES SINGLE-IP LIMIT: Single IP attacking the same username is blocked on 6th attempt", async () => {
			const targetUsername = `single_victim_${crypto.randomUUID().slice(0, 8)}`;
			const singleIp = "203.0.113.50";
			const responses: Response[] = [];

			for (let i = 1; i <= 6; i++) {
				const req = new Request("http://localhost:8787/api/auth/login", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: TRUSTED_ORIGIN,
						"CF-Connecting-IP": singleIp,
					},
					body: JSON.stringify({
						username: targetUsername,
						password: `Guess_${i}!`,
					}),
				});

				responses.push(await worker.fetch(req, testEnv, ctx));
			}

			// Attempts 1..5 return 401
			for (let i = 0; i < 5; i++) {
				expect(responses[i].status).toBe(401);
			}

			// Attempt 6 returns 429 because the (IP + username) counter reaches 6
			expect(responses[5].status).toBe(429);
			const json = (await responses[5].json()) as any;
			expect(json.error).toContain("Too many login attempts");
		});

		it("VERIFIES IP-LEVEL SPRAY LIMIT: Single IP spraying multiple different usernames is blocked on 11th attempt", async () => {
			const sprayIp = "203.0.113.99";
			const responses: Response[] = [];

			// 11 distinct usernames from the same IP address
			for (let i = 1; i <= 11; i++) {
				const req = new Request("http://localhost:8787/api/auth/login", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: TRUSTED_ORIGIN,
						"CF-Connecting-IP": sprayIp,
					},
					body: JSON.stringify({
						username: `spray_victim_${i}_${crypto.randomUUID().slice(0, 6)}`,
						password: "CommonPassword123!",
					}),
				});

				responses.push(await worker.fetch(req, testEnv, ctx));
			}

			// Attempts 1..10 return 401 (each username only has 1 attempt from this IP)
			for (let i = 0; i < 10; i++) {
				expect(responses[i].status).toBe(401);
			}

			// Attempt 11 is blocked by AUTH_IP_LIMITER (limit: 10 per 60s)
			expect(responses[10].status).toBe(429);
			const json = (await responses[10].json()) as any;
			expect(json.error).toContain("Too many login attempts");
		});
	});
});

