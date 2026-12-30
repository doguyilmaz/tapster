import { post } from "./api";
import { type Theme, account, applyTheme, remember, session, theme, themes } from "./state";
import { Problem, useAction } from "./ui";
import { UpdateLetters, tapster } from "./update";

const THEME: Record<Theme, string> = { system: "Same as this computer", light: "Light", dark: "Dark" };

export function Panel() {
  const t = tapster.value;
  const acc = account.value;
  const [busy, problem, run] = useAction();
  const setAuto = (on: boolean) => run(async () => {
    const { auto } = await post<{ auto: boolean }>("/api/tapster/auto", { on });
    if (tapster.value) tapster.value = { ...tapster.value, auto };
  });
  return (
    <div class="panel">
      <h2 class="heading">This panel</h2>
      <ul class="letters"><UpdateLetters all /></ul>
      {t?.auto !== undefined && (
        <label class="switch">
          <input type="checkbox" checked={t.auto} disabled={busy} onChange={(e) => void setAuto(e.currentTarget.checked)} />
          <span>
            <strong>Update tapster by itself</strong>
            <span>Installs a new release when nobody has used this panel for ten minutes. A change to the hub still waits for you.</span>
          </span>
        </label>
      )}
      <Problem problem={problem} />
      <div class="field">
        <label for="appearance">Appearance</label>
        <select id="appearance" class="input" value={theme.value} onChange={(e) => {
          const value = e.currentTarget.value as Theme;
          remember("tapster.theme", value);
          applyTheme(value);
        }}>
          {themes.map((name) => <option key={name} value={name}>{THEME[name]}</option>)}
        </select>
      </div>
      <dl class="pairs">
        <div><dt>Version</dt><dd class="num">{session.value?.version}</dd></div>
        {acc?.state === "ok" && <div><dt>GitHub account</dt><dd>{acc.login}</dd></div>}
        <div><dt>Runs as</dt><dd>{session.value?.service ? "A service on this computer" : "One session in your terminal"}</dd></div>
      </dl>
    </div>
  );
}
