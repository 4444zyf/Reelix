// A recipe for a plugin screen (docs/plugin-guide.md, docs/plugin-pages.md): it runs in a sandboxed frame with
// Reelix's page kit and reaches Reelix only through window.reelix, which runs this plugin's own operations. Its
// strings are the plugin's own, under `screen.*` in locales/. Nothing here can remove anything: "propose" asks the
// owner, who decides in the Inbox.
const t = (key, values) => reelix.t(`screen.${key}`, values);
const $ = (id) => document.getElementById(id);
let found = 0;
let busy = false;

function buttons() {
	// Propose only when the last scan found something.
	reelix.actions([{ id: "scan", label: t("refresh"), busy }, ...(found ? [{ id: "propose", label: t("propose"), primary: true, busy }] : [])]);
}

async function scan() {
	busy = true;
	buttons();
	try {
		const { output } = await reelix.run("scan");
		found = output.downloads.length;
		$("summary").textContent = found ? t("some", { count: found }) : t("none");
		$("list").replaceChildren(
			...output.downloads.map((d) => {
				const li = document.createElement("li");
				const name = document.createElement("div");
				const detail = document.createElement("small");
				li.className = "rx-row";
				name.textContent = d.name;
				detail.textContent = d.detail;
				name.append(detail);
				li.append(name);
				return li;
			}),
		);
		$("note").textContent = output.last ? t("last", { status: output.last.status, count: output.last.done }) : "";
	} catch (e) {
		$("note").textContent = e.message;
	}
	busy = false;
	buttons();
}

async function propose() {
	busy = true;
	buttons();
	try {
		const { output } = await reelix.run("propose");
		$("note").textContent = output.proposed ? t("proposed", { count: output.proposed }) : t("nothing");
	} catch (e) {
		$("note").textContent = e.message;
	}
	busy = false;
	buttons();
}

reelix.onAction((id) => void (id === "scan" ? scan() : id === "propose" ? propose() : undefined));
reelix.onChanged(() => void scan());
buttons();
void scan();
