import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  session: null as any,
  rows: {} as Record<string, any[]>,
  assigned: true,
  tasksDone: true,
  writes: [] as string[],
  tx: {} as any,
  access: vi.fn(),
  booking: vi.fn(),
  ownedFile: vi.fn(),
  locked: [] as string[],
}));
vi.mock("@workspace/db", async () => ({
  ...(await import("../../../../lib/db/src/schema")),
  db: { transaction: async (fn: any) => fn(state.tx) },
}));
vi.mock("../lib/auth", () => ({
  SESSION_COOKIE: "session",
  getSession: async () => state.session,
}));
vi.mock("../lib/file-store", () => ({
  storedFilePath: (path: string) => path,
  assertOwnedFile: state.ownedFile,
}));
vi.mock("../lib/installer-access", async (actual) => ({
  ...(await actual<any>()),
  writeInstallerJob: state.access,
  readInstallerJob: state.access,
  lockInstallerBooking: state.booking,
  assertInstallerJobAccess: async (_tx: any, actor: any, job: string) => { if (!state.assigned || actor.role !== "installer" || job !== "assigned") throw new DomainError(404, "Assigned job not found."); },
}));
import { DomainError } from "../lib/operations-rules";
import { requireAuth, enforceRoleAccess } from "../middlewares/auth";
import boundary from "./installer-access";
const app = express().use(
  express.json(),
  cookieParser(),
  (req, _res, next) => {
    req.log = { error: vi.fn() } as any;
    next();
  },
  requireAuth,
  enforceRoleAccess,
  boundary,
);
const dialect = new PgDialect();
const id = "47296511-de76-4dde-aa62-901423f83ee9";
const project = (row: any, fields: any) =>
  fields
    ? Object.fromEntries(Object.keys(fields).map((key) => [key, key === "jobId" && fields[key]?.name === "related_job_id" ? row.relatedJobId : row[key]]))
    : row;
function query(fields: any) {
  let table = "",
    predicate: any;
  const q: any = {
    from(value: any) {
      table = getTableName(value);
      return q;
    },
    where(value: any) {
      predicate = dialect.sqlToQuery(value);
      return q;
    },
    orderBy() {
      return q;
    },
    limit() {
      return q;
    },
    for() {
      state.locked.push(table);
      return q;
    },
    then(resolve: any, reject: any) {
      let rows = state.rows[table] ?? [];
      if (table === "tasks" && !state.rows.tasks?.some((row) => row.id === "own-task") && !predicate?.sql.includes("starts_with"))
        rows = [
          {
            id: "own-task",
            status: state.tasksDone ? "Done" : "Open",
            relatedJobId: "assigned",
          },
        ];
      else if (predicate) {
        const eqId = new RegExp(`"${table}"\\."id" = \\$(\\d+)`).exec(
          predicate.sql,
        );
        if (eqId && !predicate.sql.includes(" OR "))
          rows = rows.filter(
            (row) => row.id === predicate.params[Number(eqId[1]) - 1],
          );
        if (predicate.sql.includes("starts_with"))
          rows = rows.filter((row) =>
            row.id.startsWith("installer-review:installer:"),
          );
      }
      return Promise.resolve(rows.map((row) => project(row, fields))).then(
        resolve,
        reject,
      );
    },
  };
  return q;
}
beforeEach(() => {
  vi.clearAllMocks();
  state.writes = [];
  state.locked = [];
  state.assigned = true;
  state.tasksDone = true;
  state.session = {
    user: {
      id: "installer",
      name: "Fictional Installer",
      email: "fixture@example.invalid",
      role: "installer",
    },
    session: { csrfToken: "csrf", previewRole: null },
  };
  state.rows = {
    users: [{ id: "installer", name: "Fictional Installer" }],
    job_materials: [
      {
        id: "material",
        jobId: "assigned",
        name: "LVP",
        quantity: 30,
        unit: "box",
      },
    ],
    jobs: [{ id: "assigned", status: "In Progress", jobNumber: "J-FIXTURE" }],
    crews: [{ id: "crew", name: "Fictional Crew" }],
  };
  state.tx = {
    execute: vi.fn().mockResolvedValue(undefined),
    select: query,
    update(table: any) {
      const name=getTableName(table); let values:any;
      const change:any={set(row:any){values=row;return change;},where(){return change;},returning(fields:any){expect(state.locked).toContain("tasks");const row=state.rows[name].find((item)=>item.id==="own-task");Object.assign(row,values);state.writes.push(name);return Promise.resolve([project(row,fields)]);}};return change;
    },
    insert(table: any) {
      const name = getTableName(table);
      let saved: any;
      const write: any = {
        values(row: any) {
          state.rows[name] ??= [];
          if (!state.rows[name].some((existing) => existing.id === row.id)) {
            saved = structuredClone(row);
            state.rows[name].push(saved);
            state.writes.push(name);
          }
          return write;
        },
        onConflictDoNothing() {
          return write;
        },
        returning(fields: any) {
          return Promise.resolve(saved ? [project(saved, fields)] : []);
        },
        then(resolve: any, reject: any) {
          return Promise.resolve().then(resolve, reject);
        },
      };
      return write;
    },
  };
  state.access.mockImplementation(async (actor, jobId, action) => {
    if (!state.assigned || actor.role !== "installer" || jobId !== "assigned")
      throw new DomainError(404, "Assigned job not found.");
    const snapshot = structuredClone(state.rows);
    try {
      return await action(state.tx);
    } catch (error) {
      state.rows = snapshot;
      throw error;
    }
  });
  state.booking.mockImplementation(
    async (_tx, actor, job, bookingId, crewId) => {
      if (
        actor.role !== "installer" ||
        job !== "assigned" ||
        bookingId !== "booking" ||
        crewId !== "crew"
      )
        throw new DomainError(403, "Choose your assigned booking.");
      return { id: "booking", crewId: "crew" };
    },
  );
  state.ownedFile.mockResolvedValue(undefined);
});
const post = (path: string, body: unknown) =>
  request(app)
    .post(path)
    .set("x-csrf-token", "csrf")
    .send(body as object);
const material = {
  id,
  materialId: "material",
  quantity: 12,
  notes: "Fictional field observation",
};
const completion = {
  id,
  summary: "Ready for office walkthrough review",
  scopeReviewed: true,
  laborReviewed: true,
  materialsReviewed: true,
  photosReviewed: true,
};

it("saves material evidence once, creates the office handoff, and never touches stock, costs or quantity-ledger tables", async () => {
  const first = await post(
    "/jobs/assigned/material-observations",
    material,
  ).expect(201);
  const again = await post(
    "/jobs/assigned/material-observations",
    material,
  ).expect(201);
  expect(again.body.id).toBe(first.body.id);
  expect(first.body.details).toMatchObject({
    quantity: 12,
    unit: "box",
    status: "office_review",
    inventoryChanged: false,
  });
  expect(state.rows.audit_events).toHaveLength(1);
  expect(state.rows.job_updates).toHaveLength(1);
  expect(new Set(state.writes)).toEqual(
    new Set(["audit_events", "job_updates"]),
  );
  expect(state.rows.job_updates[0].message).toContain(
    "No warehouse stock or cost changed",
  );
  await post("/jobs/assigned/material-observations", {
    ...material,
    quantity: 13,
  }).expect(409);
});
it("refuses unassigned work, other-job material and caller-supplied financial fields", async () => {
  await post("/jobs/other/material-observations", material).expect(404);
  await post("/jobs/assigned/material-observations", {
    ...material,
    materialId: "other-material",
  }).expect(404);
  await post("/jobs/assigned/material-observations", {
    ...material,
    cost: 99,
  }).expect(400);
  await post("/jobs/assigned/material-observations", {
    ...material,
    quantity: 0,
  }).expect(400);
  state.assigned = false;
  await request(app).get("/jobs/assigned/material-observations").expect(404);
  expect(state.writes).toEqual([]);
});
it("creates one linked office review task, update and immutable audit without changing the job stage", async () => {
  const first = await post(
    "/jobs/assigned/completion-requests",
    completion,
  ).expect(201);
  const again = await post(
    "/jobs/assigned/completion-requests",
    completion,
  ).expect(201);
  expect(first.body.jobCompleted).toBe(false);
  expect(again.body.id).toBe(first.body.id);
  expect(state.rows.tasks).toHaveLength(1);
  expect(state.rows.tasks[0]).toMatchObject({
    relatedJobId: "assigned",
    title: "Review completion · J-FIXTURE",
    status: "Open",
  });
  expect(state.rows.tasks[0].description).toContain("/jobs/assigned");
  expect(state.rows.tasks[0].assigneeId).toBeUndefined();
  expect(state.rows.jobs[0].status).toBe("In Progress");
  expect(state.rows.job_updates).toHaveLength(1);
  expect(state.rows.audit_events).toHaveLength(1);
  await post("/jobs/assigned/completion-requests", {
    ...completion,
    summary: "Changed scope",
  }).expect(409);
  expect(state.rows.tasks).toHaveLength(1);
});
it("requires own tasks Done, explicit checklist, CSRF and current assignment for a completion handoff", async () => {
  await request(app)
    .post("/jobs/assigned/completion-requests")
    .send(completion)
    .expect(403);
  state.tasksDone = false;
  await post("/jobs/assigned/completion-requests", completion).expect(409);
  state.tasksDone = true;
  await post("/jobs/assigned/completion-requests", {
    ...completion,
    photosReviewed: false,
  }).expect(400);
  await post("/jobs/assigned/completion-requests", {
    ...completion,
    status: "Completed",
  }).expect(400);
  state.assigned = false;
  await post("/jobs/assigned/completion-requests", completion).expect(404);
  expect(state.writes).toEqual([]);
});
it("makes labor retries idempotent and rejects a wrong booking or hidden rate", async () => {
  const body = {
    id,
    date: "2026-12-07",
    crewId: "crew",
    bookingId: "booking",
    hours: 4,
    notes: "Practice work",
  };
  const first = await post("/jobs/assigned/labor", body).expect(201);
  expect((await post("/jobs/assigned/labor", body).expect(201)).body.id).toBe(
    first.body.id,
  );
  expect(state.rows.labor_entries).toHaveLength(1);
  expect(first.body).not.toHaveProperty("cost");
  await post("/jobs/assigned/labor", { ...body, hours: 5 }).expect(409);
  await post("/jobs/assigned/labor", { ...body, bookingId: "other" }).expect(
    403,
  );
  await post("/jobs/assigned/labor", { ...body, hourlyRate: 100 }).expect(400);
});
it("validates owned private photo files, prevents duplicate attachment and never publishes automatically", async () => {
  const body = {
    id,
    objectPath: "/objects/private-photo",
    stage: "Final Walkthrough",
    caption: "Practice",
  };
  const first = await post("/jobs/assigned/photos", body).expect(201);
  expect((await post("/jobs/assigned/photos", body).expect(201)).body.id).toBe(
    first.body.id,
  );
  expect(state.ownedFile).toHaveBeenCalledWith(
    "/objects/private-photo",
    ["job-photo"],
    "installer",
    "assigned",
  );
  expect(state.rows.job_photos).toHaveLength(1);
  expect(state.rows.job_photos[0]).not.toHaveProperty("portalVisible");
  await post("/jobs/assigned/photos", { ...body, caption: "Changed" }).expect(
    409,
  );
  state.ownedFile.mockRejectedValueOnce(
    new DomainError(403, "File owner mismatch"),
  );
  await post("/jobs/assigned/photos", {
    ...body,
    id: "944b2b93-3f01-4336-9916-629650e54dc9",
  }).expect(403);
});


const taskFixture=()=>({id:"own-task",relatedJobId:"assigned",assigneeId:"installer",title:"Install room",description:"Assigned work",status:"Open",startAt:"2026-12-15T12:00:00Z",endAt:"2026-12-15T14:00:00Z",allDay:false,bookingId:null,updatedAt:"2026-12-15T12:00:00.000Z"});
const patchTask=(body:unknown)=>request(app).patch("/tasks/own-task").set("x-csrf-token","csrf").send(body as object);
it("replays the original task receipt without overwriting a newer office status even at the same timestamp",async()=>{
  state.rows.tasks=[taskFixture()];
  const progress=await request(app).get("/jobs/assigned/task-progress").expect(200);
  expect(progress.body[0].taskVersion).toMatch(/^[a-f0-9]{64}$/);
  expect(progress.body[0]).not.toHaveProperty("assigneeId");
  const body={requestKey:id,expectedTaskVersion:progress.body[0].taskVersion,status:"Done"};
  const first=await patchTask(body).expect(200);
  expect(first.body.replay).toBe(false); expect(first.body.task.status).toBe("Done");
  const receipt=structuredClone(first.body.receipt),doneVersion=first.body.task.taskVersion;
  state.rows.tasks[0].status="Open"; // Office edit after the first committed reply was lost; timestamp deliberately unchanged.
  const later=await request(app).get("/jobs/assigned/task-progress").expect(200);
  expect(later.body[0].taskVersion).not.toBe(doneVersion);
  const replay=await patchTask(body).expect(200);
  expect(replay.body).toMatchObject({replay:true,task:{id:"own-task",status:"Open"},receipt});
  expect(replay.body.task.taskVersion).toBe(later.body[0].taskVersion);
  expect(state.rows.tasks[0].status).toBe("Open");
  expect(state.writes.filter((table)=>table==="tasks")).toHaveLength(1);
  expect(state.rows.audit_events).toHaveLength(1);
  await patchTask({...body,status:"Open"}).expect(409);
  expect(state.rows.tasks[0].status).toBe("Open");
});
it("refuses a new stale task-version request without writing and rechecks assignment before revealing a saved receipt",async()=>{
  state.rows.tasks=[taskFixture()];
  const progress=await request(app).get("/jobs/assigned/task-progress").expect(200);
  state.rows.tasks[0].title="Office changed the work"; // Same status and same updatedAt must still invalidate the version.
  const body={requestKey:id,expectedTaskVersion:progress.body[0].taskVersion,status:"Done"};
  await patchTask(body).expect(409);expect(state.writes).toEqual([]);
  state.assigned=false;
  await patchTask(body).expect(404);
  await request(app).get("/jobs/assigned/task-progress").expect(404);
  expect(state.writes).toEqual([]);
});
