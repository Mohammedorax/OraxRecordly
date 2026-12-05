import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getProjectBackupPath } from "./atomicSave";

/** Publish a complete new project without overwriting a concurrent or existing save. */
export async function createUntitledProject(
	directory: string,
	contents: string,
	name: "Untitled Project" | "Recovered Project" = "Untitled Project",
) {
	await fs.mkdir(directory, { recursive: true });
	const temporary = path.join(directory, `.recordly-new-${randomUUID()}.tmp`);
	try {
		const file = await fs.open(temporary, "wx");
		try {
			await file.writeFile(contents, "utf8");
			await file.sync();
		} finally {
			await file.close();
		}
		for (let suffix = 0; ; suffix++) {
			const target = path.join(
				directory,
				`${name}${suffix ? ` ${suffix}` : ""}.recordly`,
			);
			try {
				const backupExists = await fs.lstat(getProjectBackupPath(target)).then(
					() => true,
					(error: NodeJS.ErrnoException) => {
						if (error.code === "ENOENT") return false;
						throw error;
					},
				);
				if (backupExists) continue;
				await fs.link(temporary, target);
				return target;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
	} finally {
		await fs.rm(temporary, { force: true });
	}
}
