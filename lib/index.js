/**
 * Host half of dsh-file-tree-drag.
 *
 * The feature is entirely browser-side. The host half exists so the bundle can
 * be mounted, and exposes two diagnostic routes so the browser half's state can
 * be inspected without opening DevTools:
 *
 *   POST /file-tree-drag/alive   — client half mounted
 *   GET  /file-tree-drag/alive   — { alive, lastPing, pingCount }
 *   POST /file-tree-drag/log     — client half reports one stage of a drop
 *   GET  /file-tree-drag/log     — { logs }
 */
export const inject = ["webServer"];

let lastPing = 0;
let pingCount = 0;
const logs = [];

function readJson(req) {
	return new Promise((resolve) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
			} catch {
				resolve({});
			}
		});
	});
}

function json(res, status, body) {
	res.statusCode = status;
	res.setHeader("content-type", "application/json");
	res.end(JSON.stringify(body));
}

export function apply(ctx) {
	ctx.effect(
		() =>
			ctx.webServer.register({
				kind: "exact",
				path: "/file-tree-drag/alive",
				handler: (req, res) => {
					if (req.method === "POST") {
						lastPing = Date.now();
						pingCount += 1;
						json(res, 200, { ok: true });
						return;
					}
					if (req.method !== "GET") {
						json(res, 405, { ok: false, message: "method not allowed" });
						return;
					}
					json(res, 200, { alive: lastPing !== 0, lastPing, pingCount });
				}
			}),
		"file-tree-drag: alive route"
	);

	ctx.effect(
		() =>
			ctx.webServer.register({
				kind: "exact",
				path: "/file-tree-drag/log",
				handler: async (req, res) => {
					if (req.method === "POST") {
						const body = await readJson(req);
						logs.push({ t: Date.now(), ...body });
						if (logs.length > 50) logs.shift();
						json(res, 200, { ok: true });
						return;
					}
					if (req.method !== "GET") {
						json(res, 405, { ok: false, message: "method not allowed" });
						return;
					}
					json(res, 200, { logs });
				}
			}),
		"file-tree-drag: log route"
	);
}
