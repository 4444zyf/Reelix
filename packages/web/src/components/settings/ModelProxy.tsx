import { useTranslation } from "react-i18next";
import { Input } from "../ui/input";
import { Select } from "../ui/select";

/** The same provider setting in Connections and in the sign-in sheet. */
export function ModelProxy({ name, label, value, hasDefault, onChange }: {
	name: string;
	label: string;
	value?: string;
	hasDefault: boolean;
	onChange: (value?: string) => void;
}) {
	const { t } = useTranslation("settings");
	const mode = value === undefined ? "direct" : value === "default" ? "default" : "other";
	return (
		<>
			<Select
				aria-label={label}
				value={mode}
				placeholder={t("proxy.useDefault")}
				onValueChange={(m) => onChange(m === "direct" ? undefined : m === "default" ? "default" : "")}
				options={[
					{ value: "direct", label: t("proxy.direct") },
					...(hasDefault ? [{ value: "default", label: t("proxy.useDefault") }] : []),
					{ value: "other", label: t("proxy.ownAddress") },
				]}
			/>
			{mode === "other" && <Input aria-label={t("proxy.addressFor", { name })} value={value} placeholder={t("proxy.urlPlaceholder")} onChange={(e) => onChange(e.target.value)} />}
		</>
	);
}

/** What the server accepts as a model provider's proxy (config.ts). */
export function isProxyAddress(v: string): boolean {
	try {
		return ["http:", "https:", "socks:", "socks5:"].includes(new URL(v).protocol);
	} catch {
		return false;
	}
}
