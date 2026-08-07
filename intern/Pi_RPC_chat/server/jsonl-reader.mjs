import { StringDecoder } from "node:string_decoder";

/**
 * Serialize one RPC record. Pi's protocol uses LF as its only record delimiter.
 */
export function serializeJsonLine(value) {
	return `${JSON.stringify(value)}\n`;
}

/**
 * Incrementally decodes UTF-8 and frames records on LF only.
 *
 * Node's readline module is deliberately not used here: readline also treats
 * U+2028 and U+2029 as separators, even though both are valid inside JSON
 * strings. A trailing CR is stripped so CRLF senders remain compatible.
 */
export class StrictJsonlReader {
	#decoder;
	#buffer = "";
	#onLine;
	#ended = false;

	constructor(onLine) {
		if (typeof onLine !== "function") {
			throw new TypeError("StrictJsonlReader requires an onLine callback");
		}
		this.#onLine = onLine;
		this.#decoder = new StringDecoder("utf8");
	}

	push(chunk) {
		if (this.#ended) {
			throw new Error("Cannot push data after StrictJsonlReader.end()");
		}
		if (chunk === undefined || chunk === null || chunk.length === 0) {
			return;
		}

		this.#buffer += typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
		this.#drainCompleteLines();
	}

	end(chunk) {
		if (this.#ended) return;
		if (chunk !== undefined && chunk !== null && chunk.length > 0) {
			this.push(chunk);
		}

		this.#buffer += this.#decoder.end();
		this.#ended = true;
		if (this.#buffer.length > 0) {
			this.#emitLine(this.#buffer);
			this.#buffer = "";
		}
	}

	#drainCompleteLines() {
		while (true) {
			const newlineIndex = this.#buffer.indexOf("\n");
			if (newlineIndex === -1) return;

			const line = this.#buffer.slice(0, newlineIndex);
			this.#buffer = this.#buffer.slice(newlineIndex + 1);
			this.#emitLine(line);
		}
	}

	#emitLine(line) {
		this.#onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
	}
}

/**
 * Attach a StrictJsonlReader to a Node readable stream.
 * Returns a cleanup function that removes listeners without ending the stream.
 */
export function attachJsonlLineReader(stream, onLine, { onError } = {}) {
	const reader = new StrictJsonlReader(onLine);
	const handleData = (chunk) => reader.push(chunk);
	const handleEnd = () => reader.end();
	const handleError = (error) => onError?.(error);

	stream.on("data", handleData);
	stream.on("end", handleEnd);
	stream.on("error", handleError);

	return () => {
		stream.off("data", handleData);
		stream.off("end", handleEnd);
		stream.off("error", handleError);
	};
}
