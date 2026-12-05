import http from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { Effect, Semaphore } from "effect";
import type { Scope } from "effect";
import { HttpBody, HttpClient, HttpClientRequest, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { HttpMethod } from "effect/http/HttpMethod";

/*
 * Per-provider request limiter. Never assume how many requests a model server can take:
 * a local GPU server may serve one stream at a time, and a single pi run can fan out
 * through subagents. Every pi process this tool starts gets a models.json whose provider
 * base URLs point here; the cap therefore holds for every request those processes make
 * (the run itself, its subagents, nested pi), and a run that is idle while its subagent
 * works holds no slot, so there is no self-deadlock.
 *
 * URL layout: /r/<runId>/<provider>/<base64url(upstream base URL)>/<rest of the path>
 */

export interface RunQueueStats {
	requests: number;
	queueMs: number;
	maxQueueMs: number;
}

export interface Limiter {
	baseUrlFor(runId: string, provider: string, upstream: string): string;
	stats(runId: string): RunQueueStats;
}

const ROUTE = /^\/r\/([^/]+)\/([^/]+)\/([A-Za-z0-9_-]+)(\/[^?]*)?(\?.*)?$/;

/** Only model calls are limited; GETs (model listings, health) pass straight through. */
const isLimited = (method: string) => method !== "GET" && method !== "HEAD";

/**
 * Start the limiter on a free local port. It stops when the scope closes. A request holds
 * its provider's slot until the whole response body is sent or the client disconnects.
 */
export const make = (limitFor: (provider: string) => number): Effect.Effect<Limiter, never, Scope.Scope | HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const sems = new Map<string, Semaphore.Semaphore>();
		const runs = new Map<string, RunQueueStats>();
		const sem = (provider: string) => {
			let s = sems.get(provider);
			if (!s) {
				s = Semaphore.makeUnsafe(Math.max(1, limitFor(provider)));
				sems.set(provider, s);
			}
			return s;
		};
		const client = yield* HttpClient.HttpClient;

		const forward = Effect.gen(function* () {
			const req = yield* HttpServerRequest.HttpServerRequest;
			const m = ROUTE.exec(req.url);
			if (!m) return HttpServerResponse.text("pi-autotune limiter: unknown route", { status: 404 });
			let upstream: URL;
			try {
				upstream = new URL(Buffer.from(m[3], "base64url").toString() + (m[4] ?? "") + (m[5] ?? ""));
			} catch {
				return HttpServerResponse.text("pi-autotune limiter: bad upstream", { status: 400 });
			}
			const headers = { ...req.headers, host: upstream.host };
			const length = req.headers["content-length"];
			const body = isLimited(req.method) ? HttpBody.stream(req.stream, req.headers["content-type"], length ? Number(length) : undefined) : undefined;
			const res = yield* client.execute(HttpClientRequest.make(req.method as HttpMethod)(upstream, { headers, body }));
			return HttpServerResponse.stream(res.stream, { status: res.status, headers: res.headers });
		}).pipe(Effect.catch((e) => Effect.succeed(HttpServerResponse.text(`pi-autotune limiter: upstream error: ${e.message}`, { status: 502 }))));

		// Wraps sending too, so the slot is held until the last byte of the response.
		const limit = <E, R>(send: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
			Effect.gen(function* () {
				const req = yield* HttpServerRequest.HttpServerRequest;
				const m = ROUTE.exec(req.url);
				if (!m || !isLimited(req.method)) return yield* send;
				const runId = decodeURIComponent(m[1]);
				const t0 = Date.now();
				return yield* sem(decodeURIComponent(m[2])).withPermit(
					Effect.suspend(() => {
						const waited = Date.now() - t0;
						const st = runs.get(runId) ?? { requests: 0, queueMs: 0, maxQueueMs: 0 };
						st.requests++;
						st.queueMs += waited;
						st.maxQueueMs = Math.max(st.maxQueueMs, waited);
						runs.set(runId, st);
						return send;
					}),
				);
			});

		const server = yield* NodeHttpServer.make(() => http.createServer(), { port: 0, host: "127.0.0.1", disablePreemptiveShutdown: true }).pipe(Effect.orDie);
		yield* server.serve(forward, limit);
		const port = "port" in server.address ? server.address.port : 0;
		return {
			baseUrlFor(runId, provider, upstream) {
				const enc = Buffer.from(upstream.replace(/\/+$/, "")).toString("base64url");
				return `http://127.0.0.1:${port}/r/${encodeURIComponent(runId)}/${encodeURIComponent(provider)}/${enc}`;
			},
			stats(runId) {
				return runs.get(runId) ?? { requests: 0, queueMs: 0, maxQueueMs: 0 };
			},
		};
	});

/** Hosts that are almost certainly one machine's GPU: default them to one request at a time. */
export function looksLocal(baseUrl: string): boolean {
	try {
		const h = new URL(baseUrl).hostname;
		return (
			h === "localhost" ||
			h.endsWith(".local") ||
			h.endsWith(".lan") ||
			h.endsWith(".internal") ||
			/^127\./.test(h) ||
			/^10\./.test(h) ||
			/^192\.168\./.test(h) ||
			/^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
			/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) ||
			h === "::1" ||
			h === "[::1]" ||
			!h.includes(".")
		);
	} catch {
		return true;
	}
}
