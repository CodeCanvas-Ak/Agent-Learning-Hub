import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import express from "express";
import { WebSocketServer } from "ws";

import { PiRpcBridge } from "./pi-rpc-bridge.mjs";

export const HOST = "127.0.0.1";
export const PORT = 3_000;

const serverDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultPublicDirectory = path.resolve(serverDirectory, "../public");

function sendJson(socket, value) {
	if (socket.readyState !== 1) return;
	try {
		socket.send(JSON.stringify(value));
	} catch {
		// A closing browser connection does not affect the shared Pi process.
	}
}

/**
 * Build the local HTTP/WebSocket host without listening, so tests can inject a
 * fake bridge and an ephemeral port.
 */
export function createPiRpcServer({
	bridge = new PiRpcBridge(),
	host = HOST,
	port = PORT,
	publicDirectory = defaultPublicDirectory,
	logger = console,
} = {}) {
	const app = express();
	app.disable("x-powered-by");
	app.use((request, response, next) => {
		response.setHeader("X-Content-Type-Options", "nosniff");
		response.setHeader("Referrer-Policy", "no-referrer");
		response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
		response.setHeader(
			"Content-Security-Policy",
			"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws:; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
		);
		response.setHeader("Cache-Control", "no-store");
		next();
	});
	app.use(express.static(publicDirectory, { dotfiles: "ignore", index: "index.html" }));

	const server = createHttpServer(app);
	const webSocketServer = new WebSocketServer({
		server,
		path: "/ws",
		maxPayload: 64 * 1_024,
		verifyClient: ({ origin, req }) => {
			if (!origin) return true;
			return origin === `http://${req.headers.host}`;
		},
	});
	let started = false;
	let stopped = false;
	let bridgeReady = null;

	const onBridgeMessage = (message) => {
		for (const client of webSocketServer.clients) sendJson(client, message);
	};
	const onDiagnostic = (diagnostic) => {
		const text = String(diagnostic?.message ?? "").trimEnd();
		if (text) logger.error?.(`[Pi ${diagnostic.stream ?? "diagnostic"}] ${text}`);
	};
	bridge.on("message", onBridgeMessage);
	bridge.on("diagnostic", onDiagnostic);

	webSocketServer.on("connection", (socket) => {
		sendJson(socket, bridge.getStatusMessage());

		socket.on("message", (rawData, isBinary) => {
			if (isBinary) {
				sendJson(socket, bridge.getStatusMessage("只接受 UTF-8 JSON 文本消息"));
				return;
			}

			let action;
			try {
				action = JSON.parse(rawData.toString("utf8"));
			} catch {
				sendJson(socket, bridge.getStatusMessage("WebSocket 消息不是合法 JSON"));
				return;
			}

			Promise.resolve(bridge.handleClientAction(action)).catch((error) => {
				sendJson(socket, bridge.getStatusMessage(error instanceof Error ? error.message : String(error)));
			});
		});
	});

	async function start() {
		if (started) throw new Error("HTTP server is already listening");
		if (stopped) throw new Error("A stopped HTTP server cannot be restarted");

		await new Promise((resolve, reject) => {
			const onError = (error) => {
				server.off("listening", onListening);
				reject(error);
			};
			const onListening = () => {
				server.off("error", onError);
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(port, host);
		});

		started = true;
		bridgeReady = bridge.start();
		// Keep startup failure visible through bridge_status without creating an
		// unhandled rejection in the long-running HTTP process.
		bridgeReady.catch(() => {});

		const address = server.address();
		const actualPort = typeof address === "object" && address ? address.port : port;
		return { host, port: actualPort, url: `http://${host}:${actualPort}`, bridgeReady };
	}

	async function stop() {
		if (stopped) return;
		stopped = true;
		bridge.off("message", onBridgeMessage);
		bridge.off("diagnostic", onDiagnostic);

		for (const client of webSocketServer.clients) client.terminate();
		await bridge.stop();

		await Promise.all([
			new Promise((resolve) => webSocketServer.close(() => resolve())),
			new Promise((resolve) => {
				if (!started || !server.listening) {
					resolve();
					return;
				}
				server.close(() => resolve());
			}),
		]);
	}

	return {
		app,
		server,
		webSocketServer,
		bridge,
		start,
		stop,
		get bridgeReady() {
			return bridgeReady;
		},
	};
}

async function runMain() {
	const runtime = createPiRpcServer();
	const listening = await runtime.start();
	console.log(`Pi RPC Chat: ${listening.url}`);

	let shuttingDown = false;
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		await runtime.stop();
	};
	process.once("SIGINT", () => void shutdown());
	process.once("SIGTERM", () => void shutdown());
}

const entryArgument = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (entryArgument === import.meta.url) {
	runMain().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
