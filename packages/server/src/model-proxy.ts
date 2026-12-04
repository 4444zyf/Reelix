import { type Reelix, modelProxy, proxiedFetch } from "@reelix/core";

type Streaming = { stream(model: any, context: any, options?: any): any; streamSimple(model: any, context: any, options?: any): any };

/**
 * Send each model request through its provider's proxy (docs/models.md, "Through a proxy"). pi's
 * `complete` and `completeSimple` go through these two, so conversations, jobs and one-shot calls
 * are all covered; the setting is read per request.
 */
export function proxyModelRequests(app: Reelix, runtime: Streaming): void {
	for (const name of ["stream", "streamSimple"] as const) {
		const original = runtime[name].bind(runtime);
		runtime[name] = (model, context, options) => {
			const proxy = options?.fetch ? undefined : modelProxy(app.config, model.provider);
			return original(model, context, proxy ? { ...options, fetch: proxiedFetch(proxy) } : options);
		};
	}
}
