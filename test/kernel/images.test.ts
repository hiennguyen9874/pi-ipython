import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, resultText } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

test("an emitted image/png payload is returned as an image block; other MIME types are not", async () => {
	h = await createHarness();
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	const [r] = await h.runCells(`from rlm.repl import emit\nemit({'image/png': '${png}', 'text/html': '<b>x</b>'})\nprint('plotted')`);
	expect(r?.isError).toBe(false);
	expect(resultText(r!)).toBe("plotted");
	const images = r!.content.filter((b): b is ImageContent => b.type === "image");
	expect(images).toEqual([{ type: "image", mimeType: "image/png", data: png }]);
});

const PNG_HELPER = [
	"import base64, struct, zlib",
	"from rlm.repl import emit",
	"def png(r):",
	"    chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)",
	"    ihdr = struct.pack('>IIBBBBB', 1, 1, 8, 2, 0, 0, 0)",
	"    body = chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(bytes([0, r, 0, 0]))) + chunk(b'IEND', b'')",
	"    return base64.b64encode(b'\\x89PNG\\r\\n\\x1a\\n' + body).decode()",
].join("\n");

test("a result keeps the last 8 images, counting background images, and says how many were dropped", async () => {
	h = await createHarness();
	const [r, expected] = await h.runCells(
		`${PNG_HELPER}\nimport threading\nfor i in range(5):\n    t = threading.Thread(target=lambda: emit({'image/png': png(2*i)}))\n    t.start()\n    t.join()\n    emit({'image/png': png(2*i + 1)})\nprint('plotted')`,
		"' '.join(png(i) for i in range(2, 10))",
	);
	const images = r!.content.filter((b): b is ImageContent => b.type === "image").map((b) => b.data);
	expect(images.join(" ")).toBe(resultText(expected!).slice(1, -1));
	expect(resultText(r!)).toBe("plotted\n\n[2 images dropped: over the 8-image limit]");
	expect(r?.details).toMatchObject({ imageNotice: "[2 images dropped: over the 8-image limit]" });
});

test("an image too large to send that cannot be resized is dropped with a notice", async () => {
	h = await createHarness();
	const [r] = await h.runCells("from rlm.repl import emit\nemit({'image/png': 'A' * (5 * 1024 * 1024)})\nprint('done')");
	expect(r!.content.some((b) => b.type === "image")).toBe(false);
	expect(resultText(r!)).toBe("done\n\n[1 image dropped: too large to send]");
});
