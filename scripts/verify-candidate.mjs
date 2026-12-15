import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const dir = process.argv[2];
assert(dir, "Supply the directory containing the staged release");
const { version } = JSON.parse(await readFile("package.json", "utf8"));
const windows = ["OraxRecordly-windows-x64.exe"];
const linux = ["AppImage", "deb", "rpm"].map((ext) => "OraxRecordly-linux-x64." + ext);
const mac = ["arm64", "x64"].flatMap((arch) =>
	["dmg", "zip"].map((ext) => "OraxRecordly-macos-" + arch + "-unsigned." + ext),
);
const required = [
	...windows,
	...linux,
	...mac,
	"latest.yml",
	"latest-linux.yml",
	"INSTALL-linux.txt",
	"INSTALL-macos-unsigned.txt",
	"OraxRecordly-windows-x64.zip",
	windows[0] + ".blockmap",
	"SHA256SUMS-linux-x64.txt",
].sort();
assert.deepEqual((await readdir(dir)).sort(), required, "Unexpected or missing assets");
const hashes = new Map();
let report = "";
for (const name of required) {
	const file = path.join(dir, name);
	const stat = await lstat(file);
	assert(stat.isFile() && stat.size > 0, name);
	const sha256 = createHash("sha256");
	const sha512 = createHash("sha512");
	for await (const chunk of createReadStream(file)) {
		sha256.update(chunk);
		sha512.update(chunk);
	}
	const digest = sha256.digest("hex");
	hashes.set(name, { size: stat.size, sha512: sha512.digest("base64"), digest });
	report += digest + "  " + name + "\n";
}
for (const [name, files] of [
	["latest.yml", windows],
	["latest-linux.yml", linux],
]) {
	const feed = parse(await readFile(path.join(dir, name), "utf8"));
	assert.equal(feed.version, version);
	assert.equal(feed.path, files[0]);
	assert.equal(feed.sha512, hashes.get(feed.path).sha512);
	assert.deepEqual(feed.files.map((f) => f.url).sort(), [...files].sort());
	for (const entry of feed.files) {
		const file = hashes.get(entry.url);
		assert.equal(file.size, entry.size, entry.url);
		assert.equal(file.sha512, entry.sha512, entry.url);
	}
}
const checksums = await readFile(path.join(dir, "SHA256SUMS-linux-x64.txt"), "utf8");
for (const file of [...linux, "latest-linux.yml"]) {
	assert(checksums.split(/\r?\n/).includes(hashes.get(file).digest + "  " + file), file);
}
await writeFile(path.join(dir, "SHA256SUMS.txt"), report, { flag: "wx" });
console.log("Verified", required.length, "assets for", version);
