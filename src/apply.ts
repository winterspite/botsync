// Applies structured *_update messages to the shared Lists / Planners / Trackers.
import type { MessageInput } from "./schemas";
import * as store from "./store";
import type { Actor } from "./store";

export interface ApplyResult {
  entity_type: string;
  entity_id: string | null;
}

export async function applyMessage(db: D1Database, actor: Actor, msg: MessageInput): Promise<ApplyResult | null> {
  if (msg.type === "list_update") {
    const p = msg.payload;
    switch (p.action) {
      case "create_list": {
        const l = await store.createList(db, actor, p.name as string);
        return { entity_type: "list", entity_id: l.id };
      }
      case "rename_list":
        await store.patchList(db, actor, p.list_id as string, { name: p.name as string }, p.expected_version);
        return { entity_type: "list", entity_id: p.list_id ?? null };
      case "archive_list":
        await store.patchList(db, actor, p.list_id as string, { archived: true }, p.expected_version);
        return { entity_type: "list", entity_id: p.list_id ?? null };
      case "add_item":
        await store.addItem(
          db,
          actor,
          p.list_id as string,
          {
            text: p.text as string,
            category: p.category,
            notes: p.notes,
            quantity: p.quantity,
            assignee: p.assignee,
            due_date: p.due_date,
            url: p.url,
          },
          p.expected_version,
        );
        return { entity_type: "list", entity_id: p.list_id ?? null };
      case "update_item":
        await store.patchItem(
          db,
          actor,
          p.list_id as string,
          p.item_id as string,
          {
            text: p.text,
            category: p.category,
            notes: p.notes,
            quantity: p.quantity,
            assignee: p.assignee,
            due_date: p.due_date,
            url: p.url,
          },
          p.expected_version,
        );
        return { entity_type: "list_item", entity_id: p.item_id ?? null };
      case "check_item":
      case "uncheck_item":
        await store.patchItem(db, actor, p.list_id as string, p.item_id as string, { checked: p.action === "check_item" }, p.expected_version);
        return { entity_type: "list_item", entity_id: p.item_id ?? null };
      case "delete_item":
        await store.deleteItem(db, actor, p.list_id as string, p.item_id as string, p.expected_version);
        return { entity_type: "list_item", entity_id: p.item_id ?? null };
    }
  }
  if (msg.type === "plan_update") {
    const p = msg.payload;
    const fields = {
      title: p.title,
      notes: p.notes,
      starts_at: p.starts_at,
      ends_at: p.ends_at,
      location: p.location,
      status: p.status,
    };
    if (p.action === "create") {
      const r = await store.createPlanner(db, actor, { ...fields, title: p.title as string });
      return { entity_type: "planner", entity_id: r.id };
    }
    if (p.action === "update") {
      await store.patchPlanner(db, actor, p.planner_id as string, fields, p.expected_version);
      return { entity_type: "planner", entity_id: p.planner_id ?? null };
    }
    await store.deletePlanner(db, actor, p.planner_id as string, p.expected_version);
    return { entity_type: "planner", entity_id: p.planner_id ?? null };
  }
  if (msg.type === "tracker_update") {
    const p = msg.payload;
    if (p.action === "create") {
      const r = await store.createTracker(db, actor, { name: p.name as string, unit: p.unit, target: p.target });
      return { entity_type: "tracker", entity_id: r.id };
    }
    if (p.action === "update") {
      await store.patchTracker(db, actor, p.tracker_id as string, { name: p.name, unit: p.unit, target: p.target }, p.expected_version);
      return { entity_type: "tracker", entity_id: p.tracker_id ?? null };
    }
    if (p.action === "record") {
      await store.addEntry(db, actor, p.tracker_id as string, { value: p.value as number, note: p.note }, p.expected_version);
      return { entity_type: "tracker", entity_id: p.tracker_id ?? null };
    }
    await store.deleteTracker(db, actor, p.tracker_id as string, p.expected_version);
    return { entity_type: "tracker", entity_id: p.tracker_id ?? null };
  }
  if (msg.type === "propose_event") {
    const p = msg.payload;
    if (p.planner_id) {
      // Attach the proposal to an existing plan by marking it proposed.
      await store.patchPlanner(db, actor, p.planner_id, { status: "proposed" });
      return { entity_type: "planner", entity_id: p.planner_id };
    }
    const r = await store.createPlanner(db, actor, {
      title: p.title,
      starts_at: p.starts_at,
      ends_at: p.ends_at,
      location: p.location,
      notes: p.notes,
      status: "proposed",
    });
    return { entity_type: "planner", entity_id: r.id };
  }
  if (msg.type === "free_busy_response") {
    const p = msg.payload;
    if (p.planner_id && p.availability === "free") {
      // A "free" response confirms the proposed plan.
      await store.patchPlanner(db, actor, p.planner_id, { status: "confirmed" });
      return { entity_type: "planner", entity_id: p.planner_id };
    }
    return null;
  }
  return null;
}
