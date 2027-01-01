import type { CaptionCuePayload, CaptionWordPayload } from "../types";
import { buildCaptionTextFromWords } from "./parser";

type Span = Pick<CaptionCuePayload, "startMs" | "endMs">;

function validSpan({ startMs, endMs }: Span) {
	return Number.isFinite(startMs) && Number.isFinite(endMs) && startMs < endMs;
}

function overlapIndex(spans: Span[]) {
	const ordered = spans.every(
		(span, i) => validSpan(span) && (i === 0 || spans[i - 1].endMs <= span.startMs),
	);
	const firstOverlap = (query: Span) => {
		// Keep the original comparisons for malformed timestamps or non-monotonic tracks.
		if (!ordered || !validSpan(query))
			return spans.findIndex(
				(span) => query.startMs < span.endMs && query.endMs > span.startMs,
			);
		let lo = 0,
			hi = spans.length;
		while (lo < hi) {
			const mid = Math.floor((lo + hi) / 2);
			if (spans[mid].endMs <= query.startMs) lo = mid + 1;
			else hi = mid;
		}
		return lo < spans.length && spans[lo].startMs < query.endMs ? lo : -1;
	};
	return { ordered, firstOverlap };
}

/** Keep both speakers, with microphone speech taking priority during overlap. */
export function mergeCaptionSources(
	microphone: CaptionCuePayload[],
	system: CaptionCuePayload[],
): CaptionCuePayload[] {
	// Sound-event labels are not competing microphone speech.
	const micSpeech = microphone.filter((cue) => !/^(?:\s*[[(][^\])]+[\])]\s*)+$/.test(cue.text));
	const micSpans = micSpeech.flatMap((cue) => (cue.words?.length ? cue.words : [cue]));
	const { ordered, firstOverlap } = overlapIndex(micSpans);
	const systemCues: CaptionCuePayload[] = [];
	for (const cue of system) {
		const first = firstOverlap(cue);
		if (first < 0) {
			systemCues.push(cue);
			continue;
		}
		if (!cue.words?.length) {
			if (ordered && validSpan(cue)) {
				// Disjoint spans leave gaps in chronological order. Emit each just once.
				let startMs = cue.startMs;
				for (let i = first; i < micSpans.length && micSpans[i].startMs < cue.endMs; i++) {
					const mic = micSpans[i];
					if (mic.startMs > startMs)
						systemCues.push({ ...cue, startMs, endMs: mic.startMs });
					startMs = mic.endMs;
				}
				if (startMs < cue.endMs) systemCues.push({ ...cue, startMs });
				continue;
			}
			let spans = [{ startMs: cue.startMs, endMs: cue.endMs }];
			for (const mic of micSpans) {
				spans = spans.flatMap((span) => {
					if (mic.endMs <= span.startMs || mic.startMs >= span.endMs) return [span];
					return [
						{ startMs: span.startMs, endMs: Math.min(span.endMs, mic.startMs) },
						{ startMs: Math.max(span.startMs, mic.endMs), endMs: span.endMs },
					].filter((part) => part.endMs > part.startMs);
				});
			}
			// SRT has no word boundaries: retain its text during the unopposed portions.
			systemCues.push(...spans.map((span) => ({ ...cue, ...span })));
			continue;
		}
		// Preserve words outside the conflict, rather than dropping a whole paragraph.
		let run: CaptionWordPayload[] = [];
		const flush = () => {
			if (run.length === 0) return;
			systemCues.push({
				id: cue.id,
				startMs: run[0].startMs,
				endMs: run[run.length - 1].endMs,
				text: buildCaptionTextFromWords(run),
				words: run,
			});
			run = [];
		};
		for (const word of cue.words ?? []) {
			if (firstOverlap(word) >= 0) flush();
			else run.push(word);
		}
		flush();
	}
	const speech = new Set(micSpeech);
	const systemOverlap = overlapIndex(system);
	const micEvents = microphone.filter(
		(cue) => !speech.has(cue) && systemOverlap.firstOverlap(cue) < 0,
	);
	return [...micSpeech, ...micEvents, ...systemCues]
		.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
		.map((cue, index) => ({ ...cue, id: `caption-${index + 1}` }));
}
