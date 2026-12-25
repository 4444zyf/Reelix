import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function loadApplyEvent(): typeof import("../src/lib/chat.tsx").applyEvent {
	const exports: Partial<typeof import("../src/lib/chat.tsx")> = Object.create(null);
	const source = readFileSync(new URL("../src/lib/chat.tsx", import.meta.url), "utf8");
	const code = ts.transpile(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React });
	const imports: Record<string, unknown> = {
		react: {
			createContext: () => ({ Provider: () => null }),
			useCallback: <T,>(fn: T) => fn,
			useContext: () => undefined,
			useEffect: () => {},
			useMemo: <T,>(fn: () => T) => fn(),
			useReducer: () => [{}, () => {}],
			useRef: (current: unknown) => ({ current }),
			useState: (initial: unknown) => [initial, () => {}],
		},
		"@tanstack/react-query": { useQueryClient: () => ({ invalidateQueries: () => {} }) },
		"../components/hooks/use-toast": { toast: () => {} },
		"./api": { ApiError: class ApiError extends Error {}, endpoints: {}, useEventStream: () => {} },
		"./i18n": { default: { t: (k: string) => k } },
		"./speak": { readsAloud: () => false, speak: () => ({}), spokenPart: (s: string) => s, wakeSpeech: () => {} },
		"./utils": { formatBytes: String, newRequestId: () => "req_1" },
	};
	runInNewContext(code, { exports, require: (name: string) => imports[name] ?? {} });
	return exports.applyEvent!;
}

test("retry notice removes an empty assistant placeholder and subsequent retry reply lands cleanly", () => {
	const applyEvent = loadApplyEvent();
	let state: Parameters<typeof applyEvent>[0] = {
		id: "t_1",
		loaded: true,
		items: [{ role: "user", text: "What show is this?" }],
		seq: 0,
		running: true,
		thinking: false,
		epoch: 0,
	};
	state = applyEvent(state, { seq: 1, threadId: "t_1", type: "assistant_start", model: "google/gemini-4-hydrogen", at: 100 });
	assert.equal(state.items.length, 2);
	state = applyEvent(state, { seq: 2, threadId: "t_1", type: "notice", text: "Model error; retrying (1)" });
	assert.deepEqual(
		Array.from(state.items, (item) => item.role),
		["user", "notice"],
		"empty assistant placeholder should be removed before the retry notice",
	);
	state = applyEvent(state, { seq: 3, threadId: "t_1", type: "assistant_start", model: "google/gemini-4-hydrogen", at: 200 });
	state = applyEvent(state, { seq: 4, threadId: "t_1", type: "text_delta", delta: "The Rings of Power." });
	state = applyEvent(state, { seq: 5, threadId: "t_1", type: "assistant_end", stopReason: "stop", at: 350 });
	assert.deepEqual(Array.from(state.items, (item) => item.role), ["user", "notice", "assistant"]);
	const assistant = state.items[2]!;
	assert.equal(assistant.role, "assistant");
	assert.equal(assistant.text, "The Rings of Power.");
	assert.equal(assistant.error, undefined);
	assert.equal(assistant.failure, undefined);
});

test("notice preserves non-empty assistant output and successful assistant_end clears stale error state", () => {
	const applyEvent = loadApplyEvent();
	let state: Parameters<typeof applyEvent>[0] = {
		id: "t_2",
		loaded: true,
		items: [{ role: "user", text: "Check" }],
		seq: 0,
		running: true,
		thinking: false,
		epoch: 0,
	};
	state = applyEvent(state, { seq: 1, threadId: "t_2", type: "assistant_start", model: "fake/m", at: 10 });
	state = applyEvent(state, { seq: 2, threadId: "t_2", type: "tool_start", id: "c1", name: "title_find", label: "Finding title" });
	state = applyEvent(state, { seq: 3, threadId: "t_2", type: "tool_end", id: "c1", name: "title_find", isError: false, summary: "Found" });
	state = applyEvent(state, { seq: 4, threadId: "t_2", type: "notice", text: "Model error; retrying (1)" });
	assert.deepEqual(Array.from(state.items, (item) => item.role), ["user", "assistant", "notice"]);

	state = {
		...state,
		items: [
			{
				role: "assistant",
				text: "Recovered",
				tools: [],
				cards: [],
				startedAt: 100,
				error: "transient 503",
				failure: { class: "timeout", action: "retry", model: "fake/m", message: "transient 503" },
			},
		],
	};
	state = applyEvent(state, { seq: 5, threadId: "t_2", type: "assistant_end", stopReason: "stop", at: 200 });
	const assistant = state.items[0]!;
	assert.equal(assistant.role, "assistant");
	assert.equal(assistant.error, undefined);
	assert.equal(assistant.failure, undefined);
	assert.equal(assistant.workedMs, 100);
});
