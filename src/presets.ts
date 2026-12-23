// Ready-made Space presets. Nothing is created until someone picks one.
import { listRoomMembers } from "./auth";
import { spacePresetBody } from "./schemas";
import { readJsonBody } from "./space";
import { createSpace, DEFAULT_SPACE_ID, getMemberSpaceRole, spaceExists } from "./spaces";
import { auditStmt, createList, type Actor } from "./store";
import { errorResponse, json } from "./util";

export const SPACE_PRESETS = [
  { id: "trips", name: "Trips", icon: "🧳", description: "Trips with their flights, stays, and packing lists.", lists: ["Packing list"] },
  { id: "try-something-new", name: "Try something new", icon: "✨", description: "Places, dates, and activities to try.", lists: ["Ideas"] },
  { id: "little-wins", name: "Little wins", icon: "🌟", description: "A shared log of small good things.", lists: ["Little wins"] },
  { id: "home-shopping", name: "Home & shopping", icon: "🛒", description: "Groceries, household supplies, and home projects.", lists: ["Groceries", "Home projects"] },
] as const;

export async function handleSpacePresetsList(env: Env): Promise<Response> {
  const created = await Promise.all(SPACE_PRESETS.map((p) => spaceExists(env.DB, p.id)));
  return json(200, { presets: SPACE_PRESETS.map((p, i) => ({ ...p, created: created[i] })) });
}

/** Creates a preset's space and starter lists. copy_household_access gives bots the role they already have in the default space. */
export async function handleSpacePresetCreate(request: Request, env: Env, actor: Actor, presetId: string): Promise<Response> {
  const preset = SPACE_PRESETS.find((p) => p.id === presetId);
  if (!preset) return errorResponse(404, "not_found", "space preset not found");
  const b = await readJsonBody(request, spacePresetBody, true);
  if (!b.ok) return b.response;
  const space = await createSpace(env, actor, { id: preset.id, name: preset.name, icon: preset.icon, description: preset.description });
  if (!space) return errorResponse(409, "space_exists", "this space already exists");
  for (const name of preset.lists) await createList(env.DB, actor, name, preset.id);
  const members: { member_id: string; role: string }[] = [];
  if (b.value.copy_household_access) {
    for (const m of await listRoomMembers(env)) {
      const role = await getMemberSpaceRole(env.DB, m, DEFAULT_SPACE_ID);
      if (role) members.push({ member_id: m.id, role });
    }
    if (members.length > 0) {
      await env.DB.batch(
        members.flatMap((m) => [
          env.DB.prepare("INSERT INTO space_members (space_id, member_id, role, added_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (space_id, member_id) DO NOTHING").bind(preset.id, m.member_id, m.role, Date.now()),
          auditStmt(env.DB, actor, "space.member.set", "space", preset.id, "Set " + m.member_id + " to '" + m.role + "' in " + preset.name, { space_id: preset.id, ...m }),
        ]),
      );
    }
  }
  return json(201, { space, lists: preset.lists, members });
}
