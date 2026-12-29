(function () {
  const cfg = window.OAF_CONFIG;
  const $ = (id) => document.getElementById(id);
  const db = supabase.createClient(cfg.supabaseUrl, cfg.supabasePublishableKey);
  const org = cfg.organisationName || "OAF";
  const GENDERS = ["Female", "Male", "Other", "Prefer not to say"];
  const AGE_GROUPS = ["0-5", "6-12", "13-17", "18-35", "36-60", "61+"];
  // Only shown when some people came from Google Form files, which don't record these.
  const UNKNOWN_GENDER = "Not recorded";
  const UNKNOWN_AGES = ["Child, age unknown", "Adult, age unknown"];
  const ALL = "all";

  let events = [];
  let regs = [];
  let basis = "registered";
  let charts = [];
  let imports = [];

  $("title").textContent = org + " events";
  document.title = org + " event admin";

  function el(tag, props, ...kids) {
    const n = Object.assign(document.createElement(tag), props || {});
    kids.forEach((k) => n.append(k));
    return n;
  }
  const fmtDate = (d) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(d + "T00:00:00Z"));
  const eventLabel = (e) => e.title + ", " + fmtDate(e.event_date);
  const count = (arr, fn) => arr.reduce((n, x) => n + (fn(x) ? 1 : 0), 0);

  function notify(text) {
    $("notice").textContent = text || "";
    $("notice").hidden = !text;
  }

  // ---- Loading -------------------------------------------------------------
  async function loadAll() {
    const ev = await db.from("events").select("*").order("event_date", { ascending: false });
    if (ev.error) throw ev.error;
    events = ev.data;

    const rows = [];
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
      const res = await db.from("registrations")
        .select("id,event_id,email,phone,created_at,source,contact_name,payment_mode,amount_paid,comments,submitted_at,attendees(id,full_name,gender,age,age_group,is_child,attended)")
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, from + pageSize - 1);
      if (res.error) throw res.error;
      rows.push(...res.data);
      if (res.data.length < pageSize) break;
    }
    regs = rows;

    const log = await db.from("import_log").select("*").order("imported_at", { ascending: false }).limit(50);
    imports = log.error ? [] : log.data;
  }

  function personName(p) {
    return p.full_name || (p.is_child ? "Child" : "Adult") + ", name not recorded";
  }
  function personDetail(p) {
    const age = p.age === null ? p.age_group : "age " + p.age;
    return p.gender === UNKNOWN_GENDER ? age : p.gender + ", " + age;
  }

  function defaultEventId() {
    const today = new Date().toISOString().slice(0, 10);
    const upcoming = events.filter((e) => e.event_date >= today);
    if (upcoming.length) return upcoming[upcoming.length - 1].id;
    return events.length ? events[0].id : "";
  }

  function fillSelects() {
    const keepR = $("rEvent").value;
    const keepC = $("cEvent").value;
    $("rEvent").replaceChildren(new Option("All events", ALL), ...events.map((e) => new Option(eventLabel(e), e.id)));
    $("cEvent").replaceChildren(...events.map((e) => new Option(eventLabel(e), e.id)));
    const has = (id) => events.some((e) => e.id === id);
    $("rEvent").value = keepR === ALL || has(keepR) ? keepR : defaultEventId() || ALL;
    $("cEvent").value = has(keepC) ? keepC : defaultEventId();
  }

  function renderAll() {
    fillSelects();
    renderReports();
    renderCheckin();
    renderEvents();
  }

  async function refresh() {
    try {
      notify("");
      await loadAll();
      renderAll();
    } catch (e) {
      notify("The data couldn't load. Refresh the page to try again.");
    }
  }

  // ---- Reports -------------------------------------------------------------
  function scopedRows() {
    const id = $("rEvent").value;
    return regs
      .filter((r) => id === ALL || r.event_id === id)
      .map((r) => ({ ...r, people: r.attendees.filter((p) => basis === "registered" || p.attended) }))
      .filter((r) => r.people.length > 0);
  }

  function css(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

  function chartCard(title, wide, opts, tableHead, tableRows) {
    const canvas = el("canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", title);
    const card = el("article", { className: "chart" + (wide ? " wide" : "") }, el("h2", { textContent: title }));
    if (opts.data.datasets.length > 1) {
      card.append(el("ul", { className: "legend" }, ...opts.data.datasets.map((d) => {
        const swatch = el("i");
        swatch.style.background = d.backgroundColor;
        return el("li", null, swatch, d.label);
      })));
    }
    card.append(el("div", { className: "plot" }, canvas));
    const table = el("table", null,
      el("thead", null, el("tr", null, ...tableHead.map((h, i) => el("th", { textContent: h, className: i ? "n" : "" })))),
      el("tbody", null, ...tableRows.map((row) => el("tr", null, ...row.map((c, i) => el("td", { textContent: c, className: i ? "n" : "" }))))));
    card.append(el("details", null, el("summary", { textContent: "Show as table" }), el("div", { className: "scroll" }, table)));
    $("charts").append(card);

    const grid = css("--line"), text = css("--muted");
    const stacked = opts.data.datasets.length > 1;
    charts.push(new Chart(canvas, {
      type: "bar",
      data: opts.data,
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { mode: stacked ? "index" : "nearest", intersect: !stacked } },
        scales: {
          x: { stacked, grid: { display: false }, ticks: { color: text, autoSkip: false, maxRotation: 40 } },
          y: { stacked, beginAtZero: true, grid: { color: grid }, border: { display: false }, ticks: { color: text, precision: 0 } }
        }
      }
    }));
  }

  function dataset(label, data, color) {
    return { label, data, backgroundColor: color, borderColor: css("--surface"), borderWidth: 2, borderRadius: 6, borderSkipped: false, maxBarThickness: 64 };
  }

  function renderReports() {
    charts.forEach((c) => c.destroy());
    charts = [];
    $("charts").replaceChildren();

    const rows = scopedRows();
    const people = rows.flatMap((r) => r.people);
    $("kFam").textContent = rows.length;
    $("kPeople").textContent = people.length;
    $("kAdults").textContent = count(people, (p) => !p.is_child);
    $("kKids").textContent = count(people, (p) => p.is_child);

    const isEmpty = people.length === 0;
    $("rEmpty").hidden = !isEmpty;
    if (isEmpty) {
      $("rEmpty").textContent = !events.length
        ? "Create an event in the Events tab, then share the registration form."
        : basis === "attended"
          ? "No one has been checked in for this selection. Tick people off in Registrations and check-in."
          : "No registrations for this selection yet.";
      return;
    }

    const imported = count(people, (p) => p.gender === UNKNOWN_GENDER);
    $("rNote").hidden = !imported;
    $("rNote").textContent = imported + " of these people came from Google Form files, which don't record gender, and record children's ages only when the form asked for them.";
    const genders = imported ? [...GENDERS, UNKNOWN_GENDER] : GENDERS;
    const extraAges = UNKNOWN_AGES.filter((a) => people.some((p) => p.age_group === a));
    const ageGroups = [...AGE_GROUPS, ...extraAges];

    const byGender = genders.map((g) => count(people, (p) => p.gender === g));
    chartCard("People by gender", false,
      { data: { labels: genders, datasets: [dataset("People", byGender, css("--s1"))] } },
      ["Gender", "People"], genders.map((g, i) => [g, byGender[i]]));

    const byAge = ageGroups.map((a) => count(people, (p) => p.age_group === a));
    chartCard("People by age group", false,
      { data: { labels: ageGroups, datasets: [dataset("People", byAge, css("--s1"))] } },
      ["Age group", "People"], ageGroups.map((a, i) => [a, byAge[i]]));

    const matrix = genders.map((g) => ageGroups.map((a) => count(people, (p) => p.gender === g && p.age_group === a)));
    chartCard("Gender within each age group", true,
      { data: { labels: ageGroups, datasets: genders.map((g, i) => dataset(g, matrix[i], css("--s" + (i + 1)))) } },
      ["Age group", ...genders], ageGroups.map((a, j) => [a, ...genders.map((_, i) => matrix[i][j])]));

    if ($("rEvent").value === ALL) {
      const ordered = [...events].sort((a, b) => a.event_date.localeCompare(b.event_date));
      const perEvent = ordered.map((e) => {
        const ps = rows.filter((r) => r.event_id === e.id).flatMap((r) => r.people);
        return { adults: count(ps, (p) => !p.is_child), kids: count(ps, (p) => p.is_child) };
      });
      const labels = ordered.map((e) => e.title);
      chartCard("People at each event", true,
        { data: { labels, datasets: [
          dataset("Adults", perEvent.map((x) => x.adults), css("--s1")),
          dataset("Children", perEvent.map((x) => x.kids), css("--s2"))
        ] } },
        ["Event", "Adults", "Children", "Total"],
        ordered.map((e, i) => [eventLabel(e), perEvent[i].adults, perEvent[i].kids, perEvent[i].adults + perEvent[i].kids]));
    }
  }

  function csvCell(v) {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stops spreadsheets running a typed-in formula
    return '"' + s.replace(/"/g, '""') + '"';
  }

  function exportCsv() {
    const byId = Object.fromEntries(events.map((e) => [e.id, e]));
    const lines = [["Event", "Event date", "Family email", "Contact name", "Phone", "Name", "Gender", "Age", "Age group", "Child", "Attended", "Payment", "Amount paid", "Comments", "Registered via", "Registered at"].map(csvCell).join(",")];
    scopedRows().forEach((r) => r.people.forEach((p) => {
      const e = byId[r.event_id];
      lines.push([e.title, e.event_date, r.email, r.contact_name, r.phone, p.full_name, p.gender, p.age, p.age_group, p.is_child ? "Yes" : "No", p.attended ? "Yes" : "No",
        r.payment_mode, r.amount_paid, r.comments, r.source === "import" ? "Google Form file" : "OAF web form", r.submitted_at || r.created_at].map(csvCell).join(","));
    }));
    const url = URL.createObjectURL(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
    const a = el("a", { href: url, download: "event-report-" + basis + ".csv" });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---- Registrations and check-in ------------------------------------------
  function confirmButton(label, confirmLabel, action) {
    const b = el("button", { className: "quiet danger", type: "button", textContent: label });
    let armed = false, timer;
    b.addEventListener("click", async () => {
      if (!armed) {
        armed = true;
        b.textContent = confirmLabel;
        timer = setTimeout(() => { armed = false; b.textContent = label; }, 5000);
        return;
      }
      clearTimeout(timer);
      b.disabled = true;
      await action();
    });
    return b;
  }

  function renderCheckin() {
    const id = $("cEvent").value;
    const q = $("cSearch").value.trim().toLowerCase();
    const all = regs.filter((r) => r.event_id === id);
    const shown = all.filter((r) => !q || r.email.toLowerCase().includes(q) || (r.contact_name || "").toLowerCase().includes(q) || r.attendees.some((p) => (p.full_name || "").toLowerCase().includes(q)));
    const everyone = all.flatMap((r) => r.attendees);
    $("cCount").textContent = count(everyone, (p) => p.attended) + " of " + everyone.length + " people checked in, " + all.length + (all.length === 1 ? " family" : " families") + " registered";

    if (!shown.length) {
      $("families").replaceChildren(el("div", { className: "empty", textContent: !events.length ? "Create an event in the Events tab first." : q ? "No match. Try part of a name or email address." : "No registrations for this event yet." }));
      return;
    }

    $("families").replaceChildren(...shown.map((r) => {
      const del = confirmButton("Delete", "Select again to delete", async () => {
        const { error } = await db.from("registrations").delete().eq("id", r.id);
        if (error) { notify("The registration wasn't deleted. Try again."); del.disabled = false; return; }
        regs = regs.filter((x) => x.id !== r.id);
        renderReports(); renderCheckin();
      });
      const head = el("div", { className: "family-head" },
        el("div", null, el("strong", { textContent: r.contact_name ? r.contact_name + ", " + r.email : r.email }),
          el("small", { textContent: (r.phone || "No phone given") + (r.source === "import" ? ". From a Google Form file" : "") })), del);
      return el("article", { className: "family" }, head, ...r.attendees.map((p) => {
        const box = el("input", { type: "checkbox", checked: p.attended });
        box.addEventListener("change", async () => {
          const value = box.checked;
          box.disabled = true;
          const { error } = await db.from("attendees").update({ attended: value }).eq("id", p.id);
          box.disabled = false;
          if (error) { box.checked = !value; notify(personName(p) + " wasn't updated. Try again."); return; }
          p.attended = value;
          notify("");
          renderReports();
          const everyoneNow = regs.filter((x) => x.event_id === id).flatMap((x) => x.attendees);
          $("cCount").textContent = count(everyoneNow, (x) => x.attended) + " of " + everyoneNow.length + " people checked in, " + all.length + (all.length === 1 ? " family" : " families") + " registered";
        });
        return el("label", { className: "check" }, box, el("span", { textContent: personName(p) }), el("small", { textContent: personDetail(p) }));
      }));
    }));
  }

  // ---- Events --------------------------------------------------------------
  function renderImports() {
    if (!imports.length) {
      $("importList").replaceChildren(el("div", { className: "empty", textContent: "No files loaded yet. Files you put in the Google Drive folder appear here within an hour." }));
      return;
    }
    const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
    const byId = Object.fromEntries(events.map((e) => [e.id, e]));
    const newest = new Set();
    $("importList").replaceChildren(...imports.map((x) => {
      const isNewest = !newest.has(x.drive_file_id);
      newest.add(x.drive_file_id);
      const ok = x.status === "imported";
      const summary = ok
        ? (byId[x.event_id] ? eventLabel(byId[x.event_id]) + ". " : "") + x.rows_read + (x.rows_read === 1 ? " response: " : " responses: ") + x.families_added + " new, " + x.families_updated + " updated, " + x.families_unchanged + " unchanged families."
        : "Not loaded.";
      const again = el("button", { className: "quiet", type: "button", textContent: "Load again" });
      again.addEventListener("click", async () => {
        again.disabled = true;
        const { error } = await db.from("import_log").delete().eq("id", x.id);
        if (error) { notify("That didn't work. Try again."); again.disabled = false; return; }
        imports = imports.filter((y) => y.id !== x.id);
        renderImports();
        notify(x.file_name + " will be loaded again at the next hourly check.");
      });
      return el("article", { className: "eventrow" + (ok ? "" : " failed") },
        el("div", null, el("strong", { textContent: x.file_name }),
          el("small", { textContent: when.format(new Date(x.imported_at)) + ". " + summary }),
          x.message ? el("small", { className: "msg", textContent: x.message }) : ""),
        isNewest ? again : "");
    }));
  }

  function renderEvents() {
    renderImports();
    const formLink = new URL("index.html", location.href).href;
    if (!events.length) {
      $("eventList").replaceChildren(el("div", { className: "empty", textContent: "No events yet. Create your first event above." }));
      return;
    }
    $("eventList").replaceChildren(...events.map((e) => {
      const n = regs.filter((r) => r.event_id === e.id).length;
      const toggle = el("button", { className: "add", type: "button", textContent: e.registration_open ? "Close registration" : "Open registration" });
      toggle.addEventListener("click", async () => {
        const { error } = await db.from("events").update({ registration_open: !e.registration_open }).eq("id", e.id);
        if (error) { notify("The event wasn't updated. Try again."); return; }
        e.registration_open = !e.registration_open;
        renderEvents();
      });
      const eventLink = formLink + "?event=" + e.id;
      const copy = el("button", { className: "quiet", type: "button", textContent: "Copy form link" });
      copy.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(eventLink); copy.textContent = "Link copied"; }
        catch (_) { notify("Form link: " + eventLink); }
      });
      const del = confirmButton("Delete", n ? "Also deletes " + n + " registrations. Select again" : "Select again to delete", async () => {
        const { error } = await db.from("events").delete().eq("id", e.id);
        if (error) { notify("The event wasn't deleted. Try again."); del.disabled = false; return; }
        await refresh();
      });
      return el("article", { className: "eventrow" },
        el("div", null, el("strong", { textContent: e.title }),
          el("small", { textContent: fmtDate(e.event_date) + (e.location ? ", " + e.location : "") + ". " + (e.registration_open ? "Open" : "Closed") + ", " + n + (n === 1 ? " family" : " families") })),
        el("div", null, copy, toggle, del));
    }));
  }

  // ---- Wiring --------------------------------------------------------------
  document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => {
    document.querySelectorAll(".tabs button").forEach((x) => x.setAttribute("aria-selected", x === b));
    ["reports", "checkin", "events"].forEach((t) => { $("tab-" + t).hidden = t !== b.dataset.tab; });
    if (b.dataset.tab === "reports") renderReports();
  }));
  document.querySelectorAll("[data-basis]").forEach((b) => b.addEventListener("click", () => {
    basis = b.dataset.basis;
    document.querySelectorAll("[data-basis]").forEach((x) => x.setAttribute("aria-pressed", x === b));
    renderReports();
  }));
  $("rEvent").addEventListener("change", renderReports);
  $("cEvent").addEventListener("change", renderCheckin);
  $("cSearch").addEventListener("input", renderCheckin);
  $("csv").addEventListener("click", exportCsv);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderReports);

  $("newEvent").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const { error } = await db.from("events").insert({
      title: $("eTitle").value.trim(),
      event_date: $("eDate").value,
      location: $("eLoc").value.trim() || null
    });
    if (error) { notify("The event wasn't created. Check the name and date and try again."); return; }
    $("newEvent").reset();
    await refresh();
  });

  async function enter() {
    const { data, error } = await db.rpc("is_admin");
    if (error || !data) {
      await db.auth.signOut();
      $("login").hidden = false;
      $("app").hidden = true;
      $("loginErr").textContent = error ? "Sign-in couldn't be checked. Try again." : "This account doesn't have admin access.";
      return;
    }
    $("login").hidden = true;
    $("app").hidden = false;
    await refresh();
  }

  $("login").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("loginErr").textContent = "";
    $("loginBtn").disabled = true;
    const { error } = await db.auth.signInWithPassword({ email: $("loginEmail").value.trim(), password: $("loginPass").value });
    $("loginBtn").disabled = false;
    if (error) { $("loginErr").textContent = "That email or password is incorrect."; return; }
    await enter();
  });

  $("signout").addEventListener("click", async () => {
    await db.auth.signOut();
    location.reload();
  });

  db.auth.getSession().then(({ data }) => {
    if (data.session) enter(); else $("login").hidden = false;
  });
})();
