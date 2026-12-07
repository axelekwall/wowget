import type { Child } from "hono/jsx"

import { FLAVORS } from "../flavor.ts"
import type { CheckResult } from "../registry-check/record.ts"
import type { EntryView } from "./operations.ts"
import type { AdminEntry, AuditRow, EntryInput } from "./store.ts"

const STYLE = `
body{font:15px/1.45 system-ui,sans-serif;margin:0;color:#1d1d1f;background:#fafafa}
header{display:flex;gap:1.5rem;align-items:baseline;padding:.75rem 1.5rem;background:#fff;border-bottom:1px solid #ddd}
header strong{font-size:1.05rem}
main{padding:1.25rem 1.5rem;max-width:72rem}
table{border-collapse:collapse;width:100%;background:#fff}
th,td{text-align:left;padding:.4rem .6rem;border-bottom:1px solid #eee;vertical-align:top}
th{font-weight:600;font-size:.85rem;color:#555}
td.num{text-align:right;font-variant-numeric:tabular-nums}
.muted{color:#777}.disabled{color:#a33}
form.inline{display:inline}
label{display:block;margin:.75rem 0 .25rem;font-weight:600}
input[type=text],input[type=password],input[type=number],input[type=search]{width:100%;max-width:36rem;padding:.35rem .5rem;font:inherit}
fieldset{border:0;padding:0;margin:0}fieldset label{display:inline;font-weight:400;margin-right:1rem}
button{font:inherit;padding:.3rem .8rem;cursor:pointer}
.problems{background:#fdecea;border:1px solid #f5c2bd;padding:.5rem 1rem;margin-bottom:1rem}
.actions{display:flex;gap:.75rem;flex-wrap:wrap;margin-top:1.5rem;align-items:end}
pre{white-space:pre-wrap;word-break:break-word;margin:0;font-size:.8rem}
`

export function Layout(props: { title: string; children: Child; signedIn?: boolean }) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{`${props.title} · wowget admin`}</title>
        <style>{STYLE}</style>
      </head>
      <body>
        <header>
          <strong>wowget admin</strong>
          {props.signedIn === false ? null : (
            <>
              <a href="/admin/registry">Registry</a>
              <a href="/admin/audit">Audit</a>
              <form class="inline" method="post" action="/admin/logout" style="margin-left:auto">
                <button type="submit">Sign out</button>
              </form>
            </>
          )}
        </header>
        <main>
          <h1>{props.title}</h1>
          {props.children}
        </main>
      </body>
    </html>
  )
}

export function RegistryList(props: { entries: EntryView[]; query: string; version: number }) {
  const q = props.query.toLowerCase()
  const shown = q
    ? props.entries.filter((e) =>
        [e.name, e.source, ...e.aliases, e.description ?? ""].some((t) =>
          t.toLowerCase().includes(q),
        ),
      )
    : props.entries
  return (
    <>
      <p class="muted">
        Version {props.version}, {props.entries.length} entries.{" "}
        <a href="/admin/registry/new">Add an entry</a>
      </p>
      <form method="get" action="/admin/registry">
        <input
          type="search"
          name="q"
          value={props.query}
          placeholder="Filter by name, alias, source or description"
        />
      </form>
      <table>
        <thead>
          <tr>
            <th>Rank</th>
            <th>Name</th>
            <th>Source</th>
            <th>Flavors</th>
            <th>Folders</th>
            <th>Last check</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((e) => (
            <tr>
              <td class="num">{e.rank}</td>
              <td>
                <a href={`/admin/registry/${e.id}`}>{e.name}</a>
                {e.aliases.length ? <div class="muted">{e.aliases.join(", ")}</div> : null}
                {e.disabled !== undefined ? (
                  <div class="disabled">disabled: {e.disabled}</div>
                ) : null}
              </td>
              <td>{e.source}</td>
              <td>{e.flavors.join(", ")}</td>
              <td>{e.folders.join(", ")}</td>
              <td>
                <CheckSummary check={e.check ?? undefined} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )
}

function Problems(props: { problems: string[] }) {
  if (!props.problems.length) return null
  return (
    <div class="problems" role="alert">
      <ul>
        {props.problems.map((p) => (
          <li>{p}</li>
        ))}
      </ul>
    </div>
  )
}

export function EntryForm(props: {
  action: string
  input: Partial<EntryInput>
  problems: string[]
  submit: string
}) {
  const i = props.input
  return (
    <>
      <Problems problems={props.problems} />
      <form method="post" action={props.action}>
        <label for="name">Name</label>
        <input type="text" id="name" name="name" value={i.name ?? ""} required />
        <label for="source">Source</label>
        <input
          type="text"
          id="source"
          name="source"
          value={i.source ?? ""}
          placeholder="github:owner/repo or wowi:id"
          required
        />
        <label for="aliases">Aliases, comma-separated</label>
        <input type="text" id="aliases" name="aliases" value={(i.aliases ?? []).join(", ")} />
        <label>Flavors</label>
        <fieldset>
          {FLAVORS.map((f) => (
            <label>
              <input
                type="checkbox"
                name="flavors"
                value={f}
                checked={i.flavors?.includes(f) ?? false}
              />{" "}
              {f}
            </label>
          ))}
        </fieldset>
        <label for="folders">Folders, comma-separated</label>
        <input
          type="text"
          id="folders"
          name="folders"
          value={(i.folders ?? []).join(", ")}
          required
        />
        <label for="description">Description</label>
        <input type="text" id="description" name="description" value={i.description ?? ""} />
        <label for="rank">Rank (lower is listed first; empty puts a new entry last)</label>
        <input
          type="number"
          id="rank"
          name="rank"
          value={i.rank === undefined ? "" : String(i.rank)}
        />
        <div class="actions">
          <button type="submit">{props.submit}</button>
        </div>
      </form>
    </>
  )
}

function CheckSummary(props: { check: CheckResult | undefined }) {
  if (!props.check) return <span class="muted">not checked</span>
  const c = props.check
  return (
    <span
      class={
        c.outcome === "error" || c.outcome === "disabled"
          ? "disabled"
          : c.outcome === "ok"
            ? "muted"
            : ""
      }
    >
      {c.outcome} <span class="muted">{c.at.slice(0, 16).replace("T", " ")}</span>
    </span>
  )
}

export function EntryPage(props: {
  entry: AdminEntry
  check: CheckResult | undefined
  input: Partial<EntryInput>
  problems: string[]
  notice?: string
}) {
  const e = props.entry
  return (
    <>
      <p class="muted">
        Updated {e.updatedAt}
        {e.checkedAt ? `, checked ${e.checkedAt}` : ", not checked yet"}.
      </p>
      {props.notice ? <p role="status">{props.notice}</p> : null}
      {e.disabled !== undefined ? <p class="disabled">Disabled: {e.disabled}</p> : null}
      <p>
        Last check: <CheckSummary check={props.check} />
      </p>
      {props.check?.detail ? <pre>{props.check.detail}</pre> : null}
      <EntryForm
        action={`/admin/registry/${e.id}`}
        input={props.input}
        problems={props.problems}
        submit="Save"
      />
      <div class="actions">
        {e.disabled === undefined ? (
          <form class="inline" method="post" action={`/admin/registry/${e.id}/disable`}>
            <label for="reason">Reason</label>
            <input type="text" id="reason" name="reason" required />
            <button type="submit">Disable</button>
          </form>
        ) : (
          <form class="inline" method="post" action={`/admin/registry/${e.id}/enable`}>
            <button type="submit">Enable</button>
          </form>
        )}
        <form class="inline" method="post" action={`/admin/registry/${e.id}/recheck`}>
          <button type="submit">Re-check</button>
        </form>
        <form class="inline" method="post" action={`/admin/registry/${e.id}/delete`}>
          <button type="submit">Delete</button>
        </form>
      </div>
    </>
  )
}

export function AuditList(props: { rows: AuditRow[] }) {
  return (
    <table>
      <thead>
        <tr>
          <th>Time</th>
          <th>Actor</th>
          <th>Action</th>
          <th>Entry</th>
          <th>Detail</th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((r) => (
          <tr>
            <td>{r.at}</td>
            <td>{r.actor}</td>
            <td>{r.action}</td>
            <td>{r.entry ?? ""}</td>
            <td>
              <pre>{r.detail ?? ""}</pre>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function LoginPage(props: { problem: string | undefined }) {
  return (
    <Layout title="Sign in" signedIn={false}>
      {props.problem ? <Problems problems={[props.problem]} /> : null}
      <form method="post" action="/admin/login">
        <label for="key">Admin key</label>
        <input type="password" id="key" name="key" autocomplete="current-password" required />
        <div class="actions">
          <button type="submit">Sign in</button>
        </div>
      </form>
    </Layout>
  )
}
