// Local model manifest adapted from webadderallorg/Recordly 371804f9 (AGPL-3.0).
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";

export const PARAKEET_MODEL_REVISION = "2bda32ec70b097a55adaa07d9a7173915b43cc78";
export const PARAKEET_MODEL_FILES = [
	{
		name: "encoder.int8.onnx",
		size: 652184281,
		sha256: "acfc2b4456377e15d04f0243af540b7fe7c992f8d898d751cf134c3a55fd2247",
	},
	{
		name: "decoder.int8.onnx",
		size: 11845275,
		sha256: "179e50c43d1a9de79c8a24149a2f9bac6eb5981823f2a2ed88d655b24248db4e",
	},
	{
		name: "joiner.int8.onnx",
		size: 6355277,
		sha256: "3164c13fc2821009440d20fcb5fdc78bff28b4db2f8d0f0b329101719c0948b3",
	},
	{
		name: "tokens.txt",
		size: 93939,
		sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
	},
] as const;

export async function assertParakeetModelDirectory(directory: string) {
	for (const part of PARAKEET_MODEL_FILES) {
		const file = path.join(directory, part.name);
		const stat = await lstat(file);
		if (!stat.isFile() || stat.size !== part.size)
			throw new Error("Invalid Parakeet v3 model file: " + part.name);
		const digest = createHash("sha256");
		for await (const block of createReadStream(file)) digest.update(block);
		if (digest.digest("hex") !== part.sha256)
			throw new Error("Parakeet model checksum mismatch: " + part.name);
	}
}
