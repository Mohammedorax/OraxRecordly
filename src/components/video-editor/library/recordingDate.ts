import { formatLocaleDateTime, LATIN_NUMBERING_SYSTEM } from "@/utils/localeFormatUtils";

const options = {
	year: "numeric",
	month: "short",
	day: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	...LATIN_NUMBERING_SYSTEM,
} as const;

// One formatter per render so the next refresh picks up locale and system time-zone changes.
export function createRecordingDateFormatter(locale: string) {
	let formatter: Intl.DateTimeFormat | undefined;
	return (timestamp: number) => {
		const date = new Date(timestamp);
		// Intl.format throws on invalid dates, whereas the old label remains printable.
		if (!Number.isFinite(date.getTime())) return formatLocaleDateTime(date, locale, options);
		formatter ??= new Intl.DateTimeFormat(locale, options);
		return formatter.format(date);
	};
}
