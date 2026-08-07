import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
	StrictJsonlReader,
	attachJsonlLineReader,
	serializeJsonLine,
} from "../server/jsonl-reader.mjs";

function collectParsedLines() {
	const values = [];
	const reader = new StrictJsonlReader((line) => {
		if (line !== "") values.push(JSON.parse(line));
	});
	return { reader, values };
}

test("StrictJsonlReader reconstructs one JSON record split across chunks", () => {
	const { reader, values } = collectParsedLines();
	const record = Buffer.from('{"type":"response","success":true}\n', "utf8");

	reader.push(record.subarray(0, 5));
	reader.push(record.subarray(5, 19));
	assert.deepEqual(values, []);

	reader.push(record.subarray(19));
	assert.deepEqual(values, [{ type: "response", success: true }]);
});

test("StrictJsonlReader emits multiple JSON records received in one chunk", () => {
	const { reader, values } = collectParsedLines();

	reader.push(
		Buffer.from(
			'{"id":"request-1","type":"response"}\n{"type":"agent_settled"}\n',
			"utf8",
		),
	);

	assert.deepEqual(values, [
		{ id: "request-1", type: "response" },
		{ type: "agent_settled" },
	]);
});

test("StrictJsonlReader accepts CRLF while using LF as the frame delimiter", () => {
	const lines = [];
	const reader = new StrictJsonlReader((line) => lines.push(line));

	reader.push('{"first":1}\r\n{"second":2}\r\n');

	assert.deepEqual(lines, ['{"first":1}', '{"second":2}']);
});

test("StrictJsonlReader preserves Chinese UTF-8 split inside a multibyte character", () => {
	const { reader, values } = collectParsedLines();
	const encoded = Buffer.from('{"message":"你好，RPC"}\n', "utf8");
	const firstChineseByte = encoded.indexOf(Buffer.from("你", "utf8"));

	reader.push(encoded.subarray(0, firstChineseByte + 1));
	reader.push(encoded.subarray(firstChineseByte + 1, firstChineseByte + 2));
	reader.push(encoded.subarray(firstChineseByte + 2));

	assert.deepEqual(values, [{ message: "你好，RPC" }]);
});

test("U+2028 and U+2029 inside JSON strings do not create extra records", () => {
	const lines = [];
	const reader = new StrictJsonlReader((line) => lines.push(line));
	const value = { text: "段落一\u2028仍是同一条\u2029还没有结束" };

	reader.push(serializeJsonLine(value));

	assert.equal(lines.length, 1);
	assert.deepEqual(JSON.parse(lines[0]), value);
});

test("end emits a final valid record even without a trailing LF", () => {
	const { reader, values } = collectParsedLines();

	reader.push('{"type":"agent_');
	reader.end('settled"}');

	assert.deepEqual(values, [{ type: "agent_settled" }]);
	assert.throws(() => reader.push("later"), /after StrictJsonlReader\.end/);
});

test("serializeJsonLine appends exactly one LF and no CR", () => {
	const line = serializeJsonLine({ message: "你好" });

	assert.equal(line, '{"message":"你好"}\n');
	assert.equal(line.includes("\r"), false);
});

test("attachJsonlLineReader can detach without consuming later stream data", () => {
	const stream = new PassThrough();
	const lines = [];
	const detach = attachJsonlLineReader(stream, (line) => lines.push(line));

	stream.write('{"seen":true}\n');
	detach();
	stream.end('{"seen":false}\n');

	assert.deepEqual(lines, ['{"seen":true}']);
});
