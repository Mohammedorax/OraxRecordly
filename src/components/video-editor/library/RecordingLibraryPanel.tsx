import { Checkbox, Dropdown, Button as HeroButton, Label, SearchField } from "@heroui/react";
import { memo, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	ArrowCounterClockwise,
	DotsThree,
	FilmStrip,
	FolderOpen,
	Plus,
	Trash,
	X,
} from "@/components/ui/icons";
import { useI18n, useScopedT } from "@/contexts/I18nContext";
import { cn } from "@/lib/utils";
import { RECORDING_DRAG_TYPE } from "@/types/recordingLibrary";
import { RecordingThumbnail } from "./RecordingThumbnail";
import { createRecordingDateFormatter } from "./recordingDate";
import type { useRecordingLibrary } from "./useRecordingLibrary";

type SetSelected = ReturnType<typeof useRecordingLibrary>["setSelected"];

function toggle(setSelected: SetSelected, path: string, selected: boolean) {
	setSelected((previous) => {
		const next = new Set(previous);
		if (selected) next.add(path);
		else next.delete(path);
		return next;
	});
}

const RecordingCheckbox = memo(function RecordingCheckbox({
	path,
	label,
	checked,
	disabled,
	setSelected,
}: {
	path: string;
	label: string;
	checked: boolean;
	disabled: boolean;
	setSelected: SetSelected;
}) {
	return (
		<Checkbox
			aria-label={label}
			isDisabled={disabled}
			isSelected={checked}
			onChange={(value) => toggle(setSelected, path, value)}
		>
			<Checkbox.Content>
				<Checkbox.Control>
					<Checkbox.Indicator />
				</Checkbox.Control>
			</Checkbox.Content>
		</Checkbox>
	);
});

export function RecordingLibraryPanel({
	library,
}: {
	library: ReturnType<typeof useRecordingLibrary>;
}) {
	const t = useScopedT("editor");
	const tCommon = useScopedT("common");
	const { locale } = useI18n();
	const panelRef = useRef<HTMLElement>(null);
	const [query, setQuery] = useState("");
	// biome-ignore lint/correctness/useExhaustiveDependencies: restore focus when removal unmounts the focused recording.
	useEffect(() => {
		if (library.open) panelRef.current?.focus();
	}, [library.open, library.entries.length]);
	if (!library.open) return null;
	const formatDate = createRecordingDateFormatter(locale);
	const entries = library.entries.filter((entry) =>
		entry.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
	);
	const allSelected =
		entries.length > 0 && entries.every((entry) => library.selected.has(entry.path));
	const recordingCountLabel =
		entries.length === 1
			? t("library.recordingCount", "{{count}} recording", { count: entries.length })
			: t("library.recordingsCount", "{{count}} recordings", { count: entries.length });
	const selectionSummary =
		library.selected.size > 0
			? t("library.selectedCount", "{{count}} selected", { count: library.selected.size })
			: recordingCountLabel;
	return (
		<section
			ref={panelRef}
			tabIndex={-1}
			aria-label={t("library.ariaLabel", "Clips library")}
			data-recording-library
			className="outline-none flex min-h-0 flex-1 flex-col"
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.preventDefault();
					library.setOpen(false);
				}
				const isInput = event.target instanceof HTMLInputElement;
				if (
					!isInput &&
					(event.metaKey || event.ctrlKey) &&
					event.key.toLowerCase() === "z" &&
					!event.shiftKey
				) {
					event.preventDefault();
					event.stopPropagation();
					void library.undo();
				}
				if (
					!isInput &&
					(event.key === "Delete" || event.key === "Backspace") &&
					library.selected.size
				) {
					event.preventDefault();
					event.stopPropagation();
					void library.remove([...library.selected]);
				}
			}}
		>
			<header className="flex min-h-14 shrink-0 items-center gap-2 px-5 py-3">
				<h2 className="flex-1 text-[14px] font-semibold">{t("library.title", "Clips")}</h2>
				<Dropdown>
					<HeroButton
						isIconOnly
						variant="ghost"
						size="sm"
						aria-label={t("library.actions", "Clip library actions")}
					>
						<DotsThree className="size-5" />
					</HeroButton>
					<Dropdown.Popover placement="bottom end">
						<Dropdown.Menu aria-label={t("library.actions", "Clip library actions")}>
							<Dropdown.Item
								id="folder"
								textValue={t("openRecordingsFolder", "Open recordings folder")}
								onAction={() => void window.electronAPI.openRecordingsFolder()}
							>
								<FolderOpen weight="fill" className="size-4" />
								<Label>{t("openRecordingsFolder", "Open recordings folder")}</Label>
							</Dropdown.Item>
							<Dropdown.Item
								id="trash"
								textValue={t("library.moveAllToTrash", "Move all to Trash")}
								variant="danger"
								isDisabled={
									!library.entries.length || library.busy || library.importing
								}
								onAction={() =>
									void library.remove(library.entries.map((entry) => entry.path))
								}
							>
								<Trash className="size-4" />
								<Label>{t("library.moveAllToTrash", "Move all to Trash")}</Label>
							</Dropdown.Item>
						</Dropdown.Menu>
					</Dropdown.Popover>
				</Dropdown>
				<Button
					variant="ghost"
					size="icon"
					className="size-7"
					aria-label={t("library.close", "Close Clips")}
					onClick={() => library.setOpen(false)}
				>
					<X />
				</Button>
			</header>
			<div className="px-5 pb-3">
				<SearchField
					aria-label={t("library.searchVideos", "Search videos")}
					value={query}
					onChange={setQuery}
				>
					<SearchField.Group>
						<SearchField.SearchIcon />
						<SearchField.Input
							placeholder={t("library.searchVideos", "Search videos")}
						/>
						<SearchField.ClearButton />
					</SearchField.Group>
				</SearchField>
			</div>
			<div className="flex min-h-10 items-center gap-2 px-5 pb-2">
				<Checkbox
					aria-label={t("library.selectAll", "Select all videos")}
					isSelected={allSelected}
					isIndeterminate={!allSelected && library.selected.size > 0}
					isDisabled={!entries.length || library.busy || library.importing}
					onChange={(checked) =>
						library.setSelected((previous) => {
							const next = new Set(previous);
							for (const entry of entries) {
								if (checked) next.add(entry.path);
								else next.delete(entry.path);
							}
							return next;
						})
					}
				>
					<Checkbox.Content>
						<Checkbox.Control>
							<Checkbox.Indicator />
						</Checkbox.Control>
					</Checkbox.Content>
				</Checkbox>
				<span className="flex-1 text-xs text-muted-foreground">{selectionSummary}</span>
				{library.selected.size > 0 && (
					<Button
						variant="ghost"
						size="icon"
						className="size-7"
						aria-label={t("library.trashSelected", "Move selected videos to Trash")}
						title={t("library.trashSelectedHint", "Move selected to Trash")}
						disabled={library.busy || library.importing}
						onClick={() => void library.remove([...library.selected])}
					>
						<Trash className="size-4" />
					</Button>
				)}
			</div>
			<div className="custom-scrollbar min-h-0 flex-1 space-y-1 overflow-y-auto overflow-x-hidden px-3 pb-3">
				{library.loading && (
					<p role="status" className="px-2 py-4 text-xs text-muted-foreground">
						{t("library.loading", "Loading videos…")}
					</p>
				)}
				{library.error && (
					<div role="alert" className="p-2 text-xs">
						<p>{library.error}</p>
						<Button variant="ghost" size="sm" onClick={() => void library.refresh()}>
							{t("library.retry", "Retry")}
						</Button>
					</div>
				)}
				{!library.loading && !library.error && !entries.length && (
					<div className="flex flex-col items-center gap-2 px-5 py-12 text-center text-muted-foreground">
						<FilmStrip className="size-7" />
						<p className="text-sm">
							{query
								? t("library.noMatches", "No matching videos")
								: t("library.emptyTitle", "Your recordings appear here")}
						</p>
						<p className="text-xs">
							{query
								? t("library.noMatchesHint", "Try another search.")
								: t("library.emptyHint", "Record a video to get started.")}
						</p>
					</div>
				)}
				{entries.map((entry) => (
					<div
						key={entry.path}
						data-recording-path={entry.path}
						draggable={!library.busy && !library.importing}
						onDragStart={(event) => {
							const paths = library.selected.has(entry.path)
								? library.entries
										.filter((item) => library.selected.has(item.path))
										.map((item) => item.path)
								: [entry.path];
							event.dataTransfer.setData(RECORDING_DRAG_TYPE, JSON.stringify(paths));
							event.dataTransfer.effectAllowed = "copy";
						}}
						className={cn(
							"group flex items-center gap-3 rounded-xl px-2 py-3 transition-colors hover:bg-default",
							library.selected.has(entry.path) && "bg-default",
						)}
					>
						<RecordingCheckbox
							path={entry.path}
							label={t("library.selectItem", "Select {{name}}", { name: entry.name })}
							disabled={library.busy || library.importing}
							checked={library.selected.has(entry.path)}
							setSelected={library.setSelected}
						/>
						<button
							type="button"
							className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-focus"
							disabled={library.busy || library.importing}
							onClick={() =>
								toggle(
									library.setSelected,
									entry.path,
									!library.selected.has(entry.path),
								)
							}
							onDoubleClick={() => void library.addToTimeline(entry.path)}
							title={entry.name}
						>
							<RecordingThumbnail entry={entry} />
							<span className="min-w-0">
								<span
									title={entry.name}
									className="block truncate text-xs font-medium"
								>
									{entry.name}
								</span>
								<span className="mt-1 block text-[11px] text-muted-foreground">
									{formatDate(entry.recordedAt ?? entry.createdAt)} ·{" "}
									{(entry.bytes / 1024 / 1024).toFixed(1)} MB
								</span>
							</span>
						</button>
						<Button
							variant="ghost"
							size="icon"
							className="size-7 shrink-0"
							aria-label={t("library.addToTimelineAria", "Add {{name}} to timeline", {
								name: entry.name,
							})}
							title={t("library.addToTimeline", "Add to timeline")}
							disabled={library.busy || library.importing}
							onClick={() => void library.addToTimeline(entry.path)}
						>
							<Plus className="size-4" />
						</Button>
					</div>
				))}
			</div>
			<footer className="flex items-center gap-2 px-5 py-3 text-[11px] text-muted-foreground">
				<span className="flex-1">
					{library.canUndo
						? t("library.movedToTrash", "Moved to Trash")
						: t("library.dragHint", "Drag to the timeline or click + to add.")}
				</span>
				{library.canUndo && (
					<Button
						variant="ghost"
						size="sm"
						disabled={library.busy || library.importing}
						onClick={() => void library.undo()}
						title={t("library.undoTooltip", "Undo (⌘Z / Ctrl+Z)")}
					>
						<ArrowCounterClockwise className="size-3.5" />
						{tCommon("actions.undo", "Undo")}
					</Button>
				)}
			</footer>
		</section>
	);
}
