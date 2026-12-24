declare module "ws" {
	import { EventEmitter } from "node:events";
	import type { IncomingMessage } from "node:http";
	import type { Duplex } from "node:stream";

	export type RawData = Buffer | ArrayBuffer | Buffer[];

	export class WebSocket extends EventEmitter {
		static readonly OPEN: 1;
		readonly bufferedAmount: number;
		readonly readyState: number;

		constructor(address: string | URL, options?: { headers?: Record<string, string> });
		on(event: "message", listener: (data: RawData, isBinary: boolean) => void): this;
		on(event: "pong" | "open" | "close", listener: () => void): this;
		on(event: "error", listener: (error: Error) => void): this;
		on(event: "unexpected-response", listener: (request: unknown, response: IncomingMessage) => void): this;
		send(data: string | Buffer, callback?: (error?: Error) => void): void;
		ping(): void;
		close(code?: number, reason?: string): void;
		terminate(): void;
	}

	export class WebSocketServer extends EventEmitter {
		constructor(options: { noServer: true; maxPayload: number });
		handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, callback: (ws: WebSocket) => void): void;
		close(): void;
	}
}
