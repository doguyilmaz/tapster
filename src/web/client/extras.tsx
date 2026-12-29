import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AppStart, BellCloud, BellInstallView, CertificateView, DoorbellDone, HubView, LinuxChange, Problem as ProblemView } from "../contract";
import { expiresSoon, installStep, linuxWrite, toolState } from "../steps";
import { NewSparkleKey } from "./keys";
import { CertificateForm, NotaryForm } from "./apple";
import { CertificateAssignment } from "./certificates";
import { ApiError, post } from "./api";
import { doorbellResult, loadHub, openExtra, pickStep, problemOf, say, setCloud } from "./state";
import { KIND } from "./status";
import { confirm } from "./confirm";
import { Badge, Busy, Cmd, Copy, DiffBlock, Done, Field, FileDrop, Icon, ManifestForm, Note, Out, Password, Problem, Spinner, savedFor, useAction, useInstall } from "./ui";

const GUIDE = "https://tapster.doguyilmaz.com/guides/";

function Step({ n, title, done, children }: { n: number; title: string; done?: boolean; children: preact.ComponentChildren }) {
  return (
    <li class="card pad stack tight">
      <div class="spread">
        <strong>
          {n}. {title}
        </strong>
        {done && <Badge tone="ok">Done</Badge>}
      </div>
      {children}
    </li>
  );
}

function BellToken({ h }: { h: HubView }) {
  const [busy, problem, run] = useAction();
  const [chosen, setChosen] = useState<string | null>(null);
  const cloud = h.extras.doorbell.cloudflare;
  if (cloud) {
    return (
      <p class="muted">
        Cloudflare account <strong>{cloud.account}</strong>, Workers on <code>{cloud.subdomain}.workers.dev</code>. tapster keeps the token in memory until the doorbell is deployed, for an hour at most.
      </p>
    );
  }
  const accounts = h.extras.doorbell.accounts;
  if (accounts) {
    const pick = (account: string) => {
      setChosen(account);
      void run(async () => setCloud(h.name, await post<BellCloud>("/api/hub/doorbell/account", { hub: h.name, account })));
    };
    return (
      <>
        <p class="muted">The token reaches several Cloudflare accounts. Pick the one the doorbell runs in. Next time you can narrow the token to that account under Account Resources on Cloudflare's token page.</p>
        <div class="choices">
          {accounts.map((a) => {
            const checking = busy && chosen === a.id;
            return (
              <button type="button" class="choice" key={a.id} disabled={busy} aria-pressed={checking} aria-busy={checking} onClick={() => pick(a.id)}>
                {checking ? <Spinner label="Checking" /> : <Icon name="circle" />}
                <span class="grow">
                  <strong>{a.name}</strong>
                  <span class="muted small mono">{a.id}</span>
                  {checking && <span class="small">Checking its Workers on Cloudflare</span>}
                </span>
              </button>
            );
          })}
        </div>
        <Problem problem={problem} />
      </>
    );
  }
  const submit = (e: Event) => {
    e.preventDefault();
    const token = String(new FormData(e.currentTarget as HTMLFormElement).get("token") ?? "");
    void run(async () => {
      const cloud = await post<BellCloud>("/api/hub/doorbell/cloudflare", { hub: h.name, token });
      savedFor("cloudflare");
      setCloud(h.name, cloud);
    });
  };
  return (
    <>
      <p class="muted">
        Cloudflare's token page opens with one permission filled in: <strong>Workers Scripts: Edit</strong>. Click <strong>Continue to summary</strong>, then <strong>Create Token</strong>. Copy the token it shows. To keep it to one Cloudflare account, pick that account under <strong>Account Resources</strong> on the same page.
      </p>
      <div class="row">
        <Out href={h.extras.doorbell.tokenPage}>Open Cloudflare's token page</Out>
      </div>
      <form class="secret" onSubmit={submit} autoComplete="on">
        <Field name="username" id="bell-username" label="Name in your password manager" value={`${h.name}: Cloudflare doorbell token`} autoComplete="username" hint="Your password manager saves the token under this name." />
        <Password name="token" label="The token" hint="tapster uses it for this setup only. It never stores or logs it." />
        <Problem problem={problem} />
        <div class="row">
          <Busy busy={busy} holds={(v) => v.extras.doorbell} class="btn primary" type="submit">
            Check the token
          </Busy>
        </div>
      </form>
    </>
  );
}

function BellApp({ h, rotate = false }: { h: HubView; rotate?: boolean }) {
  const d = h.extras.doorbell;
  const [start, setStart] = useState<AppStart | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState<ReturnType<typeof problemOf> | null>(null);
  const [busy, keyProblem, run] = useAction();
  const fresh = !d.app && Boolean(d.cloudflare);
  useEffect(() => {
    if (!fresh) return;
    post<AppStart>("/api/hub/doorbell/app", { hub: h.name }).then(setStart, (e) => setProblem(problemOf(e)));
  }, [h.name, fresh]);
  const result = doorbellResult.value;
  if (d.key) {
    return (
      <>
        {result?.kind === "created" && <Note tone="ok" title="GitHub created the doorbell App. This setup holds its key." />}
        {result?.kind === "unstored" && <Problem problem={result.problem} />}
        <p class="muted">
          The doorbell App <code>{d.app?.slug}</code> may start the hub's workflow and nothing else. Its key stays in this setup's memory until it goes to Cloudflare.
        </p>
      </>
    );
  }
  if (d.app) {
    const drop = () =>
      run(async () => {
        if (!file) throw new ApiError({ reason: "no .pem file is chosen", fix: "Drop the .pem file GitHub downloaded." }, 0);
        const data = new FormData();
        data.set("hub", h.name);
        data.set("pem", file);
        if (rotate) data.set("rotate", "true");
        await post("/api/hub/doorbell/key", data);
        setFile(null);
        await loadHub();
      });
    return (
      <>
        <p class="muted">
          The hub knows the doorbell App <code>{d.app.slug}</code>. {rotate ? "Choose a replacement key to redeploy the existing doorbell." : "This setup does not hold its key."} GitHub hands a key over only once, so make a new one: open the App's settings, scroll to <strong>Private keys</strong> and click <strong>Generate a private key</strong>.
        </p>
        <div class="row">
          <Out href={`https://github.com/settings/apps/${d.app.slug}`}>Open the App's settings</Out>
        </div>
        <FileDrop name="pem" accept=".pem" label="The .pem file" file={file} onFile={setFile} hint="tapster checks that it belongs to the doorbell App. Once the doorbell runs, delete the file and every older key on that page." />
        <Problem problem={keyProblem} />
        <div class="row">
          <Busy busy={busy} holds={(v) => v.extras.doorbell} class="btn primary" onClick={drop}>
            Use this key
          </Busy>
        </div>
      </>
    );
  }
  if (!d.cloudflare) return <p class="muted small">After the token.</p>;
  return (
    <>
      {result?.kind === "failed" && <Problem problem={result.problem} />}
      <p class="muted">A second private App on your account. The doorbell uses it only to start {h.name}'s workflow.</p>
      {start && (
        <ul class="checks">
          {start.permissions.map((p) => (
            <li key={p}>
              <Icon name="right" />
              <span>{p}</span>
            </li>
          ))}
        </ul>
      )}
      <Note tone="keys" title="Where its key goes">
        <span>GitHub hands the App's private key to this setup, once. tapster keeps it in memory and sends it to your Cloudflare account as a secret of the doorbell Worker. It never goes to GitHub or anywhere else.</span>
      </Note>
      <Problem problem={problem} />
      {start ? (
        <ManifestForm start={start} holds={(v) => v.extras.doorbell} />
      ) : (
        !problem && (
          <p class="row muted">
            <Spinner /> Preparing the App
          </p>
        )
      )}
    </>
  );
}

type Watch = ReturnType<typeof useInstall<BellInstallView>>;

const bellStep = (h: HubView, w: Watch) => installStep(w.view && { id: w.view.id, wide: w.view.others.length > 0 }, w.asked);

function BellInstall({ h, watch }: { h: HubView; watch: Watch }) {
  const d = h.extras.doorbell;
  const view = watch.view;
  if (!d.key) return <p class="muted small">After the App.</p>;
  const step = bellStep(h, watch);
  if (step === "wide" && view) {
    return (
      <Note tone="error" title="The doorbell App reaches more than the hub">
        <span>
          It may start workflows only in {h.name}. Remove {view.others.join(", ")} from it: choose <strong>Only select repositories</strong> and keep only {h.name}.
        </span>
        <Out href={`https://github.com/settings/installations/${view.id}`} class="btn secondary small">
          Open the installation
        </Out>
      </Note>
    );
  }
  if (step === "done") return <p class="muted">Installed on {h.name} only.</p>;
  return (
    <>
      <p class="muted">
        This step needs your click on GitHub. Click <strong>Install the doorbell App</strong>: GitHub opens with <strong>Only select repositories</strong> and {h.name} picked. Keep only {h.name} and click <strong>Install</strong> there.
      </p>
      <div class="row">
        <Out href={d.install ?? ""} class="btn primary" onClick={watch.ask}>
          Install the doorbell App
        </Out>
      </div>
      {step === "waiting" && (
        <p class="row muted small" role="status">
          <Spinner label="Waiting for GitHub" /> Waiting for your click on GitHub. This step updates by itself once you click Install there.
        </p>
      )}
    </>
  );
}

const COST = "It costs nothing on Cloudflare's free plan, which allows 100,000 requests a day and 5 cron triggers. At a 10 minute interval the doorbell uses about 150 requests a day and one cron trigger.";

function Doorbell({ h }: { h: HubView }) {
  const [rotating, setRotating] = useState(false);
  const [rotated, setRotated] = useState(false);
  const d = h.extras.doorbell;
  const watch = useInstall<BellInstallView>(d.key ? `/api/hub/doorbell/installation?hub=${encodeURIComponent(h.name)}` : null, (v) => v.id !== null && v.others.length === 0);
  const [busy, problem, run] = useAction();
  const [done, setDone] = useState<DoorbellDone | null>(null);
  const installed = d.key && bellStep(h, watch) === "done";
  const ready = Boolean(d.cloudflare && installed);
  const deploy = async () =>
    (await confirm(rotating ? "Replace the doorbell's key?" : "Deploy the doorbell to Cloudflare?", <p>tapster deploys the Worker to your Cloudflare account and stores the doorbell App's key there as the Worker's secret. {rotating && "The existing address stays the same. Revoke the old App key after deployment succeeds."}</p>, rotating ? "Replace and deploy" : "Deploy")) &&
    run(async () => {
      const res = await post<DoorbellDone>("/api/hub/doorbell/deploy", { hub: h.name, rotate: rotating });
      setDone(res);
      setRotated(rotating);
      setRotating(false);
      doorbellResult.value = null;
      await loadHub();
      say("ok", `The doorbell answers at ${res.origin}.`);
    });
  return (
    <section class="stack tight anchor" id="doorbell">
      <div class="spread">
        <h3 class="section-title">Faster releases: the doorbell</h3>
        <Badge tone={d.on ? "ok" : undefined}>{d.on ? "On" : "Off"}</Badge>
      </div>
      <p class="muted">A small Worker on your own Cloudflare account starts the hub as soon as a project opens its draft, instead of at the next scheduled run.</p>
      <p class="muted small">{COST}</p>
      {rotated && <Note tone="ok" title="The doorbell uses the replacement key">Delete the downloaded .pem file and revoke older keys in the doorbell App's settings.</Note>}
      {d.on && !rotating ? (
        <>
          <dl class="facts">
            <dt>Address</dt>
            <dd class="mono">{d.origin}</dd>
          </dl>
          {done && done.rung.length > 0 && <p class="muted small">{done.rung.join(", ")} ring it from now on.</p>}
          {done && done.rung.length + done.missed.length === 0 && <p class="muted small">No project lists it yet; tapster add gives each new project its address.</p>}
          {done && done.missed.length > 0 && (
            <Note tone="warn" title="These projects did not get the doorbell's address">
              <ul class="log">
                {done.missed.map((r) => (
                  <li key={r}>
                    <code>gh variable set TAPSTER_DOORBELL --repo {r} --body {done.origin}</code>
                  </li>
                ))}
              </ul>
            </Note>
          )}
          <button type="button" class="btn secondary small" onClick={() => setRotating(true)}>Replace the doorbell key</button>
        </>
      ) : !h.protect.environment ? (
        <Note tone="info" title="Protect the hub first">
          <span>The doorbell keeps its App's ID in {h.name}'s tapster environment.</span>
        </Note>
      ) : (
        <ol class="stack steps">
          <Step n={1} title="A Cloudflare token" done={Boolean(d.cloudflare)}>
            <BellToken h={h} />
          </Step>
          <Step n={2} title="The doorbell App" done={d.key}>
            <BellApp h={h} rotate={rotating} />
          </Step>
          <Step n={3} title="Install it on the hub only" done={installed}>
            <BellInstall h={h} watch={watch} />
          </Step>
          <Step n={4} title="Deploy">
            <p class="muted">tapster bundles the Worker, uploads it to your Cloudflare account with the App's key as a secret and gives every project in tapster.yml its address.</p>
            <Problem problem={problem} />
            <div class="row">
              <Busy busy={busy} holds={(v) => v.extras.doorbell} class="btn primary" disabled={!ready} onClick={deploy}>
                {rotating ? "Replace the key and redeploy" : "Deploy the doorbell"}
              </Busy>
              {rotating && <button type="button" class="btn quiet small" onClick={() => setRotating(false)} disabled={busy}>Cancel</button>}
            </div>
          </Step>
        </ol>
      )}
      <a href={`${GUIDE}doorbell/`} target="_blank" rel="noopener noreferrer" class="small">
        Read the doorbell guide
      </a>
    </section>
  );
}

function LinuxTools({ h }: { h: HubView }) {
  const l = h.extras.linux;
  const [maintainer, setMaintainer] = useState(l.maintainer ?? "");
  const [shown, setShown] = useState(l.tools);
  const [picked, setPicked] = useState<string[]>(l.tools.filter((t) => t.on).map((t) => t.name));
  const seen = JSON.stringify([l.maintainer, l.tools]);
  useEffect(() => {
    setMaintainer(l.maintainer ?? "");
    setShown(l.tools);
    setPicked(l.tools.filter((t) => t.on).map((t) => t.name));
  }, [seen]);
  const [writing, writeProblem, write] = useAction();
  const [change, setChange] = useState<LinuxChange | null>(null);
  const [checkProblem, setCheckProblem] = useState<ProblemView | null>(null);
  const [stale, setStale] = useState(false);
  const body = { hub: h.name, maintainer, tools: shown.map((t) => ({ name: t.name, was: t.on, on: picked.includes(t.name) })) };
  const toolsChanged = body.tools.filter((t) => t.was !== t.on).length;
  const maintainerChanged = maintainer.trim() !== (l.maintainer ?? "");
  const changed = maintainerChanged || toolsChanged > 0;
  const asked = JSON.stringify(body);
  useEffect(() => {
    setCheckProblem(null);
    if (!changed || !maintainer.trim()) {
      setChange(null);
      setStale(false);
      return;
    }
    setStale(true);
    let live = true;
    const timer = setTimeout(() => {
      post<LinuxChange>("/api/hub/linux/preview", body).then(
        (c) => {
          if (!live) return;
          setChange(c);
          setStale(false);
        },
        (e) => live && setCheckProblem(problemOf(e)),
      );
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [asked]);
  const submit = (e: Event) => {
    e.preventDefault();
    void write(async () => {
      const res = await post<{ result: string }>("/api/hub/linux/config", body);
      await loadHub();
      say("ok", res.result === "committed" ? "Wrote the Linux settings to tapster.yml on main." : "tapster.yml already had these settings.");
    });
  };
  const on = l.tools.filter((t) => t.on).map((t) => t.name);
  return (
    <form class="stack tight" onSubmit={submit}>
      <Field name="maintainer" label="Maintainer" value={maintainer} onInput={setMaintainer} placeholder="Your Name <you@example.com>" hint="Every .deb and .rpm names this person, as Name <address>." />
      <div class="stack tight">
        <div class="spread">
          <h4 class="section-title">Command line tools to ship</h4>
          <span class="small" role="status">
            On now: {on.length ? on.join(", ") : "none"}
          </span>
        </div>
        <p class="muted small">Only tools with Linux archives in tapster.yml are listed. Each switch sets linux: true or false on the tool's entry.</p>
        {shown.length ? (
          shown.map((t) => {
            const now = picked.includes(t.name);
            return (
              <label class="switch" key={t.name}>
                <input type="checkbox" checked={now} aria-describedby={`tool-${t.name}`} onChange={(e) => setPicked((e.currentTarget as HTMLInputElement).checked ? [...picked, t.name] : picked.filter((x) => x !== t.name))} />
                <span class="grow">
                  <strong>Ship <span class="repo">{t.name}</span> to apt and dnf</strong>
                  <span id={`tool-${t.name}`}>
                    <span class="mono repo">{t.repo}</span> · {KIND[t.kind] ?? t.kind} · {t.archives.join(", ")}
                  </span>
                </span>
                <Badge tone={t.on !== now ? "next" : now ? "ok" : undefined}>{toolState(t.on, now)}</Badge>
              </label>
            );
          })
        ) : (
          <p class="muted small">No command line tool in tapster.yml maps a Linux archive yet.</p>
        )}
        {l.left.length > 0 && <p class="muted small">Not listed: {l.left.map((x) => `${x.name} ${x.why}`).join("; ")}.</p>}
      </div>
      {change && change.after !== change.before && (
        <div class={stale ? "stack tight stale" : "stack tight"} aria-busy={stale}>
          <h4 class="section-title">The change to tapster.yml</h4>
          <DiffBlock before={change.before} after={change.after} label="The change to tapster.yml" />
        </div>
      )}
      <Problem problem={checkProblem ?? writeProblem} />
      <div class="row">
        <Busy busy={writing} holds={(v) => v.extras.linux} class="btn primary" type="submit" disabled={!changed || stale || !change || change.after === change.before}>
          {linuxWrite(maintainerChanged, toolsChanged)}
        </Busy>
      </div>
    </form>
  );
}

function Linux({ h }: { h: HubView }) {
  const l = h.extras.linux;
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [making, makeProblem, make] = useAction();
  const [finishing, finishProblem, finish] = useAction();
  const [missingPrevious, setMissingPrevious] = useState(false);
  const makeKey = async (rotate = false) =>
    (await confirm(rotate ? `Rotate the Linux signing key for ${h.name}?` : `Make the Linux signing key for ${h.name}?`, <p>tapster makes a key, stores it as a secret of the hub's tapster environment and keeps a copy on this computer. {rotate && "The previous key keeps signing alongside it while apt and dnf users fetch the new key. If the previous key is absent from this computer's keychain, those users must refresh their trust manually."}</p>, rotate ? "Rotate the key" : "Make and store the key")) &&
    make(async () => {
      const res = await post<{ fingerprint: string; keychain: boolean; previous: "kept" | "missing" | null }>("/api/hub/linux/key", { hub: h.name, rotate });
      setFingerprint(res.fingerprint);
      setMissingPrevious(res.previous === "missing");
      await loadHub();
      say("ok", `Stored the Linux signing key in the hub and in your ${res.keychain ? "login keychain" : "keyring"}.`);
    });
  return (
    <section class="stack tight" id="linux">
      <div class="spread">
        <h3 class="section-title">apt and dnf repositories</h3>
        <Badge tone={l.stored ? "ok" : l.wanted ? "warn" : undefined}>{l.stored ? "Key stored" : l.wanted ? "Key missing" : "Off"}</Badge>
      </div>
      <p class="muted">{l.wanted && !l.stored ? "tapster.yml asks for Linux packages, but the hub has no key to sign them yet." : "Linux users install your command line tools with apt and dnf from the hub's GitHub Pages. The hub signs the packages with a key of your own."}</p>
      {!l.stored &&
        (!h.protect.environment ? (
          <Note tone="info" title="Protect the hub first">
            <span>The key goes into {h.name}'s tapster environment.</span>
          </Note>
        ) : !l.gpg ? (
          <Note tone="warn" title="GnuPG is not installed">
            <span>tapster makes the key with GnuPG on this computer. Install it, then check again.</span>
            <Cmd text="brew install gnupg" />
            <div class="row">
              <button type="button" class="btn secondary small" onClick={() => void loadHub()}>
                <Icon name="refresh" />
                Check again
              </button>
            </div>
          </Note>
        ) : !l.keystore ? (
          <Note tone="warn" title="This computer has no keychain tapster can use">
            <span>On Linux, install secret-tool (libsecret-tools), then check again. The key must never live only in GitHub, which never gives secrets back.</span>
          </Note>
        ) : (
          <>
            <ul class="checks">
              <li>
                <Icon name="right" />
                <span>Turns on GitHub Pages for {h.name}, with GitHub Actions as the source.</span>
              </li>
              <li>
                <Icon name="right" />
                <span>Makes an RSA 4096 signing key with GnuPG on this computer.</span>
              </li>
            </ul>
            <Note tone="keys" title="Where it goes">
              <span>
                The key becomes a secret of {h.name}'s tapster environment. tapster also keeps it in your {l.keystore === "keyring" ? "keyring" : "login keychain"}, because GitHub never gives a secret back. Nothing else holds it.
              </span>
            </Note>
            <Problem problem={makeProblem} />
            <div class="row">
              <Busy busy={making} holds={(v) => v.extras.linux.stored} class="btn primary" onClick={() => makeKey()}>
                <Icon name="key" />
                Make the signing key
              </Busy>
            </div>
          </>
        ))}
      {l.stored && (
        <>
          {fingerprint ? (
            <dl class="facts">
              <dt>Fingerprint</dt>
              <dd class="mono">{fingerprint}</dd>
            </dl>
          ) : (
            <Done text="The signing key is stored" />
          )}
          {missingPrevious && <Note tone="warn" title="The previous key was not in this computer's keychain">Existing apt and dnf users must fetch the new public key before updating.</Note>}
          {l.previous && <Note tone="info" title="Linux key rotation in progress">The previous key still signs alongside the new one. Finish only after users have fetched the new public key.</Note>}
          <Problem problem={makeProblem ?? finishProblem} />
          <div class="row">
            <Busy busy={making} holds={(v) => v.extras.linux} class="btn secondary small" disabled={Boolean(l.previous) || !l.gpg || !l.keystore || !h.protect.environment} onClick={() => makeKey(true)}>Rotate the Linux key</Busy>
            {l.previous && <Busy busy={finishing} holds={(v) => v.extras.linux} class="btn secondary small" onClick={async () => {
              if (!await confirm("Stop signing with the previous Linux key?", <p>Only users who have fetched the new key can verify future packages. This removes the previous key from the hub and this computer's keychain.</p>, "Finish rotation")) return;
              void finish(async () => { await post("/api/hub/linux/finish", { hub: h.name }); await loadHub(); say("ok", "Linux key rotation finished."); });
            }}>Finish Linux key rotation</Busy>}
          </div>
          {h.files.config ? (
            <LinuxTools h={h} />
          ) : (
            <p class="muted small">Write the hub files first; then pick the tools here.</p>
          )}
        </>
      )}
      <a href={`${GUIDE}linux/`} target="_blank" rel="noopener noreferrer" class="small">
        Read the apt and dnf guide
      </a>
    </section>
  );
}

function SparkleKey({ h, label, found }: { h: HubView; label: string; found: string | null }) {
  const [account, setAccount] = useState(found ?? "ed25519");
  const [read, setRead] = useState<{ publicKey: string; users: string[]; key: string } | null>(null);
  const [shown, setShown] = useState(false);
  const [busy, problem, run] = useAction();
  if (!read) {
    return (
      <form
        class="card pad stack tight"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => setRead(await post("/api/hub/sparkle/read", { hub: h.name, label, account })));
        }}
      >
        <strong>
          Sparkle key <code>{label}</code>
        </strong>
        <p class="muted small">tapster reads it from your login keychain, where Sparkle's generate_keys keeps it. macOS asks you first; choose Allow.</p>
        <div class="row" style="flex-wrap: nowrap; align-items: end">
          <Field name={`account-${label}`} label="Keychain account" value={account} mono onInput={setAccount} />
          <Busy busy={busy} holds={(v) => v.extras.sparkle} class="btn primary" type="submit">
            <Icon name="key" />
            Read it from my keychain
          </Busy>
        </div>
        <Problem problem={problem} />
      </form>
    );
  }
  const submit = (e: Event) => {
    e.preventDefault();
    const pasted = String(new FormData(e.currentTarget as HTMLFormElement).get("password") ?? "");
    void confirm(`Store the Sparkle key ${label} in ${h.name}?`, <p>tapster stores it as a secret of the hub's tapster environment. Only the step that signs the feed can use it.</p>, "Store the key").then((ok) => void (ok && run(async () => {
      await post("/api/hub/sparkle/store", { hub: h.name, label, pasted });
      savedFor(`sparkle-${label}`);
      await loadHub();
      say("ok", `Stored the Sparkle key ${label} in the hub.`);
    })));
  };
  return (
    <div class="card pad stack tight">
      <strong>
        Sparkle key <code>{label}</code>
      </strong>
      <p class="muted small">
        It signs updates for {read.users.join(", ")}. Its public key, <code>{read.publicKey}</code>, matches tapster.yml.
      </p>
      <div class="cmd">
        <code>{shown ? read.key : "•".repeat(32)}</code>
        <button type="button" class="btn quiet small" onClick={() => setShown(!shown)} aria-pressed={shown}>
          {shown ? "Hide" : "Show"}
        </button>
        <Copy text={read.key} />
      </div>
      <Note tone="keys" title="Keep a copy outside your Mac">
        <span>If this key is lost, installed copies of the app can never update again. Paste it below: your password manager offers to save it when you store the key. tapster checks that the pasted key is the right one.</span>
      </Note>
      <form class="secret" onSubmit={submit} autoComplete="on">
        <Field name="username" label="Name in your password manager" value={`${h.name}: Sparkle key ${label}`} autoComplete="username" />
        <Password name="password" label="Paste the key" hint="The key from the box above, pasted as it is." />
        <Problem problem={problem} />
        <div class="row">
          <Busy busy={busy} holds={(v) => v.extras.sparkle} class="btn primary" type="submit">
            Store in the hub
          </Busy>
        </div>
      </form>
    </div>
  );
}

type Opened = { label: string; what: "certificate" | "notary" };

const NOTARY: Record<"own" | "hub" | "needed", string> = { own: "A key stored for this certificate", hub: "The hub's key, of the same team", needed: "Missing" };

// What a certificate still needs before its entries can sign; null when it needs nothing.
const certificateGap = (c: CertificateView, h: HubView) => (!c.stored ? "Not stored" : c.notary === "needed" || (c.notary === "hub" && !h.apple.notary) ? "Key missing" : !c.wired ? "Not in the workflow" : null);

function notaryText(h: HubView, c: CertificateView): string {
  if (c.notary === "needed") return `Missing: tapster needs a key of team ${c.team}`;
  if (c.notary === "hub" && !h.apple.notary) return "The hub's key, of the same team. The hub has no notarization key yet; store it under Notarization key.";
  return NOTARY[c.notary ?? "needed"];
}

function LabelCertificate({ h, c, open, picked, onOpen, onClose }: { h: HubView; c: CertificateView; open: Opened["what"] | null; picked: boolean; onOpen: (what: Opened["what"]) => void; onClose: (next: Opened["what"] | null) => void }) {
  const hubTeam = h.apple.certificate?.team ?? null;
  const gap = certificateGap(c, h);
  const cancel = picked ? () => onClose(null) : undefined;
  return (
    <div class="card pad stack tight">
      <div class="spread">
        <strong>
          Certificate <code>{c.label}</code>
        </strong>
        <Badge tone={gap ? "warn" : "ok"}>{gap ?? "Stored"}</Badge>
      </div>
      <p class="muted small">It signs {c.packages.join(", ")}.</p>
      {c.stored && (
        <dl class="facts">
          <dt>Team</dt>
          <dd class="mono">{c.team}</dd>
          <dt>Expires</dt>
          <dd>
            {c.expires ?? "Unknown"} {c.expires && expiresSoon(c.expires) && <Badge tone="error">Renew it soon</Badge>}
          </dd>
          <dt>Notarization key</dt>
          <dd>{notaryText(h, c)}</dd>
        </dl>
      )}
      {c.stored && !c.wired && (
        <Note tone="warn" title="The hub workflow does not pass it">
          <span>The workflow on main lacks this certificate, so its entries cannot sign. Update the workflow under Hub files or store the certificate again here; both add it.</span>
        </Note>
      )}
      {open === "certificate" ? (
        <CertificateForm h={h} label={c.label} guide={!c.stored} onDone={(s) => onClose(s.notary === "needed" ? "notary" : null)} onCancel={cancel} />
      ) : open === "notary" && c.team ? (
        <>
          <p class="muted small">
            {hubTeam && hubTeam !== c.team
              ? `The certificate ${c.label} belongs to team ${c.team}, not to the hub's team ${hubTeam}. tapster notarizes it with an App Store Connect key of team ${c.team}.`
              : `tapster notarizes it with an App Store Connect key of team ${c.team}, the team of the certificate ${c.label}.`}
          </p>
          <NotaryForm h={h} label={c.label} guide={c.notary !== "own"} onDone={() => onClose(null)} onCancel={cancel} />
        </>
      ) : (
        <div class="row">
          {!c.stored ? (
            <button type="button" class="btn secondary" onClick={() => onOpen("certificate")}>
              Store this certificate
            </button>
          ) : (
            <>
              <button type="button" class="btn secondary" onClick={() => onOpen("certificate")}>
                Replace the certificate
              </button>
              {(c.notary !== "hub" || !h.apple.notary) && (
                <button type="button" class={c.notary === "needed" ? "btn secondary" : "btn quiet"} onClick={() => onOpen("notary")}>
                  {c.notary === "needed" || (c.notary === "hub" && !h.apple.notary) ? "Store its notarization key" : "Replace its notarization key"}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// One form at a time, so a password manager saves each certificate under its own name. The first certificate that
// misses something opens by itself.
function Certificates({ h }: { h: HubView }) {
  const list = h.extras.certificates;
  const [assigning, setAssigning] = useState(false);
  const [projectName, setProjectName] = useState("");
  const projects = h.packages.filter((p) => p.macos);
  const project = projects.find((p) => p.name === projectName) ?? projects[0];
  const [picked, setPicked] = useState<Opened | null>(null);
  const first = list.find((c) => !c.stored || c.notary === "needed" || (c.notary === "hub" && !h.apple.notary));
  const open: Opened | null = picked ?? (first ? { label: first.label, what: first.stored ? "notary" : "certificate" } : null);
  const missing = list.filter((c) => certificateGap(c, h) !== null).length;
  // An update that changes the hub's code may be the one that brings certificate labels, so an older pin could refuse them.
  const older = h.files.workflow === "older" && h.files.update !== "optional";
  return (
    <section class="stack tight anchor" id="certificates">
      <div class="spread">
        <h3 class="section-title">Certificates for single apps</h3>
        <Badge tone={missing ? "warn" : list.length ? "ok" : undefined}>{missing ? `${missing} missing` : list.length ? "All stored" : "None added"}</Badge>
      </div>
      <p class="muted">
        Choose a project and a certificate label, then upload its Developer ID .p12 here. You can change an existing project's choice here or under Configuration on the Projects page. The .p8 notarization key is separate; a different Apple team needs its own key.
      </p>
      {!assigning ? <div class="row"><button type="button" class="btn secondary" onClick={() => setAssigning(true)} disabled={!h.protect.environment}>Add a certificate</button></div> : project ? <div class="stack tight">
        <div class="field"><label for="certificate-project">Project</label><select id="certificate-project" class="input" value={project.name} onChange={(e) => setProjectName((e.currentTarget as HTMLSelectElement).value)}>
          {projects.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
        </select></div>
        <CertificateAssignment key={`${h.name}:${project.name}:${project.certificate ?? "default"}`} h={h} project={project} onDone={() => setAssigning(false)} onCancel={() => setAssigning(false)} />
      </div> : <Note tone="info" title="Add a macOS project first"><span>Choose an app-specific certificate while adding the project on the Projects page. After merging its hub entry, upload the .p12 here.</span><button type="button" class="btn quiet small" onClick={() => setAssigning(false)}>Cancel</button></Note>}
      {older && (
        <Note tone="warn" title="Update the hub workflow too">
          <span>The hub runs tapster {h.files.pinned}, older than this one. An older tapster may refuse entries with certificate:, so update the workflow under Hub files.</span>
        </Note>
      )}
      {!h.protect.environment ? (
        <Note tone="info" title="Protect the hub first">
          <span>The certificates go into {h.name}'s tapster environment.</span>
        </Note>
      ) : (
        list.map((c) => (
          <LabelCertificate
            key={c.label}
            h={h}
            c={c}
            open={open?.label === c.label ? open.what : null}
            picked={picked?.label === c.label}
            onOpen={(what) => setPicked({ label: c.label, what })}
            onClose={(next) => setPicked(next ? { label: c.label, what: next } : null)}
          />
        ))
      )}
      <a href={`${GUIDE}certificates/`} target="_blank" rel="noopener noreferrer" class="small">
        Read the certificates guide
      </a>
    </section>
  );
}

// A visited tool keeps its form and any pending operation until the user leaves Extras.
function Tool({ active, children }: { active: boolean; children: ComponentChildren }) {
  const visited = useRef(false);
  if (active) visited.current = true;
  return visited.current ? <div class="extra-tool" hidden={!active}>{children}</div> : null;
}

export function Extras({ h }: { h: HubView }) {
  const [sparkleLabel, setSparkleLabel] = useState("");
  const missing = h.extras.sparkle.filter((s) => !s.stored);
  const keyLabel = h.extras.sparkle.some((s) => s.label === sparkleLabel) ? sparkleLabel : missing[0]?.label ?? h.extras.sparkle[0]?.label ?? null;
  const tools = {
    certificates: "Certificates",
    doorbell: "Doorbell",
    linux: "Linux",
    sparkle: "Sparkle keys",
  };
  const current = Object.keys(tools).find((id) => id === openExtra.value) ?? "certificates";
  return (
    <div class="panel extras">
      <div class="stack tight">
        <h2 class="title">Optional extras</h2>
        <p class="muted">Choose what to configure for this hub. The other settings stay as they are.</p>
      </div>
      <div class="jump" role="group" aria-label="Choose a setting">
        {Object.entries(tools).map(([id, text]) => (
          <button type="button" aria-pressed={current === id} key={id} onClick={() => {
            pickStep("extras", id);
            requestAnimationFrame(() => {
              const section = document.getElementById(id);
              if (!section) return;
              section.tabIndex = -1;
              section.focus({ preventScroll: true });
            });
          }}>{text}</button>
        ))}
      </div>
      <Tool active={current === "certificates"}><Certificates h={h} /></Tool>
      <Tool active={current === "doorbell"}><Doorbell h={h} /></Tool>
      <Tool active={current === "linux"}><Linux h={h} /></Tool>
      <Tool active={current === "sparkle"}>
        <section class="stack tight" id="sparkle">
          <div class="spread">
            <h3 class="section-title">Sparkle keys</h3>
            <Badge tone={missing.length ? "warn" : h.extras.sparkle.length ? "ok" : undefined}>{missing.length ? `${missing.length} missing` : h.extras.sparkle.length ? "All stored" : "Not configured"}</Badge>
          </div>
          <p class="muted">Each Mac app signs its update feed with a Sparkle key. tapster keeps it in your keychain and in the hub.</p>
          {h.extras.sparkle.length > 0 && <>
            <div class="field"><label for="sparkle-label">Read or store a key</label>
              <select id="sparkle-label" class="input" value={keyLabel!} onChange={(e) => setSparkleLabel((e.currentTarget as HTMLSelectElement).value)}>
                {h.extras.sparkle.map((s) => <option key={s.label} value={s.label}>{s.label} · {s.stored ? "Stored" : "Missing"}</option>)}
              </select>
            </div>
            <SparkleKey key={`${h.name}:${keyLabel}`} h={h} label={keyLabel!} found={h.extras.sparkle.find((s) => s.label === keyLabel)?.account ?? null} />
          </>}
          <NewSparkleKey key={h.name} h={h} onAdded={setSparkleLabel} />
          <a href={`${GUIDE}sparkle/`} target="_blank" rel="noopener noreferrer" class="small">Read the Sparkle guide</a>
        </section>
      </Tool>
    </div>
  );
}
