(function () {
  const cfg = window.OAF_CONFIG;
  const $ = (id) => document.getElementById(id);
  const MAX_PEOPLE = 20;
  const db = supabase.createClient(cfg.supabaseUrl, cfg.supabasePublishableKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const org = cfg.organisationName || "Odia Association of Finland";
  $("org").textContent = org;
  $("orgInline").textContent = org;
  document.title = org + " event registration";
  if (cfg.contactEmail) {
    $("contactLine").textContent = " To change or remove your details, write to " + cfg.contactEmail + ".";
  }

  const messages = {
    already_registered: "This email address is already registered for this event. To change your registration, contact the organisers.",
    event_closed: "Registration for this event has closed. Choose another event.",
    consent_required: "Tick the box to agree to storing these details.",
    invalid_details: "Some details couldn't be saved. Check each person's name, gender and age, and the email address.",
    invalid_people: "Add between 1 and " + MAX_PEOPLE + " people."
  };

  function showBanner(text) {
    const n = $("notice");
    n.textContent = text;
    n.hidden = !text;
  }

  function setErr(el, text) {
    if (el) el.textContent = text || "";
    const input = el && el.parentElement.querySelector("input,select");
    if (input) input.setAttribute("aria-invalid", text ? "true" : "false");
  }
  const errFor = (name) => document.querySelector('.err[data-for="' + name + '"]');

  function personRows() {
    return Array.from($("people").children);
  }

  function refresh() {
    const rows = personRows();
    rows.forEach((row, i) => {
      row.querySelector("h3").textContent = i === 0 ? "You" : "Person " + (i + 1);
      row.querySelector(".remove").hidden = rows.length === 1;
    });
    $("add").hidden = rows.length >= MAX_PEOPLE;

    let adults = 0, kids = 0;
    rows.forEach((row) => {
      const v = row.querySelector(".p-age").value;
      if (v === "") return;
      Number(v) < 18 ? kids++ : adults++;
    });
    const total = rows.length;
    let line = total + (total === 1 ? " person" : " people");
    if (adults + kids > 0) {
      line += ": " + adults + (adults === 1 ? " adult" : " adults") + ", " + kids + (kids === 1 ? " child" : " children");
    }
    $("tally").textContent = line;
  }

  function addPerson(focus) {
    const node = $("personTpl").content.firstElementChild.cloneNode(true);
    node.querySelector(".remove").addEventListener("click", () => {
      const next = node.nextElementSibling || node.previousElementSibling;
      node.remove();
      refresh();
      if (next) next.querySelector(".p-name").focus();
    });
    node.querySelector(".p-age").addEventListener("input", refresh);
    $("people").appendChild(node);
    refresh();
    if (focus) node.querySelector(".p-name").focus();
  }

  function validate() {
    let first = null;
    const fail = (el, msgEl, msg) => {
      setErr(msgEl, msg);
      if (msg && !first) first = el;
    };

    fail($("event"), errFor("event"), $("event").value ? "" : "Choose an event.");
    const email = $("email").value.trim();
    fail($("email"), errFor("email"),
      /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? "" : "Enter an email address like name@example.com.");

    personRows().forEach((row) => {
      const name = row.querySelector(".p-name");
      const gender = row.querySelector(".p-gender");
      const age = row.querySelector(".p-age");
      fail(name, name.parentElement.querySelector(".err"), name.value.trim() ? "" : "Enter a name.");
      fail(gender, gender.parentElement.querySelector(".err"), gender.value ? "" : "Choose an option.");
      const ageOk = /^\d{1,3}$/.test(age.value) && Number(age.value) <= 120;
      fail(age, age.parentElement.querySelector(".err"), ageOk ? "" : "Enter an age from 0 to 120.");
    });

    fail($("consent"), errFor("consent"), $("consent").checked ? "" : "Tick the box to continue.");
    if (first) first.focus();
    return !first;
  }

  function errorMessage(error) {
    const code = error && error.message;
    return messages[code] || "Your registration wasn't saved because the connection failed. Check your internet connection and select Register family again.";
  }

  function resetForm() {
    $("form").reset();
    $("people").replaceChildren();
    addPerson(false);
    showBanner("");
  }

  async function loadEvents() {
    const { data, error } = await db.rpc("open_events");
    if (error) {
      showBanner("The registration form couldn't load. Refresh the page to try again.");
      return;
    }

    const preselect = new URLSearchParams(location.search).get("event");
    const events = preselect ? data.filter((e) => e.id === preselect) : data;

    if (!events.length) {
      showBanner("Registration isn't open for any events right now. Check back closer to the next event.");
      return;
    }
    const sel = $("event");
    sel.replaceChildren();
    const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeZone: "UTC" });
    if (!preselect && events.length > 1) sel.add(new Option("Choose an event", ""));
    events.forEach((e) => {
      const when = fmt.format(new Date(e.event_date + "T00:00:00Z"));
      sel.add(new Option(e.title + ", " + when + (e.location ? ", " + e.location : ""), e.id));
    });
    if (preselect) sel.style.display = "none";
    $("form").hidden = false;
  }

  $("add").addEventListener("click", () => addPerson(true));

  // Clear a field's error as soon as the person changes it.
  ["input", "change"].forEach((type) => $("form").addEventListener(type, (e) => {
    const err = e.target.closest("label") && e.target.closest("label").querySelector(".err");
    if (err) setErr(err, "");
    if (e.target.id === "consent") errFor("consent").textContent = "";
  }));

  $("again").addEventListener("click", () => {
    $("done").hidden = true;
    $("form").hidden = false;
    resetForm();
    loadEvents();
    window.scrollTo(0, 0);
  });

  $("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showBanner("");
    if ($("website").value) return; // spam bot
    if (!validate()) return;

    const people = personRows().map((row) => ({
      full_name: row.querySelector(".p-name").value.trim(),
      gender: row.querySelector(".p-gender").value,
      age: Number(row.querySelector(".p-age").value)
    }));

    const btn = $("submit");
    btn.disabled = true;
    btn.textContent = "Registering…";
    const { error } = await db.rpc("register_family", {
      p_event_id: $("event").value,
      p_email: $("email").value.trim(),
      p_phone: $("phone").value.trim(),
      p_consent: $("consent").checked,
      p_people: people
    });
    btn.disabled = false;
    btn.textContent = "Register family";

    if (error) {
      showBanner(errorMessage(error));
      window.scrollTo({ top: 0 });
      return;
    }
    const eventName = $("event").selectedOptions[0].textContent;
    $("doneText").textContent = people.length + (people.length === 1 ? " person is" : " people are") + " registered for " + eventName + ".";
    $("form").hidden = true;
    $("done").hidden = false;
    $("done").focus();
  });

  addPerson(false);
  loadEvents();
})();
