import { afterEach, expect, it, vi } from "vitest";
import { DashboardDialogs } from "./DashboardDialogs";
import { useRawLibrary } from "./useRawLibrary";

const harness = vi.hoisted(() => ({ confirm: vi.fn(), entries: vi.fn() }));
vi.mock("react", () => ({
	useState: (value: unknown) => [value, harness.entries],
	useCallback: (fn: unknown) => fn,
	useEffect: () => undefined,
}));
const mockRuntime = vi.hoisted(() => () => {
	const jsx = (_: unknown, props: { variant: string; onClick: () => void }) => {
		if (props.variant === "destructive") harness.confirm.mockImplementation(props.onClick);
	};
	return { jsxDEV: jsx, jsx, jsxs: jsx, Fragment: "fragment" };
});
vi.mock("react/jsx-dev-runtime", mockRuntime);
vi.mock("react/jsx-runtime", mockRuntime);
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/dialog", () => ({
	Dialog: "dialog",
	DialogContent: "div",
	DialogFooter: "footer",
	DialogHeader: "header",
	DialogTitle: "h2",
}));
vi.mock("@/contexts/I18nContext", () => ({ useScopedT: () => () => "" }));
afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

it("only removes confirmed paths from folders and leaves failed selections active", async () => {
	const setSelected = vi.fn(),
		setSelecting = vi.fn(),
		save = vi.fn();
	const folder = { name: "A", color: "#123456", id: "1", paths: ["keep", "a", "b", "a"] };
	let pending: Promise<void> | undefined;
	DashboardDialogs({
		isRaw: false,
		folders: [folder],
		busy: false,
		confirmDelete: true,
		setConfirmDelete: vi.fn(),
		selected: ["a", "b"],
		run: (action) => {
			pending = action();
			return pending;
		},
		onDeleteProjects: async () => ["a"],
		save,
		setSelected,
		setSelecting,
	});
	harness.confirm();
	await pending;
	expect(save).toHaveBeenCalledWith([{ ...folder, paths: ["keep", "b"] }]);
	expect(setSelected).toHaveBeenCalledWith(["b"]);
	expect(setSelecting).not.toHaveBeenCalled();
});

it.each(
	[["a"], ["a", "b", "b"]].map((paths) => ({ paths })),
)("hides only requested raw paths $paths", async ({ paths }) => {
	const setItem = vi.fn();
	vi.stubGlobal("localStorage", { getItem: () => '["old"]', setItem });
	const result = await useRawLibrary(false).remove(paths);
	expect(result).toEqual(paths);
	expect(setItem).toHaveBeenCalledWith(
		"recordly.raw-hidden.v1",
		JSON.stringify([...new Set(["old", ...paths])]),
	);
	const rows = ["keep", "a", "b", "c"].map((path) => ({ path }));
	expect(harness.entries.mock.calls[0][0](rows)).toEqual(
		rows.filter((row) => !paths.includes(row.path)),
	);
});

it("keeps entries when persisting hidden paths fails", async () => {
	vi.stubGlobal("localStorage", {
		getItem: () => null,
		setItem: () => {
			throw Error("storage full");
		},
	});
	await expect(useRawLibrary(false).remove(["a"])).rejects.toThrow("storage full");
	expect(harness.entries).not.toHaveBeenCalled();
});
