// Images from a Cell's displays, kept within what a result can carry: the last few, each fitted to
// the size models accept.

import { resizeImage } from "@earendil-works/pi-coding-agent";

export const MAX_IMAGES_PER_RESULT = 8;
/** pi's resize target: base64 headroom below Anthropic's 5 MB image limit. */
const MAX_IMAGE_BASE64_BYTES = 4.5 * 1024 * 1024;

export interface CellImage {
	mimeType: string;
	/** base64 */
	data: string;
}

/** Why an image cannot be sent. */
type DropReason = "unsupported" | "tooLarge";

interface Entry {
	raw?: CellImage;
	fitted: Promise<CellImage | DropReason>;
	resolve: (image: CellImage | DropReason) => void;
}

/** The MIME type of image content models accept, read from its signature; undefined for anything else. */
export function detectImageMimeType(bytes: Buffer): string | undefined {
	if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
	if (["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6))) return "image/gif";
	return undefined;
}

export class ImageCollector {
	private entries: Entry[] = [];
	private settling: Entry[] = [];
	private fitting = false;
	private overLimit = 0;

	push(raw: CellImage): void {
		if (this.entries.length === MAX_IMAGES_PER_RESULT) {
			this.entries.shift();
			this.overLimit++;
		}
		let resolve!: Entry["resolve"];
		const fitted = new Promise<CellImage | DropReason>((done) => { resolve = done; });
		this.entries.push({ raw, fitted, resolve });
		if (!this.fitting) void this.fitPending();
	}

	/** Freeze this result; new Background output goes into the next one. */
	async take(): Promise<{ images: CellImage[]; notice?: string }> {
		this.settling = this.entries;
		const overLimit = this.overLimit;
		this.reset();
		const fitted = await Promise.all(this.settling.map((entry) => entry.fitted));
		this.settling = [];
		const images = fitted.filter((image): image is CellImage => typeof image !== "string");
		const unsupported = fitted.filter((image) => image === "unsupported").length;
		const tooLarge = fitted.filter((image) => image === "tooLarge").length;
		const notices = [
			...(overLimit ? [`[${plural(overLimit)} dropped: over the ${MAX_IMAGES_PER_RESULT}-image limit]`] : []),
			...(unsupported ? [`[${plural(unsupported)} dropped: not PNG, JPEG, WebP, or GIF data]`] : []),
			...(tooLarge ? [`[${plural(tooLarge)} dropped: too large to send]`] : []),
		];
		return { images, notice: notices.length ? notices.join("\n") : undefined };
	}

	reset(): void {
		this.entries = [];
		this.overLimit = 0;
	}

	private async fitPending(): Promise<void> {
		this.fitting = true;
		try {
			for (;;) {
				const entry = this.settling.find((e) => e.raw) ?? this.entries.find((e) => e.raw);
				if (!entry) return;
				const raw = entry.raw!;
				entry.raw = undefined;
				entry.resolve(await fitImage(raw));
			}
		} finally {
			this.fitting = false;
		}
	}
}

/**
 * The image resized to fit, or the original when resizing fails but it already fits; else why it is dropped.
 * The type comes from the content, not the emitted label: providers reject a mismatch, and the image stays in
 * the history, so every later request would fail too.
 */
async function fitImage({ data }: CellImage): Promise<CellImage | DropReason> {
	const bytes = Buffer.from(data, "base64");
	const mimeType = detectImageMimeType(bytes);
	if (!mimeType) return "unsupported";
	try {
		const resized = await resizeImage(bytes, mimeType);
		if (resized) return { mimeType: resized.mimeType, data: resized.data };
	} catch {}
	return Buffer.byteLength(data) <= MAX_IMAGE_BASE64_BYTES ? { mimeType, data } : "tooLarge";
}

const plural = (n: number) => `${n} image${n === 1 ? "" : "s"}`;
