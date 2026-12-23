// Browser code for the Week, Meals, and Requests tabs and the Space preset picker. It is inserted into the app script
// in ui.ts, inside the same closure, so it uses the helpers defined there (h, api, guard, toast, view, tab, ...).
// All text goes through h(), which uses textContent, so stored data can never inject HTML.
export const HOUSEHOLD_JS = String.raw`
  // ---------------- Household: week, meals, requests ----------------
  const SPACE_TABS = ["lists", "planners", "trackers", "polls", "meals", "requests"];
  const BLOCK_KINDS = { unavailable: "Unavailable", in_office: "In office", away: "Away", busy: "Busy" };
  const REQUEST_KINDS = { general: "General", coverage: "Coverage", date_block: "Hold a date" };
  const MEAL_SLOTS = ["breakfast", "lunch", "dinner", "snack"];
  const ME_KEY = "botsync.me";
  let membersCache = null;
  let weekFrom = null;
  let mealsFrom = null;
  let findDays = 14;
  let findMembers = null;
  let findAll = false;
  let editingMealId = null;

  const timeZone = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { return ""; }
  })();

  async function loadMembers() {
    if (!membersCache) {
      const data = await api("GET", "/api/members");
      membersCache = (data.members || []).filter((m) => !m.revoked);
    }
    return membersCache;
  }
  function memberName(id) {
    if (id === "both") return "Joint";
    if (!id || id === "tbd") return "No owner yet";
    const m = (membersCache || []).find((x) => x.id === id);
    return m ? m.display_name : id;
  }
  // Remembers, on this device only, which member the person using it is.
  function savedMe() {
    let id = null;
    try { id = localStorage.getItem(ME_KEY); } catch { /* storage blocked */ }
    return (membersCache || []).some((m) => m.id === id) ? id : "";
  }
  function meSelect(onchange) {
    const sel = h("select", { "aria-label": "I am", onchange: () => {
      try { localStorage.setItem(ME_KEY, sel.value); } catch { /* storage blocked */ }
      onchange();
    } }, h("option", { value: "" }, "I am…"), (membersCache || []).map((m) => h("option", { value: m.id }, m.display_name)));
    sel.value = savedMe();
    return h("div", { class: "me-select" }, sel);
  }
  function ownerSelect(value, label) {
    const known = (membersCache || []).map((m) => m.id);
    const sel = h("select", { "aria-label": label || "Whose plan" },
      h("option", { value: "" }, "No owner yet"),
      h("option", { value: "both" }, "Joint"),
      (membersCache || []).map((m) => h("option", { value: m.id }, m.display_name)),
      value && value !== "both" && value !== "tbd" && !known.includes(value) ? h("option", { value }, value) : null);
    sel.value = value && value !== "tbd" ? value : "";
    return sel;
  }

  const pad2 = (n) => String(n).padStart(2, "0");
  function shiftDate(date, days) {
    const d = new Date(date + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }
  function dayLabel(date) {
    return new Date(date + "T12:00:00Z").toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  }
  function timeLabel(iso) {
    return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  function rangeLabel(startsAt, endsAt) {
    if (!startsAt) return "";
    if (!endsAt) return fmt(startsAt);
    const sameDay = new Date(startsAt).toDateString() === new Date(endsAt).toDateString();
    return fmt(startsAt) + " – " + (sameDay ? timeLabel(endsAt) : fmt(endsAt));
  }
  function daySelect(from, days, selected) {
    const sel = h("select", { "aria-label": "Day" }, Array.from({ length: days }, (_, i) => {
      const d = shiftDate(from, i);
      return h("option", { value: d }, dayLabel(d));
    }));
    const today = todayIsoDate();
    sel.value = selected || (today >= from && today < shiftDate(from, days) ? today : from);
    return sel;
  }
  function pager(from, setFrom, rerender) {
    const go = (d) => guard(async () => { setFrom(d); await rerender(); });
    return h("div", { class: "row pager" },
      h("button", { type: "button", class: "btn", "aria-label": "Previous week", onclick: go(shiftDate(from, -7)) }, "‹"),
      h("strong", { class: "pager-range" }, dayLabel(from) + " – " + dayLabel(shiftDate(from, 6))),
      h("button", { type: "button", class: "btn", "aria-label": "Next week", onclick: go(shiftDate(from, 7)) }, "›"),
      from !== todayIsoDate() ? h("button", { type: "button", class: "link", onclick: go(todayIsoDate()) }, "Today") : null);
  }
  const splitLines = (text) => text.split(/[\n,]/).map((s) => s.trim()).filter((s) => s.length > 0);

  function conflictText(c) {
    return "⚠ " + (c.certainty === "possible" ? "May clash with " : "Clashes with ") + c.title + " (" + rangeLabel(c.starts_at, c.ends_at) + ")";
  }

  // One-line "add a plan" form: title, day, time, owner. Everything else can be edited later.
  function quickPlanForm(from, onDone, preset) {
    const title = h("input", { placeholder: "Add a plan", maxlength: 200, required: true, "aria-label": "Plan title" });
    const date = h("input", { type: "date", required: true, "aria-label": "Date" });
    const time = h("input", { type: "time", required: true, "aria-label": "Start time" });
    const today = todayIsoDate();
    date.value = (preset && preset.date) || (from > today ? from : today);
    time.value = (preset && preset.time) || "18:00";
    const owner = ownerSelect(preset && preset.owner !== undefined ? preset.owner : savedMe());
    const el = h("form", { class: "card quick-add", onsubmit: guard(async (e) => {
      e.preventDefault();
      if (!title.value.trim()) return;
      const res = await api("POST", "/api/planners", {
        title: title.value.trim(),
        starts_at: fromLocalInput(date.value + "T" + time.value),
        owner: owner.value || undefined,
        status: "confirmed",
        space_id: createSpaceId(),
      });
      const clashes = (res.planner && res.planner.conflicts) || [];
      toast(clashes.length ? conflictText(clashes[0]) : "Added " + title.value.trim());
      await onDone();
    }) },
      h("div", { class: "quick-title" }, title),
      h("div", { class: "quick-fields" }, date, time, owner),
      h("button", { class: "btn primary", type: "submit" }, "Add"));
    return { el, focus: () => title.focus() };
  }

  function requestCard(r, rerender) {
    const me = savedMe();
    const open = r.status === "open";
    const answer = (decision) => guard(async () => {
      const res = await api("POST", "/api/requests/" + r.id + "/respond", { decision, member_id: me || undefined });
      toast(decision === "accepted" ? "Accepted" : res.request.status === "open" ? "Passed. Still open for others" : "Declined");
      refreshRequestsBadge();
      await rerender();
    });
    const mine = me && r.from_member === me;
    const canAnswer = open && !mine && (!me || !r.to_member || r.to_member === me) && !(me && r.declined_by.includes(me));
    return h("div", { class: "card request" },
      h("div", { class: "row" },
        h("strong", { class: "grow" }, r.title),
        r.kind !== "general" ? h("span", { class: "pill cat" }, REQUEST_KINDS[r.kind] || r.kind) : null,
        h("span", { class: "pill" + (r.status === "accepted" ? " confirmed" : r.status === "declined" ? " cancelled" : "") }, r.status)),
      h("div", { class: "muted" },
        [memberName(r.from_member || r.created_by) + " → " + (r.to_member ? memberName(r.to_member) : "anyone"), rangeLabel(r.starts_at, r.ends_at)].filter(Boolean).join(" · ")),
      r.notes ? h("p", { class: "item-notes" }, r.notes) : null,
      r.response_note ? h("p", { class: "item-notes" }, "Reply: " + r.response_note) : null,
      open ? h("div", { class: "row", style: "margin-top:8px" },
        canAnswer ? h("button", { type: "button", class: "btn primary", onclick: answer("accepted") }, "Accept") : null,
        canAnswer ? h("button", { type: "button", class: "btn", onclick: answer("declined") }, r.to_member ? "Decline" : "Pass") : null,
        !me || mine ? h("button", { type: "button", class: "link", onclick: guard(async () => {
          await api("DELETE", "/api/requests/" + r.id);
          refreshRequestsBadge();
          await rerender();
        }) }, "Withdraw") : null) : null);
  }

  function setRequestsBadge(n) {
    const badge = document.getElementById("requests-badge");
    if (!badge) return;
    badge.textContent = n > 99 ? "99+" : String(n);
    badge.hidden = !n;
    if (badge.parentElement) badge.parentElement.setAttribute("aria-label", n ? "Requests, " + n + " open" : "Requests");
  }
  async function refreshRequestsBadge() {
    try { setRequestsBadge((await api("GET", "/api/requests?status=open")).open_count); } catch { /* informational only */ }
  }

  // ---- This week, together ----
  const SLOT_LABELS = { busy: "Busy", free: "Free", not_listed: "Not listed", joint: "Joint" };
  // Entries that span several days say how they relate to this one instead of repeating their start time.
  function itemTime(i, date) {
    const local = (iso) => toLocalInput(iso).slice(0, 10);
    if (local(i.starts_at) === date) return timeLabel(i.starts_at);
    return i.ends_at && local(i.ends_at) === date ? "Until " + timeLabel(i.ends_at) : "All day";
  }
  function slotCell(label, slot, clashIds, date) {
    const clash = slot.items.some((i) => i.id && clashIds.has(i.id));
    return h("div", { class: "slot " + slot.status + (clash ? " clash" : "") },
      h("span", { class: "slot-head" }, label + " · " + (clash ? "⚠ " : "") + SLOT_LABELS[slot.status]),
      slot.items.map((i) => h("span", { class: "slot-item" }, itemTime(i, date) + " " + i.title)));
  }

  function clashSide(e, rerender) {
    const row = h("div", { class: "clash-side" },
      h("span", { class: "grow" }, h("strong", {}, e.title), h("span", { class: "muted" }, " " + memberName(e.owner) + " · " + rangeLabel(e.starts_at, e.ends_at))));
    if (e.source === "planner" && e.id) {
      const sel = ownerSelect(e.owner, "Who is " + e.title + " for");
      sel.addEventListener("change", guard(async () => {
        await api("PATCH", "/api/planners/" + e.id, { owner: sel.value || null });
        await rerender();
      }));
      row.append(h("div", { class: "clash-owner" }, sel));
    }
    return row;
  }

  async function renderWeek(quickPreset) {
    if (!weekFrom) weekFrom = todayIsoDate();
    const from = weekFrom;
    const query = "?from=" + from + "&days=7" + (timeZone ? "&tz=" + encodeURIComponent(timeZone) : "");
    const [data] = await Promise.all([api("GET", "/api/week" + query), loadMembers()]);
    if (tab !== "week" || weekFrom !== from) return;
    const rerender = () => renderWeek();
    const clashIds = new Set(data.conflicts.flatMap((c) => [c.a.id, c.b.id]).filter(Boolean));
    setRequestsBadge(data.counters.open_requests);
    const tile = (n, label, onclick) => h("button", { type: "button", class: "tile" + (label === "Clashes" && n ? " alert" : ""), onclick },
      h("span", { class: "tile-n" }, String(n)), h("span", { class: "tile-label" }, label));
    const jump = (id) => () => { const el = document.getElementById(id); if (el) el.scrollIntoView({ behavior: "smooth", block: "center" }); };

    const quick = quickPlanForm(from, rerender, quickPreset);
    const nodes = [
      h("div", { class: "row week-head" }, h("h2", { class: "grow" }, "This week, together"), meSelect(rerender)),
      pager(from, (d) => { weekFrom = d; }, rerender),
      h("div", { class: "tiles" },
        tile(data.counters.upcoming, "Upcoming", jump("week-days")),
        tile(data.counters.trips, "Trips", () => show("planners")),
        tile(data.counters.clashes, "Clashes", jump("week-clashes")),
        tile(data.counters.open_requests, "Open requests", () => show("requests"))),
      quick.el,
    ];
    if (data.conflicts.length) {
      nodes.push(h("div", { class: "card clash-card", id: "week-clashes" },
        h("h2", {}, "⚠ Clashes"),
        data.conflicts.map((c) => h("div", { class: "clash-row" },
          h("span", { class: "pill overdue" }, c.certainty === "possible" ? "Possible: needs an owner" : "Double-booked"),
          clashSide(c.a, rerender), clashSide(c.b, rerender)))));
    }
    for (const r of data.open_requests.slice(0, 3)) nodes.push(requestCard(r, rerender));

    const grid = h("div", { id: "week-days" });
    for (const day of data.days) {
      const joint = day.members.some((m) => m.day.status === "joint" || m.eve.status === "joint");
      const meals = data.meals.filter((m) => m.date === day.date);
      grid.append(h("section", { class: "card day" + (joint ? " joint" : "") + (day.date === todayIsoDate() ? " today" : ""), "aria-label": dayLabel(day.date) },
        h("div", { class: "row day-head" },
          h("strong", { class: "grow" }, dayLabel(day.date)),
          joint ? h("span", { class: "pill confirmed" }, "Joint plans") : null,
          h("button", { type: "button", class: "link", "aria-label": "Add a plan on " + dayLabel(day.date), onclick: () => renderWeek({ date: day.date }) }, "+ Plan")),
        day.members.map((m) => h("div", { class: "member-row" },
          h("span", { class: "member-name" }, memberName(m.member_id)),
          slotCell("Day", m.day, clashIds, day.date),
          slotCell("Eve", m.eve, clashIds, day.date),
          m.other.length ? h("span", { class: "muted other" }, "Also: " + m.other.map((i) => itemTime(i, day.date) + " " + i.title).join(", ")) : null)),
        day.unowned.map((e) => h("div", { class: "unowned" }, clashSide(e, rerender))),
        meals.length ? h("div", { class: "muted day-meals" }, "🍽 " + meals.map((m) => m.title + (m.slot === "dinner" ? "" : " (" + m.slot + ")")).join(", ")) : null));
    }
    nodes.push(grid);
    if (!data.members.length) grid.prepend(h("p", { class: "muted" }, "No members take part in planning yet. Pair a member in Bot Setup."));

    const findBox = h("div", { class: "card", id: "find-time" });
    nodes.push(findBox);
    view.replaceChildren(...nodes);
    if (quickPreset) { quick.el.scrollIntoView({ block: "center" }); quick.focus(); }
    await renderFindTime(findBox, data.members.map((m) => m.id));
  }

  async function renderFindTime(box, everyone) {
    const chosen = (findMembers || everyone).filter((id) => everyone.includes(id));
    const redraw = guard(() => renderFindTime(box, everyone));
    const daysSel = h("select", { "aria-label": "How far ahead", onchange: () => { findDays = Number(daysSel.value); redraw(); } },
      [7, 14, 31].map((n) => h("option", { value: n }, "Next " + n + " days")));
    daysSel.value = String(findDays);
    const head = [
      h("div", { class: "row" }, h("h2", { class: "grow" }, "Find a time"), h("div", { class: "me-select" }, daysSel)),
      h("div", { class: "filter-bar", role: "group", "aria-label": "Who needs to be free" }, everyone.map((id) => h("button", {
        type: "button", class: "filter-pill", "aria-pressed": String(chosen.includes(id)),
        onclick: () => {
          const next = chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id];
          if (next.length) { findMembers = next; redraw(); }
        },
      }, memberName(id)))),
    ];
    if (!chosen.length) { box.replaceChildren(...head); return; }
    const data = await api("GET", "/api/availability?days=" + findDays + "&members=" + chosen.map(encodeURIComponent).join(",") + (timeZone ? "&tz=" + encodeURIComponent(timeZone) : ""));
    const hours = { day: "Day (8 AM–5 PM)", eve: "Eve (5–10 PM)" };
    const rows = data.free_slots.slice(0, findAll ? undefined : 8).map((s) => h("div", { class: "free-row" },
      h("div", { class: "grow" },
        h("strong", {}, dayLabel(s.date)), " " + hours[s.part],
        s.confirmed ? null : h("div", { class: "muted" }, "Nothing listed for " + s.not_listed.map(memberName).join(", ") + ". Check with them first"),
        s.unowned.length ? h("div", { class: "muted" }, "No owner yet: " + s.unowned.join(", ")) : null),
      h("button", { type: "button", class: "btn", onclick: guard(() => renderWeek({ date: s.date, time: s.part === "day" ? "09:00" : "18:00", owner: chosen.length > 1 ? "both" : chosen[0] })) }, "Plan this")));
    if (data.free_slots.length > rows.length) {
      rows.push(h("button", { type: "button", class: "link", onclick: () => { findAll = true; redraw(); } }, "Show all " + data.free_slots.length));
    }
    box.replaceChildren(...head, ...(rows.length ? rows : [h("p", { class: "muted" }, "Nobody is free at the same time in this range.")]));
  }

  // ---- Meals ----
  async function renderMeals() {
    if (!mealsFrom) mealsFrom = todayIsoDate();
    const from = mealsFrom;
    const [plan, reqs, favs] = await Promise.all([
      api("GET", "/api/meals?days=7&from=" + from + spaceQuery("&")),
      api("GET", "/api/meals/requests" + spaceQuery("?")),
      api("GET", "/api/meals/favourites" + spaceQuery("?")),
      loadMembers(),
    ]);
    if (tab !== "meals" || mealsFrom !== from) return;
    const rerender = () => renderMeals();
    const reportList = (r) => toast(r.added.length ? "Added " + r.added.length + " to " + r.list_name : "Everything is already on " + r.list_name);

    const title = h("input", { placeholder: "Add a meal", maxlength: 200, required: true, list: "fav-meals", "aria-label": "Meal" });
    const day = daySelect(from, 7);
    const slot = h("select", { "aria-label": "Meal of the day" }, MEAL_SLOTS.map((s) => h("option", { value: s }, s)));
    slot.value = "dinner";
    const addForm = h("form", { class: "card quick-add", onsubmit: guard(async (e) => {
      e.preventDefault();
      const name = title.value.trim();
      if (!name) return;
      const space = createSpaceId();
      const fav = favs.favourites.find((f) => f.space_id === space && f.title.toLowerCase() === name.toLowerCase());
      await api("POST", "/api/meals", fav ? { favourite_id: fav.id, date: day.value, slot: slot.value, space_id: space } : { title: name, date: day.value, slot: slot.value, space_id: space });
      await rerender();
    }) },
      h("datalist", { id: "fav-meals" }, favs.favourites.map((f) => h("option", { value: f.title }))),
      h("div", { class: "quick-title" }, title), h("div", { class: "quick-fields" }, day, slot), h("button", { class: "btn primary", type: "submit" }, "Add"));

    const mealRow = (m) => {
      if (editingMealId === m.id) {
        const name = h("input", { maxlength: 200, required: true, "aria-label": "Meal" });
        name.value = m.title;
        const ing = h("textarea", { "aria-label": "Ingredients", placeholder: "One per line" });
        ing.value = m.ingredients.join("\n");
        const who = ownerSelect(m.assigned_to, "Who is cooking");
        const when = h("input", { type: "date", required: true, "aria-label": "Date" });
        when.value = m.date;
        return h("form", { class: "item-edit-form", onsubmit: guard(async (e) => {
          e.preventDefault();
          await api("PATCH", "/api/meals/" + m.id, { title: name.value.trim(), date: when.value, ingredients: splitLines(ing.value), assigned_to: who.value || null });
          editingMealId = null;
          await rerender();
        }) },
          name,
          h("div", { class: "grid" }, h("label", { class: "field" }, "Date", when), h("label", { class: "field" }, "Cooking", who)),
          h("label", { class: "field" }, "Ingredients", ing),
          h("div", { class: "row" },
            h("button", { class: "btn primary", type: "submit" }, "Save"),
            h("button", { class: "btn", type: "button", onclick: () => { editingMealId = null; rerender(); } }, "Cancel")));
      }
      return h("div", { class: "row meal-row" },
        h("span", { class: "grow" }, m.title, m.slot === "dinner" ? null : h("span", { class: "muted" }, " " + m.slot), m.assigned_to ? h("span", { class: "muted" }, " · " + memberName(m.assigned_to)) : null),
        spaceBadge(m.space_id),
        m.ingredients.length ? h("button", { type: "button", class: "link", "aria-label": "Send " + m.title + " ingredients to the grocery list", onclick: guard(async () => reportList(await api("POST", "/api/meals/" + m.id + "/to-list", {}))) }, "🛒 " + m.ingredients.length) : null,
        h("button", { type: "button", class: "link", onclick: () => { editingMealId = m.id; rerender(); } }, "Edit"),
        h("button", { type: "button", class: "link danger", "aria-label": "Remove " + m.title, onclick: guard(async () => { await api("DELETE", "/api/meals/" + m.id); await rerender(); }) }, "✕"));
    };
    const days = Array.from({ length: 7 }, (_, i) => shiftDate(from, i)).map((d) => {
      const meals = plan.meals.filter((m) => m.date === d);
      return h("div", { class: "meal-day" }, h("strong", {}, dayLabel(d)), meals.length ? meals.map(mealRow) : h("span", { class: "muted" }, " Nothing planned"));
    });

    const reqTitle = h("input", { placeholder: "Request a meal", maxlength: 200, required: true, "aria-label": "Request a meal" });
    const planner = (id, kind, label) => {
      const sel = daySelect(from, 7);
      return h("div", { class: "row plan-it" }, sel, h("button", { type: "button", class: "btn", onclick: guard(async () => {
        await api("POST", "/api/meals/" + kind + "/" + id + "/schedule", { date: sel.value });
        toast("Added to " + dayLabel(sel.value));
        await rerender();
      }) }, label));
    };
    const requests = h("div", { class: "card" }, h("h2", {}, "Requests"),
      reqs.requests.map((r) => h("div", { class: "meal-item" },
        h("span", { class: "grow" }, r.title, h("span", { class: "muted" }, " · " + memberName(r.requested_by))),
        planner(r.id, "requests", "Plan it"),
        h("button", { type: "button", class: "link", onclick: guard(async () => { await api("PATCH", "/api/meals/requests/" + r.id, { status: "dismissed" }); await rerender(); }) }, "Dismiss"))),
      h("form", { class: "row", style: "margin-top:8px", onsubmit: guard(async (e) => {
        e.preventDefault();
        if (!reqTitle.value.trim()) return;
        await api("POST", "/api/meals/requests", { title: reqTitle.value.trim(), requested_by: savedMe() || undefined, space_id: createSpaceId() });
        await rerender();
      }) }, h("div", { class: "grow" }, reqTitle), h("button", { class: "btn", type: "submit" }, "Request")));

    const favTitle = h("input", { placeholder: "New favourite", maxlength: 200, required: true, "aria-label": "New favourite" });
    const favIng = h("input", { placeholder: "Ingredients, separated by commas", "aria-label": "Ingredients" });
    const favourites = h("div", { class: "card" }, h("h2", {}, "Favourites"),
      favs.favourites.map((f) => h("div", { class: "meal-item" },
        h("span", { class: "grow" }, f.title, h("span", { class: "muted" }, f.last_made_at ? " · last made " + dayLabel(f.last_made_at) : " · not made yet")),
        planner(f.id, "favourites", "Add to this week"),
        h("button", { type: "button", class: "link danger", "aria-label": "Delete favourite " + f.title, onclick: guard(async () => {
          if (!confirm('Delete favourite "' + f.title + '"?')) return;
          await api("DELETE", "/api/meals/favourites/" + f.id);
          await rerender();
        }) }, "✕"))),
      h("form", { class: "row", style: "margin-top:8px", onsubmit: guard(async (e) => {
        e.preventDefault();
        if (!favTitle.value.trim()) return;
        await api("POST", "/api/meals/favourites", { title: favTitle.value.trim(), ingredients: splitLines(favIng.value), space_id: createSpaceId() });
        await rerender();
      }) }, h("div", { class: "grow" }, favTitle), h("div", { class: "grow" }, favIng), h("button", { class: "btn", type: "submit" }, "Save")));

    view.replaceChildren(
      pager(from, (d) => { mealsFrom = d; }, rerender),
      addForm,
      h("div", { class: "card" },
        h("div", { class: "row" }, h("h2", { class: "grow" }, "This week's meals"),
          plan.meals.some((m) => m.space_id === createSpaceId() && m.ingredients.length)
            ? h("button", { type: "button", class: "btn", onclick: guard(async () => reportList(await api("POST", "/api/meals/to-list", { from, days: 7, space_id: createSpaceId() }))) }, "🛒 Send week to grocery list")
            : null),
        days),
      requests,
      favourites);
  }

  // ---- Requests and time off ----
  async function renderRequests() {
    const [data, blockData] = await Promise.all([
      api("GET", "/api/requests?status=all" + spaceQuery("&")),
      api("GET", "/api/availability-blocks" + spaceQuery("?")),
      loadMembers(),
    ]);
    if (tab !== "requests") return;
    const rerender = () => renderRequests();
    const me = savedMe();
    const memberOptions = () => membersCache.map((m) => h("option", { value: m.id }, m.display_name));

    const title = h("input", { placeholder: "Can you take Tuesday pickup?", maxlength: 200, required: true, "aria-label": "Request" });
    const to = h("select", { "aria-label": "Who to ask" }, h("option", { value: "" }, "Anyone"), membersCache.filter((m) => m.id !== me).map((m) => h("option", { value: m.id }, m.display_name)));
    const kind = h("select", { "aria-label": "Kind of request" }, Object.entries(REQUEST_KINDS).map(([k, v]) => h("option", { value: k }, v)));
    const starts = h("input", { type: "datetime-local" });
    const ends = h("input", { type: "datetime-local" });
    const askForm = h("form", { class: "card", onsubmit: guard(async (e) => {
      e.preventDefault();
      if (!title.value.trim()) return;
      const res = await api("POST", "/api/requests", {
        title: title.value.trim(),
        kind: kind.value,
        from_member: me || undefined,
        to_member: to.value || undefined,
        starts_at: fromLocalInput(starts.value),
        ends_at: fromLocalInput(ends.value),
        space_id: createSpaceId(),
      });
      toast(res.notified.length ? "Asked, and notified " + res.notified.map(memberName).join(", ") : "Asked");
      refreshRequestsBadge();
      await rerender();
    }) },
      h("div", { class: "row" }, h("h2", { class: "grow" }, "Ask for help"), meSelect(rerender)),
      h("div", { style: "margin-top:8px" }, title),
      h("div", { class: "grid", style: "margin-top:8px" },
        h("label", { class: "field" }, "Ask", to), h("label", { class: "field" }, "Kind", kind),
        h("label", { class: "field" }, "From (optional)", starts), h("label", { class: "field" }, "Until (optional)", ends)),
      h("div", { class: "row", style: "margin-top:8px" }, h("button", { class: "btn primary", type: "submit" }, "Ask")));

    const who = h("select", { "aria-label": "Who", required: true }, h("option", { value: "" }, "Choose…"), memberOptions());
    who.value = me;
    const blockKind = h("select", { "aria-label": "Kind of block" }, Object.entries(BLOCK_KINDS).map(([k, v]) => h("option", { value: k }, v)));
    const label = h("input", { placeholder: "Label (optional)", maxlength: 120, "aria-label": "Label" });
    const first = h("input", { type: "date", required: true });
    const last = h("input", { type: "date" });
    const today = todayIsoDate();
    first.value = today;
    const blockForm = h("form", { onsubmit: guard(async (e) => {
      e.preventDefault();
      const end = last.value || first.value;
      await api("POST", "/api/availability-blocks", {
        member_id: who.value,
        kind: blockKind.value,
        label: label.value.trim() || undefined,
        starts_at: fromLocalInput(first.value + "T00:00"),
        ends_at: fromLocalInput(shiftDate(end, 1) + "T00:00"),
        space_id: createSpaceId(),
      });
      await rerender();
    }) },
      h("div", { class: "grid", style: "margin-top:8px" },
        h("label", { class: "field" }, "Who", who), h("label", { class: "field" }, "Kind", blockKind),
        h("label", { class: "field" }, "First day", first), h("label", { class: "field" }, "Last day", last)),
      h("div", { class: "row", style: "margin-top:8px" }, h("div", { class: "grow" }, label), h("button", { class: "btn", type: "submit" }, "Add block")));

    const open = data.requests.filter((r) => r.status === "open");
    const done = data.requests.filter((r) => r.status !== "open").slice(0, 20);
    view.replaceChildren(
      askForm,
      ...(open.length ? open.map((r) => requestCard(r, rerender)) : [h("p", { class: "muted" }, "No open requests.")]),
      h("div", { class: "card" }, h("h2", {}, "Availability blocks"),
        blockData.blocks.map((b) => h("div", { class: "row meal-row" },
          h("span", { class: "grow" }, h("strong", {}, memberName(b.member_id)), " " + b.label, h("span", { class: "muted" }, " " + rangeLabel(b.starts_at, b.ends_at))),
          spaceBadge(b.space_id),
          h("button", { type: "button", class: "link danger", "aria-label": "Remove block " + b.label, onclick: guard(async () => { await api("DELETE", "/api/availability-blocks/" + b.id); await rerender(); }) }, "✕"))),
        blockForm),
      ...(done.length ? [h("h2", { style: "margin:12px 0" }, "Answered"), ...done.map((r) => requestCard(r, rerender))] : []));
  }

  // ---- Space presets (shown in the New Space dialog) ----
  async function renderPresetPicker(box, onCreated) {
    const data = await api("GET", "/api/space-presets");
    const available = data.presets.filter((p) => !p.created);
    if (!available.length) return;
    const access = h("input", { type: "checkbox" });
    access.checked = true;
    box.replaceChildren(
      h("p", { class: "muted", style: "margin:0 0 6px" }, "Start from a preset"),
      h("div", { class: "preset-grid" }, available.map((p) => h("button", { type: "button", class: "btn preset", title: p.description, onclick: guard(async () => {
        const res = await api("POST", "/api/space-presets/" + p.id, { copy_household_access: access.checked });
        await onCreated(res.space);
      }) }, p.icon + " " + p.name))),
      h("label", { class: "scope-check", style: "margin:8px 0 12px" }, access, "Give bots the same access they have in Household"));
  }
`;

export const HOUSEHOLD_CSS = `
[hidden]{display:none!important}
.me-select{flex:0 0 auto}.me-select select{width:auto;padding:5px 8px;font-size:13px}
.week-head{margin-bottom:8px}.pager{margin-bottom:10px}.pager .btn{padding:6px 14px}.pager-range{min-width:0}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px}
button.tile{font:inherit;color:var(--fg);background:var(--card);border:1px solid var(--line);border-radius:12px;padding:8px 4px;display:flex;flex-direction:column;align-items:center;cursor:pointer;min-width:0}
.tile-n{font-size:20px;font-weight:700}.tile-label{font-size:11px;color:var(--muted);text-align:center}
.tile.alert{border-color:var(--danger)}.tile.alert .tile-n{color:var(--danger)}
form.quick-add{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.quick-title{flex:1 1 200px;min-width:0}.quick-fields{display:flex;flex-wrap:wrap;gap:6px;flex:1 1 280px;min-width:0}.quick-fields>*{flex:1 1 130px;width:auto;padding:8px 6px}
.card.day{padding:10px 12px}.card.day.today{border-color:var(--accent)}
.card.day.joint{border-left:4px solid var(--ok);background:color-mix(in srgb,var(--ok) 6%,var(--card))}
.member-row{display:grid;grid-template-columns:72px 1fr 1fr;gap:6px;padding:4px 0;align-items:start}
.member-name{font-size:13px;font-weight:600;overflow-wrap:anywhere;padding-top:4px}.member-row .other{grid-column:2/4}
.slot{border:1px solid var(--line);border-radius:8px;padding:4px 6px;font-size:12px;display:flex;flex-direction:column;gap:2px;min-width:0;background:var(--bg)}
.slot-head{font-weight:600;color:var(--muted)}.slot-item{overflow-wrap:anywhere}
.slot.free .slot-head{color:var(--ok)}.slot.busy .slot-head{color:var(--fg)}.slot.not_listed{border-style:dashed}
.slot.joint{border-color:var(--ok)}.slot.joint .slot-head{color:var(--ok)}.slot.clash{border-color:var(--danger)}.slot.clash .slot-head{color:var(--danger)}
.unowned{border-top:1px dashed var(--line);margin-top:4px;padding-top:4px}.day-meals{margin-top:6px}
.clash-card{border-color:var(--danger)}.clash-row{border-top:1px solid var(--line);padding:8px 0;margin-top:6px}
.clash-side{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:4px 0}.clash-owner select{width:auto;padding:4px 6px;font-size:12.5px}
.clash-text{color:var(--danger);font-size:12.5px;margin-top:4px}
.free-row{display:flex;align-items:center;gap:8px;border-top:1px solid var(--line);padding:8px 0;margin-top:4px}
.meal-day{border-top:1px solid var(--line);padding:8px 0;margin-top:6px}.meal-row{padding:3px 0}
.meal-item{display:flex;flex-wrap:wrap;gap:6px;align-items:center;border-top:1px solid var(--line);padding:8px 0;margin-top:6px}
.plan-it{flex-wrap:nowrap}.plan-it select{width:auto}
.preset-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px}.card.nested{margin-left:18px;border-left:3px solid var(--accent)}
`;
