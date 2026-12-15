/**
 * What Settings → Proxy shows for one service, and how config.yaml keeps it (docs/settings.md, "Proxy").
 * A choice: undefined is direct, "default" the shared proxy, anything else an address of its own ("" while it is typed).
 */
export type ProxyStore = { useFor: string[]; perService: Record<string, string> };

/** As core reads it (`proxyFor`): the service's own entry first (`none` is direct), then the shared proxy's list. */
export function serviceChoice({ useFor, perService }: ProxyStore, id: string): string | undefined {
	if (id in perService) return perService[id] === "none" ? undefined : perService[id];
	return useFor.includes(id) ? "default" : undefined;
}

/**
 * The store with one service's choice changed. An address of its own leaves the shared proxy's list as it is: the
 * list is saved before the addresses, and core reads the address first, so between the two saves a service is on its
 * old route or its new one, never on a direct connection nobody chose.
 */
export function withServiceChoice({ useFor, perService }: ProxyStore, id: string, choice: string | undefined): ProxyStore {
	const others = Object.fromEntries(Object.entries(perService).filter(([k]) => k !== id));
	if (choice === undefined) return { useFor: useFor.filter((x) => x !== id), perService: others };
	if (choice === "default") return { useFor: useFor.includes(id) ? useFor : [...useFor, id], perService: others };
	return { useFor, perService: { ...perService, [id]: choice } };
}

/** A hand-written empty entry means nothing to core, so the screen does not start from one: there "" is an address being typed. */
export function withoutEmpty(entries: Record<string, string> | undefined): Record<string, string> {
	return Object.fromEntries(Object.entries(entries ?? {}).filter(([, v]) => v));
}

/** An address as a chip or a line of help shows it: a name and password written into it are for its field only. */
export function shownAddress(address: string): string {
	return address.replace(/\/\/[^/@\s]*@/, "//•••@");
}
