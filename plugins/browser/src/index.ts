import { Type, definePlugin } from "@reelix/plugin";
import { registerTools } from "./tools.ts";

export default definePlugin({
	config: Type.Object({}),
	async activate(ctx) {
		const releases = new Map<string, () => Promise<void>>();
		await ctx.pi((pi, session, browser?: Parameters<typeof registerTools>[2]) => {
			if (!browser) return;
			releases.set(session.threadId, () => browser.release());
			registerTools(pi, session, browser);
		});
		await ctx.on("session.ended", async ({ threadId }) => {
			const release = releases.get(threadId);
			releases.delete(threadId);
			await release?.();
		});
		ctx.signal.addEventListener("abort", () => {
			const pending = [...releases.values()];
			releases.clear();
			for (const release of pending) void release().catch(() => undefined);
		}, { once: true });
	},
});
