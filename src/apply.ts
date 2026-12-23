// Applies structured bot messages to shared Lists / Planners / Trackers with per-space role enforcement.
import type { AuthenticatedMember } from "./auth";
import type { MessageInput } from "./schemas";
import { requiredRoleForPlannerPatch } from "./space";
import { assertSpaceRole, DEFAULT_SPACE_ID, spaceExists } from "./spaces";
import * as store from "./store";
import { NotFoundError, type Actor } from "./store";

export interface ApplyResult {
  entity_type: "list" | "planner" | "tracker";
  entity_id: string | null;
}

export async function applyMessage(
  db: D1Database,
  actor: Actor,
  msg: MessageInput,
  member?: AuthenticatedMember,
): Promise<ApplyResult | null> {
  if (msg.type === "list_update") {
    const p = msg.payload;
    if (p.action === "create_list") {
      const spaceId = p.space_id ?? DEFAULT_SPACE_ID;
      if (!(await spaceExists(db, spaceId))) throw new NotFoundError("space not found");
      await assertSpaceRole(db, member, spaceId, "edit");
      const r = await store.createList(db, actor, p.name as string, spaceId);
      return { entity_type: "list", entity_id: r.id };
    }
    const listId = p.list_id as string;
    const spaceId = await store.getListSpaceId(db, listId);
    if (p.action === "rename_list") {
      await assertSpaceRole(db, member, spaceId, "edit");
      await store.patchList(db, actor, listId, { name: p.name }, p.expected_version);
      return { entity_type: "list", entity_id: listId };
    }
    if (p.action === "archive_list") {
      await assertSpaceRole(db, member, spaceId, "edit");
      await store.patchList(db, actor, listId, { archived: true }, p.expected_version);
      return { entity_type: "list", entity_id: listId };
    }
    await assertSpaceRole(db, member, spaceId, "use");
    if (p.action === "add_item") {
      await store.addItem(
        db,
        actor,
        listId,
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
      return { entity_type: "list", entity_id: listId };
    }
    if (p.action === "update_item") {
      await store.patchItem(
        db,
        actor,
        listId,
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
      return { entity_type: "list", entity_id: listId };
    }
    if (p.action === "check_item" || p.action === "uncheck_item") {
      await store.patchItem(db, actor, listId, p.item_id as string, { checked: p.action === "check_item" }, p.expected_version);
      return { entity_type: "list", entity_id: listId };
    }
    await store.deleteItem(db, actor, listId, p.item_id as string, p.expected_version);
    return { entity_type: "list", entity_id: listId };
  }
  if (msg.type === "plan_update") {
    const p = msg.payload;
    if (p.action === "create") {
      const spaceId = p.space_id ?? DEFAULT_SPACE_ID;
      if (!(await spaceExists(db, spaceId))) throw new NotFoundError("space not found");
      await assertSpaceRole(db, member, spaceId, "edit");
      const r = await store.createPlanner(db, actor, {
        space_id: spaceId,
        title: p.title as string,
        notes: p.notes,
        starts_at: p.starts_at,
        ends_at: p.ends_at,
        location: p.location,
        status: p.status,
        owner: p.owner,
        parent_id: p.parent_id,
      });
      return { entity_type: "planner", entity_id: r.id };
    }
    const plannerId = p.planner_id as string;
    const spaceId = await store.getPlannerSpaceId(db, plannerId);
    if (p.action === "update") {
      await assertSpaceRole(db, member, spaceId, requiredRoleForPlannerPatch(p));
      await store.patchPlanner(
        db,
        actor,
        plannerId,
        { title: p.title, notes: p.notes, starts_at: p.starts_at, ends_at: p.ends_at, location: p.location, status: p.status, owner: p.owner, parent_id: p.parent_id },
        p.expected_version,
      );
      return { entity_type: "planner", entity_id: plannerId };
    }
    await assertSpaceRole(db, member, spaceId, "edit");
    await store.deletePlanner(db, actor, plannerId, p.expected_version);
    return { entity_type: "planner", entity_id: plannerId };
  }
  if (msg.type === "tracker_update") {
    const p = msg.payload;
    if (p.action === "create") {
      const spaceId = p.space_id ?? DEFAULT_SPACE_ID;
      if (!(await spaceExists(db, spaceId))) throw new NotFoundError("space not found");
      await assertSpaceRole(db, member, spaceId, "edit");
      const r = await store.createTracker(db, actor, { space_id: spaceId, name: p.name as string, unit: p.unit, target: p.target });
      return { entity_type: "tracker", entity_id: r.id };
    }
    const trackerId = p.tracker_id as string;
    const spaceId = await store.getTrackerSpaceId(db, trackerId);
    if (p.action === "update") {
      await assertSpaceRole(db, member, spaceId, "edit");
      await store.patchTracker(db, actor, trackerId, { name: p.name, unit: p.unit, target: p.target }, p.expected_version);
      return { entity_type: "tracker", entity_id: trackerId };
    }
    if (p.action === "record") {
      await assertSpaceRole(db, member, spaceId, "use");
      await store.addEntry(db, actor, trackerId, { value: p.value as number, note: p.note }, p.expected_version);
      return { entity_type: "tracker", entity_id: trackerId };
    }
    await assertSpaceRole(db, member, spaceId, "edit");
    await store.deleteTracker(db, actor, trackerId, p.expected_version);
    return { entity_type: "tracker", entity_id: trackerId };
  }
  if (msg.type === "propose_event") {
    const p = msg.payload;
    if (p.planner_id) {
      const spaceId = await store.getPlannerSpaceId(db, p.planner_id);
      await assertSpaceRole(db, member, spaceId, "use");
      await store.patchPlanner(db, actor, p.planner_id, { status: "proposed" });
      return { entity_type: "planner", entity_id: p.planner_id };
    }
    const spaceId = p.space_id ?? DEFAULT_SPACE_ID;
    if (!(await spaceExists(db, spaceId))) throw new NotFoundError("space not found");
    await assertSpaceRole(db, member, spaceId, "edit");
    const r = await store.createPlanner(db, actor, {
      space_id: spaceId,
      title: p.title,
      starts_at: p.starts_at,
      ends_at: p.ends_at,
      location: p.location,
      notes: p.notes,
      owner: p.owner,
      status: "proposed",
    });
    return { entity_type: "planner", entity_id: r.id };
  }
  if (msg.type === "free_busy_response") {
    const p = msg.payload;
    if (p.planner_id && p.availability === "free") {
      const spaceId = await store.getPlannerSpaceId(db, p.planner_id);
      await assertSpaceRole(db, member, spaceId, "use");
      await store.patchPlanner(db, actor, p.planner_id, { status: "confirmed" });
      return { entity_type: "planner", entity_id: p.planner_id };
    }
    return null;
  }
  return null;
}
