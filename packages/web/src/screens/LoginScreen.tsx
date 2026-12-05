import { Film, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { ApiError, endpoints } from "../lib/api";

/** Sign in, or set the password on first run. The session is an HttpOnly cookie only. */
export function LoginScreen({ firstRun, onDone }: { firstRun: boolean; onDone: () => void | Promise<void> }) {
	const { t } = useTranslation("nav");
	const [password, setPassword] = useState("");
	const [repeat, setRepeat] = useState("");
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		document.title = t("documentTitle", { page: firstRun ? t("login.setPassword") : t("login.signIn") });
	}, [firstRun, t]);

	const submit = async (e: React.FormEvent) => {
		e.preventDefault();
		setError(undefined);
		if (firstRun) {
			if (password.length < 8) return setError(t("login.tooShort"));
			if (password !== repeat) return setError(t("login.differ"));
		}
		setBusy(true);
		try {
			if (firstRun) await endpoints.setupPassword(password);
			else await endpoints.login(password);
			setPassword("");
			setRepeat("");
			await onDone();
		} catch (err) {
			// The server names the usual failures with a code; anything else is shown as it came.
			const code = err instanceof ApiError ? err.code : undefined;
			setError(code === "wrong_password" ? t("login.wrongPassword") : code === "too_many_attempts" ? t("login.tooManyAttempts") : err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="ambient relative flex min-h-dvh items-center justify-center overflow-hidden p-4 pt-[calc(1rem+env(safe-area-inset-top,0px))]">
			<form onSubmit={submit} className="surface-card relative w-full max-w-sm space-y-5 rounded-xl p-6">
				<div className="flex flex-col items-center gap-2 text-center">
					<div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/15 text-primary">
						<Film className="h-6 w-6" />
					</div>
					<h1 className="display text-3xl">
						Reelix<span className="text-primary">.</span>
					</h1>
					<p className="text-sm text-muted-foreground">{firstRun ? t("login.firstRun") : t("login.signInToContinue")}</p>
				</div>
				<div className="space-y-2">
					<Label htmlFor="pw">{firstRun ? t("login.newPassword") : t("login.password")}</Label>
					<Input id="pw" type="password" autoComplete={firstRun ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} autoFocus aria-invalid={!!error} aria-describedby={error ? "pw-error" : undefined} />
				</div>
				{firstRun && (
					<div className="space-y-2">
						<Label htmlFor="pw2">{t("login.repeat")}</Label>
						<Input id="pw2" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-invalid={error === t("login.differ")} aria-describedby={error ? "pw-error" : undefined} />
					</div>
				)}
				{error && (
					<p id="pw-error" role="alert" className="text-sm text-destructive-foreground">
						{error}
					</p>
				)}
				<Button type="submit" className="w-full" disabled={busy || !password}>
					{busy && <Loader2 className="animate-spin" />}
					{firstRun ? t("login.setPassword") : t("login.signIn")}
				</Button>
			</form>
		</div>
	);
}
