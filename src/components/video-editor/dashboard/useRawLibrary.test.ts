import { afterEach, expect, it, vi } from "vitest";
import { useRawLibrary } from "./useRawLibrary";

const setEntries = vi.hoisted(() => vi.fn());
vi.mock("react", () => ({
	useState: (value: unknown) => [value, Array.isArray(value) ? setEntries : vi.fn()],
	useCallback: (fn: unknown) => fn,
	useEffect: () => {},
}));

afterEach(() => {
	vi.unstubAllGlobals();
	setEntries.mockClear();
});

function setup(hidden: string) {
	const rows = ["a", "b", "c"].map((path) => ({ path, name: path, createdAt: 123 }));
	const getItem = vi.fn((key: string): string | null =>
		key === "recordly.raw-hidden.v1" ? hidden : '{"b":"renamed"}',
	);
	vi.stubGlobal("localStorage", { getItem });
	const listRecordings = vi.fn().mockResolvedValue({ success: true, value: rows });
	vi.stubGlobal("window", { electronAPI: { listRecordings } });
	return { getItem, listRecordings, refresh: useRawLibrary(false).refresh };
}

it("reads hidden paths once per refresh and preserves recording order and custom names", async () => {
	const { getItem, refresh } = setup('["a","a",7,null]');
	await refresh();
	expect(getItem.mock.calls.filter(([key]) => key === "recordly.raw-hidden.v1")).toHaveLength(1);
	expect(setEntries).toHaveBeenCalledWith([
		expect.objectContaining({ path: "b", name: "renamed" }),
		expect.objectContaining({ path: "c", name: "c" }),
	]);
	getItem.mockImplementation((key) => (key === "recordly.raw-hidden.v1" ? '["b","c"]' : null));
	await refresh();
	expect(setEntries).toHaveBeenLastCalledWith([expect.objectContaining({ path: "a" })]);
});

it.each([
	"{",
	"null",
	"{}",
])("keeps recordings visible for malformed hidden data %s", async (hidden) => {
	const { refresh } = setup(hidden);
	await refresh();
	expect(setEntries.mock.calls[0][0]).toHaveLength(3);
});

it("keeps recordings visible when storage access is blocked", async () => {
	const { refresh, getItem } = setup("[]");
	getItem.mockImplementation(() => {
		throw Error("blocked");
	});
	await refresh();
	expect(setEntries.mock.calls[0][0]).toHaveLength(3);
});

it("preserves existing entries on an IPC disconnect and can refresh again", async () => {
	const { listRecordings, refresh } = setup('["a"]');
	await refresh();
	listRecordings.mockRejectedValueOnce(Error("disconnected"));
	await refresh();
	expect(setEntries).toHaveBeenCalledTimes(1);
	await refresh();
	expect(setEntries).toHaveBeenCalledTimes(2);
});
