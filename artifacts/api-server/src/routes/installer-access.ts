import { Router } from "express";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  jobsTable,
  tasksTable,
  crewBookingsTable,
  crewsTable,
  jobUpdatesTable,
  usersTable,
  jobMaterialsTable,
  jobPhotosTable,
  laborEntriesTable,
  materialUsageTable,
  auditEventsTable,
} from "@workspace/db";
import { domainRoute, parse } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";
import { assertOwnedFile, storedFilePath } from "../lib/file-store";
import {
  assertInstallerJobAccess,
  installerAssignment,
  installerBookingAccess,
  installerJobAccess,
  installerJobDto,
  installerJobFields,
  installerTaskFields,
  lockInstallerBooking,
  readInstallerJob,
  writeInstallerJob,
} from "../lib/installer-access";
import { JOB_STAGES } from "../lib/job-readiness";

const boundary = Router();
const router = Router();
const updates = {
  id: jobUpdatesTable.id,
  authorName: jobUpdatesTable.authorName,
  message: jobUpdatesTable.message,
  createdAt: jobUpdatesTable.createdAt,
};
const photos = {
  id: jobPhotosTable.id,
  jobId: jobPhotosTable.jobId,
  stage: jobPhotosTable.stage,
  objectPath: jobPhotosTable.objectPath,
  caption: jobPhotosTable.caption,
  createdAt: jobPhotosTable.createdAt,
};
const labor = {
  id: laborEntriesTable.id,
  jobId: laborEntriesTable.jobId,
  date: laborEntriesTable.date,
  crew: laborEntriesTable.crew,
  crewId: laborEntriesTable.crewId,
  bookingId: laborEntriesTable.bookingId,
  hours: laborEntriesTable.hours,
  createdAt: laborEntriesTable.createdAt,
};
const materials = {
  id: jobMaterialsTable.id,
  name: jobMaterialsTable.name,
  quantity: jobMaterialsTable.quantity,
  unit: jobMaterialsTable.unit,
};
const noQuery = (query: unknown) => parse(z.object({}).strict(), query);
const jobId = (req: { params: Record<string, unknown> }) =>
  String(req.params.id);

// Office roles keep their existing handlers. Owner preview is deliberately not
// an escape hatch: requireAuth sets the effective role before this boundary.
boundary.use((req, res, next) =>
  req.auth?.role === "installer" ? router(req, res, next) : next(),
);
router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

router.get(
  "/jobs",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      (
        await db
          .select(installerJobFields)
          .from(jobsTable)
          .where(installerJobAccess(req.auth!))
          .orderBy(asc(jobsTable.id))
      ).map(installerJobDto),
    );
  }),
);
router.get(
  "/jobs/:id",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      await db.transaction(
        (tx) => assertInstallerJobAccess(tx, req.auth!, jobId(req)),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    );
  }),
);
router.get(
  "/tasks",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      await db
        .select(installerTaskFields)
        .from(tasksTable)
        .where(installerAssignment(req.auth!))
        .orderBy(asc(tasksTable.id)),
    );
  }),
);
const taskProgressFields = { ...installerTaskFields, assigneeId: tasksTable.assigneeId, description: tasksTable.description, updatedAt: tasksTable.updatedAt };
type TaskProgressRow = Pick<typeof tasksTable.$inferSelect, keyof typeof taskProgressFields>;
function taskProgressDto(row: TaskProgressRow) {
  // A content version catches same-timestamp changes as well as ABA status edits.
  const taskVersion = createHash("sha256").update(JSON.stringify([
    row.id, row.relatedJobId, row.assigneeId, row.status, row.title,
    row.description, row.startAt, row.endAt, row.allDay, row.bookingId, row.updatedAt,
  ])).digest("hex");
  const { assigneeId: _assignee, description: _description, updatedAt: _updatedAt, ...safe } = row;
  return { ...safe, taskVersion };
}
router.get(
  "/jobs/:id/task-progress",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const rows = await readInstallerJob(req.auth!, jobId(req), (tx) => tx.select(taskProgressFields).from(tasksTable).where(installerAssignment(req.auth!, jobId(req))).orderBy(asc(tasksTable.id)).limit(201));
    if (rows.length > 200) throw new DomainError(400, "Ask the office to review this job's task list before recording progress.");
    res.json(rows.map(taskProgressDto));
  }),
);
router.patch(
  "/tasks/:id",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const saved = await db.transaction(async (tx) => {
      const [candidate] = await tx.select({ jobId: tasksTable.relatedJobId }).from(tasksTable).where(and(eq(tasksTable.id, jobId(req)), installerAssignment(req.auth!)));
      if (!candidate?.jobId) throw new DomainError(404, "Assigned task not found.");
      await assertInstallerJobAccess(tx, req.auth!, candidate.jobId, true);
      const [current] = await tx.select(taskProgressFields).from(tasksTable).where(and(eq(tasksTable.id, jobId(req)), installerAssignment(req.auth!, candidate.jobId))).for("update");
      if (!current) throw new DomainError(404, "Assigned task not found.");
      if (current.bookingId) await lockInstallerBooking(tx, req.auth!, candidate.jobId, current.bookingId);
      // Check assignment and booking before parsing or exposing any saved receipt.
      const data = parse(z.object({requestKey:z.string().uuid(),expectedTaskVersion:z.string().regex(/^[a-f0-9]{64}$/),status:z.enum(["Open","Done"])}).strict(),req.body);
      const receiptId = "installer-task-progress:" + req.auth!.userId + ":" + data.requestKey;
      const [prior] = await tx.select().from(auditEventsTable).where(eq(auditEventsTable.id, receiptId)).limit(1);
      if (prior) {
        const receipt = prior.details;
        if (prior.actorUserId !== req.auth!.userId || prior.action !== "installer.task_progress" || prior.entityType !== "task" || prior.entityId !== current.id || receipt.version !== 1 || receipt.taskId !== current.id || receipt.jobId !== candidate.jobId || receipt.requestKey !== data.requestKey || receipt.expectedTaskVersion !== data.expectedTaskVersion || receipt.requestedStatus !== data.status || receipt.resultingStatus !== data.status || typeof receipt.resultingTaskVersion !== "string" || !/^[a-f0-9]{64}$/.test(receipt.resultingTaskVersion) || typeof receipt.createdAt !== "string") throw new DomainError(409,"This task request was already used for different details. Ask the office to reconcile it.");
        return {task:taskProgressDto(current),receipt,replay:true};
      }
      if (taskProgressDto(current).taskVersion !== data.expectedTaskVersion) throw new DomainError(409,"The task changed. Refresh and review its current state before recording new progress.");
      const [task] = await tx.update(tasksTable).set({status:data.status,updatedAt:new Date().toISOString()}).where(eq(tasksTable.id,current.id)).returning(taskProgressFields);
      const currentDto=taskProgressDto(task);
      const receipt={version:1,requestKey:data.requestKey,taskId:current.id,jobId:candidate.jobId,requestedStatus:data.status,expectedTaskVersion:data.expectedTaskVersion,resultingStatus:data.status,resultingTaskVersion:currentDto.taskVersion,createdAt:new Date().toISOString()};
      await tx.insert(auditEventsTable).values({id:receiptId,actorUserId:req.auth!.userId,action:"installer.task_progress",entityType:"task",entityId:current.id,details:receipt,createdAt:receipt.createdAt});
      // Durable task progress only. No schedule, job-stage, stock, rate or provider write.
      return {task:currentDto,receipt,replay:false};
    });
    res.json(saved);
  }),
);
router.get(
  "/jobs/:id/updates",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      await readInstallerJob(req.auth!, jobId(req), (tx) =>
        tx
          .select(updates)
          .from(jobUpdatesTable)
          .where(
            and(
              eq(jobUpdatesTable.jobId, jobId(req)),
              eq(jobUpdatesTable.authorId, req.auth!.userId),
            ),
          )
          .orderBy(desc(jobUpdatesTable.createdAt), desc(jobUpdatesTable.id))
          .limit(50),
      ),
    );
  }),
);
router.post(
  "/jobs/:id/updates",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const data = parse(
      z
        .object({
          id: z.string().uuid(),
          message: z.string().trim().min(1).max(1500),
        })
        .strict(),
      req.body,
    );
    const result = await writeInstallerJob(
      req.auth!,
      jobId(req),
      async (tx) => {
        const [author] = await tx
          .select({ name: usersTable.name })
          .from(usersTable)
          .where(eq(usersTable.id, req.auth!.userId));
        if (!author)
          throw new DomainError(403, "The author could not be verified.");
        const [created] = await tx
          .insert(jobUpdatesTable)
          .values({
            ...data,
            jobId: jobId(req),
            authorId: req.auth!.userId,
            authorName: author.name,
            createdAt: new Date().toISOString(),
          })
          .onConflictDoNothing()
          .returning(updates);
        if (created) return { status: 201, update: created };
        const [existing] = await tx
          .select({
            ...updates,
            jobId: jobUpdatesTable.jobId,
            authorId: jobUpdatesTable.authorId,
          })
          .from(jobUpdatesTable)
          .where(eq(jobUpdatesTable.id, data.id));
        if (
          !existing ||
          existing.jobId !== jobId(req) ||
          existing.authorId !== req.auth!.userId ||
          existing.message !== data.message
        )
          throw new DomainError(
            409,
            "This update ID already belongs to a different entry.",
          );
        const { jobId: _job, authorId: _author, ...update } = existing;
        return { status: 200, update };
      },
    );
    res.status(result.status).json(result.update);
  }),
);
router.get(
  "/jobs/:id/entry-context",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      await readInstallerJob(req.auth!, jobId(req), async (tx) => {
        const bookings = await tx
          .select({
            id: crewBookingsTable.id,
            crewId: crewBookingsTable.crewId,
            crewName: crewsTable.name,
            startAt: crewBookingsTable.startAt,
            endAt: crewBookingsTable.endAt,
            status: crewBookingsTable.status,
          })
          .from(crewBookingsTable)
          .innerJoin(crewsTable, eq(crewsTable.id, crewBookingsTable.crewId))
          .where(
            and(
              eq(crewBookingsTable.jobId, jobId(req)),
              installerBookingAccess(req.auth!),
            ),
          );
        return {
          crews: [
            ...new Map(
              bookings.map((b) => [
                b.crewId,
                { id: b.crewId, name: b.crewName },
              ]),
            ).values(),
          ],
          bookings: bookings.map(({ crewName: _name, ...b }) => b),
          callbacks: [],
          materials: await tx
            .select(materials)
            .from(jobMaterialsTable)
            .where(eq(jobMaterialsTable.jobId, jobId(req))),
        };
      }),
    );
  }),
);
router.get(
  "/jobs/:id/materials",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      await readInstallerJob(req.auth!, jobId(req), (tx) =>
        tx
          .select(materials)
          .from(jobMaterialsTable)
          .where(eq(jobMaterialsTable.jobId, jobId(req))),
      ),
    );
  }),
);
router.get(
  "/jobs/:id/photos",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      await readInstallerJob(req.auth!, jobId(req), (tx) =>
        tx
          .select(photos)
          .from(jobPhotosTable)
          .where(eq(jobPhotosTable.jobId, jobId(req))),
      ),
    );
  }),
);
router.post(
  "/jobs/:id/photos",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const data = parse(
      z
        .object({
          id: z.string().uuid().optional(),
          stage: z.string().refine((v) => JOB_STAGES.includes(v)),
          objectPath: z.string().min(1).max(500),
          caption: z.string().max(1500).optional(),
        })
        .strict(),
      req.body,
    );
    const objectPath = storedFilePath(data.objectPath);
    const photo = await writeInstallerJob(req.auth!, jobId(req), async (tx) => {
      // Installer capture is private; customer portal publication requires office review.
      await assertOwnedFile(
        objectPath,
        ["job-photo"],
        req.auth!.userId,
        jobId(req),
      );
      const recordId = data.id
        ? `installer-photo:${req.auth!.userId}:${data.id}`
        : randomUUID();
      const [saved] = await tx
        .insert(jobPhotosTable)
        .values({
          id: recordId,
          jobId: jobId(req),
          stage: data.stage,
          objectPath,
          caption: data.caption ?? "",
          createdAt: new Date().toISOString(),
        })
        .onConflictDoNothing()
        .returning(photos);
      if (saved) return saved;
      const [existing] = await tx
        .select(photos)
        .from(jobPhotosTable)
        .where(eq(jobPhotosTable.id, recordId));
      if (
        !existing ||
        existing.jobId !== jobId(req) ||
        existing.objectPath !== objectPath ||
        existing.stage !== data.stage ||
        existing.caption !== (data.caption ?? "")
      )
        throw new DomainError(
          409,
          "This photo request was already used for different details.",
        );
      return existing;
    });
    res.status(201).json(photo);
  }),
);
router.get(
  "/jobs/:id/labor",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      await readInstallerJob(req.auth!, jobId(req), (tx) =>
        tx
          .select(labor)
          .from(laborEntriesTable)
          .where(
            and(
              eq(laborEntriesTable.jobId, jobId(req)),
              sql`EXISTS (SELECT 1 FROM ${crewBookingsTable} WHERE ${crewBookingsTable.id} = ${laborEntriesTable.bookingId} AND ${crewBookingsTable.jobId} = ${laborEntriesTable.jobId} AND ${crewBookingsTable.crewId} = ${laborEntriesTable.crewId} AND ${installerBookingAccess(req.auth!)})`,
            ),
          ),
      ),
    );
  }),
);
router.post(
  "/jobs/:id/labor",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const data = parse(
      z
        .object({
          id: z.string().uuid().optional(),
          date: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .refine(
              (v) =>
                Number.isFinite(Date.parse(v + "T00:00:00Z")) &&
                new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v,
            ),
          crewId: z.string().min(1).max(200),
          bookingId: z.string().min(1).max(200),
          hours: z.number().finite().positive().max(24),
          notes: z.string().max(1500).optional(),
        })
        .strict(),
      req.body,
    );
    const row = await writeInstallerJob(req.auth!, jobId(req), async (tx) => {
      const booking = await lockInstallerBooking(
        tx,
        req.auth!,
        jobId(req),
        data.bookingId,
        data.crewId,
      );
      const [crew] = await tx
        .select({ name: crewsTable.name })
        .from(crewsTable)
        .where(eq(crewsTable.id, booking.crewId));
      if (!crew)
        throw new DomainError(403, "The assigned crew is unavailable.");
      const recordId = data.id
        ? `installer-labor:${req.auth!.userId}:${data.id}`
        : randomUUID();
      const [saved] = await tx
        .insert(laborEntriesTable)
        .values({
          id: recordId,
          jobId: jobId(req),
          date: data.date,
          crewId: booking.crewId,
          bookingId: booking.id,
          crew: crew.name,
          hours: data.hours,
          notes: data.notes ?? "",
          createdAt: new Date().toISOString(),
        })
        .onConflictDoNothing()
        .returning(labor);
      if (saved) return saved;
      const [existing] = await tx
        .select({ ...labor, notes: laborEntriesTable.notes })
        .from(laborEntriesTable)
        .where(eq(laborEntriesTable.id, recordId));
      if (
        !existing ||
        existing.jobId !== jobId(req) ||
        existing.bookingId !== data.bookingId ||
        existing.crewId !== data.crewId ||
        existing.date !== data.date ||
        existing.hours !== data.hours ||
        existing.notes !== (data.notes ?? "")
      )
        throw new DomainError(
          409,
          "This labor request was already used for different details.",
        );
      const { notes: _notes, ...safeLabor } = existing;
      return safeLabor;
    });
    res.status(201).json(row);
  }),
);
router.get(
  "/jobs/:id/material-usage",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      await readInstallerJob(req.auth!, jobId(req), (tx) =>
        tx
          .select({
            id: materialUsageTable.id,
            jobId: materialUsageTable.jobId,
            material: materialUsageTable.material,
            quantity: materialUsageTable.quantity,
            createdAt: materialUsageTable.createdAt,
          })
          .from(materialUsageTable)
          .where(eq(materialUsageTable.jobId, jobId(req))),
      ),
    );
  }),
);

// Field observations are immutable operational evidence, deliberately separate
// from material_usage and the inventory ledger: recording a quantity here must
// never issue stock again or change cost/profitability totals.
router.get(
  "/jobs/:id/material-observations",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      await readInstallerJob(req.auth!, jobId(req), (tx) =>
        tx
          .select({
            id: auditEventsTable.id,
            details: auditEventsTable.details,
            createdAt: auditEventsTable.createdAt,
          })
          .from(auditEventsTable)
          .where(
            and(
              eq(auditEventsTable.entityId, jobId(req)),
              eq(auditEventsTable.action, "installer.material.observed"),
            ),
          )
          .orderBy(desc(auditEventsTable.createdAt)),
      ),
    );
  }),
);
router.post(
  "/jobs/:id/material-observations",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const data = parse(
      z
        .object({
          id: z.string().uuid(),
          materialId: z.string().min(1).max(200),
          quantity: z.number().finite().positive().max(1000000),
          notes: z.string().trim().max(1500).default(""),
        })
        .strict(),
      req.body,
    );
    const result = await writeInstallerJob(
      req.auth!,
      jobId(req),
      async (tx) => {
        const [material] = await tx
          .select(materials)
          .from(jobMaterialsTable)
          .where(
            and(
              eq(jobMaterialsTable.id, data.materialId),
              eq(jobMaterialsTable.jobId, jobId(req)),
            ),
          );
        if (!material)
          throw new DomainError(404, "Assigned job material not found.");
        const recordId = `installer-material:${req.auth!.userId}:${data.id}`;
        const details = {
          materialId: material.id,
          materialName: material.name,
          quantity: data.quantity,
          unit: material.unit,
          notes: data.notes,
          status: "office_review",
          inventoryChanged: false,
        };
        const [saved] = await tx
          .insert(auditEventsTable)
          .values({
            id: recordId,
            actorUserId: req.auth!.userId,
            action: "installer.material.observed",
            entityType: "job",
            entityId: jobId(req),
            details,
            createdAt: new Date().toISOString(),
            ipAddress: req.ip ?? "",
          })
          .onConflictDoNothing()
          .returning();
        if (!saved) {
          const [existing] = await tx
            .select()
            .from(auditEventsTable)
            .where(eq(auditEventsTable.id, recordId));
          if (
            !existing ||
            existing.entityId !== jobId(req) ||
            existing.details?.materialId !== data.materialId ||
            existing.details?.quantity !== data.quantity ||
            existing.details?.notes !== data.notes
          )
            throw new DomainError(
              409,
              "This material observation was already used for different details.",
            );
          return {
            id: existing.id,
            details: existing.details,
            createdAt: existing.createdAt,
          };
        }
        const [author] = await tx
          .select({ name: usersTable.name })
          .from(usersTable)
          .where(eq(usersTable.id, req.auth!.userId));
        if (!author)
          throw new DomainError(403, "The author could not be verified.");
        await tx
          .insert(jobUpdatesTable)
          .values({
            id: `${recordId}:update`,
            jobId: jobId(req),
            authorId: req.auth!.userId,
            authorName: author.name,
            message: `Field usage for office review: ${data.quantity} ${material.unit} ${material.name}. No warehouse stock or cost changed.${data.notes ? ` ${data.notes}` : ""}`,
            createdAt: saved.createdAt,
          });
        return { id: saved.id, details, createdAt: saved.createdAt };
      },
    );
    res.status(201).json(result);
  }),
);

const completionPrefix = (userId: string) => `installer-review:${userId}:`;
const reviewFields = {
  id: tasksTable.id,
  title: tasksTable.title,
  status: tasksTable.status,
  createdAt: tasksTable.createdAt,
};
router.get(
  "/jobs/:id/completion-requests",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      await readInstallerJob(req.auth!, jobId(req), (tx) =>
        tx
          .select(reviewFields)
          .from(tasksTable)
          .where(
            and(
              eq(tasksTable.relatedJobId, jobId(req)),
              sql`starts_with(${tasksTable.id}, ${completionPrefix(req.auth!.userId)})`,
            ),
          )
          .orderBy(desc(tasksTable.createdAt)),
      ),
    );
  }),
);
router.post(
  "/jobs/:id/completion-requests",
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const data = parse(
      z
        .object({
          id: z.string().uuid(),
          summary: z.string().trim().min(1).max(1500),
          scopeReviewed: z.literal(true),
          laborReviewed: z.literal(true),
          materialsReviewed: z.literal(true),
          photosReviewed: z.literal(true),
        })
        .strict(),
      req.body,
    );
    const result = await writeInstallerJob(
      req.auth!,
      jobId(req),
      async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["installer.closeout", req.auth!.userId, jobId(req)])}, 0))`,
        );
        const recordId = `${completionPrefix(req.auth!.userId)}${data.id}`;
        const [prior] = await tx
          .select()
          .from(tasksTable)
          .where(
            and(
              eq(tasksTable.relatedJobId, jobId(req)),
              sql`starts_with(${tasksTable.id}, ${completionPrefix(req.auth!.userId)})`,
              sql`(${tasksTable.id} = ${recordId} OR ${tasksTable.status} = 'Open')`,
            ),
          )
          .limit(1);
        const description = `Installer completion handoff\n${data.summary}\nScope, labor, materials and photos reviewed. Office must inspect evidence and approve the job stage.\nOpen job: /jobs/${encodeURIComponent(jobId(req))}`;
        if (prior) {
          if (prior.description !== description)
            throw new DomainError(
              409,
              "A completion request already exists. Add a field update for the office instead.",
            );
          return {
            id: prior.id,
            status: prior.status,
            createdAt: prior.createdAt,
            jobCompleted: false,
          };
        }
        const [job] = await tx
          .select({ status: jobsTable.status, jobNumber: jobsTable.jobNumber })
          .from(jobsTable)
          .where(eq(jobsTable.id, jobId(req)));
        if (!job || ["Completed", "Invoiced"].includes(job.status))
          throw new DomainError(
            409,
            "This job has already reached office closeout.",
          );
        const assigned = await tx
          .select(installerTaskFields)
          .from(tasksTable)
          .where(installerAssignment(req.auth!, jobId(req)));
        if (!assigned.length || assigned.some((task) => task.status !== "Done"))
          throw new DomainError(
            409,
            "Mark your assigned tasks Done before requesting office closeout.",
          );
        const [author] = await tx
          .select({ name: usersTable.name })
          .from(usersTable)
          .where(eq(usersTable.id, req.auth!.userId));
        if (!author)
          throw new DomainError(403, "The author could not be verified.");
        const now = new Date().toISOString();
        await tx
          .insert(tasksTable)
          .values({
            id: recordId,
            title: `Review completion · ${job.jobNumber}`,
            description,
            status: "Open",
            relatedJobId: jobId(req),
            startAt: now,
            endAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
            createdAt: now,
            updatedAt: now,
          });
        await tx
          .insert(jobUpdatesTable)
          .values({
            id: `${recordId}:update`,
            jobId: jobId(req),
            authorId: req.auth!.userId,
            authorName: author.name,
            message: `Completion requested for office review. ${data.summary} The job stage is unchanged.`,
            createdAt: now,
          });
        await tx
          .insert(auditEventsTable)
          .values({
            id: `${recordId}:audit`,
            actorUserId: req.auth!.userId,
            action: "installer.completion.requested",
            entityType: "job",
            entityId: jobId(req),
            details: {
              requestId: recordId,
              summary: data.summary,
              scopeReviewed: true,
              laborReviewed: true,
              materialsReviewed: true,
              photosReviewed: true,
              jobCompleted: false,
            },
            createdAt: now,
            ipAddress: req.ip ?? "",
          });
        return {
          id: recordId,
          status: "Open",
          createdAt: now,
          jobCompleted: false,
        };
      },
    );
    res.status(201).json(result);
  }),
);

// The storage router applies its own assignment checks before metadata/byte
// access and keeps assignment locks during uploads. All other installer routes
// fail closed here, including generic job PATCH/POST/DELETE and task creation.
router.get("/workspace-brand", (_req, _res, next) => next("router"));
router.get("/storage/objects/*path", (_req, _res, next) => next("router"));
router.post("/storage/files/job-photo", (_req, _res, next) => next("router"));
router.use("/work-guides", (_req, _res, next) => next("router"));
router.use((_req, res) =>
  res
    .status(403)
    .json({
      error:
        "This action requires an office role. Installers may use only assigned operational work.",
    }),
);
export default boundary;
