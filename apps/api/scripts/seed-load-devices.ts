import "../src/lib/env-compat.js";
/**
 * Seed devices for the k6 load test:
 *   pnpm --filter api seed:load-devices [-- --count 10000 --project <id> --out ../../load/devices.json]
 * Creates (or reuses) a "Load Test" project in the first organization, inserts `count` disabled
 * devices in bulk (disabled so the poller ignores them; only k6 pushes samples), creates an ingest
 * API key, and writes load/devices.json with the ids plus a .env-style line for the key.
 * Requires DATABASE_URL and CHECKIN_ENCRYPTION_KEY.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/db.js";
import { encryptDeviceSecret } from "../src/lib/devices.js";
import { createProjectApiKey } from "../src/lib/create-project-api-key.js";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const count = Number(arg("count", "10000"));
const out = resolve(process.cwd(), arg("out", "../../load/devices.json"));
const projectArg = arg("project", "");

async function main() {
  let projectId = projectArg;
  if (!projectId) {
    const org = await prisma.organization.findFirst({ where: { deleted_at: null }, orderBy: { created_at: "asc" }, select: { id: true } });
    if (!org) throw new Error("No organization exists; register in the dashboard first");
    const existing = await prisma.project.findFirst({ where: { organization_id: org.id, name: "Load Test", deleted_at: null }, select: { id: true } });
    projectId = existing?.id ?? (await prisma.project.create({ data: { organization_id: org.id, name: "Load Test", slug: `load-${randomUUID().slice(0, 8)}` } })).id;
  }
  const have = await prisma.device.count({ where: { project_id: projectId, deleted_at: null } });
  const missing = Math.max(0, count - have);
  const secret = encryptDeviceSecret({ snmpVersion: "V2C", community: "public" });
  const CHUNK = 1000;
  for (let offset = 0; offset < missing; offset += CHUNK) {
    const n = Math.min(CHUNK, missing - offset);
    await prisma.device.createMany({
      data: Array.from({ length: n }, (_, i) => {
        const index = have + offset + i;
        // 10.x.y.z, unique per index; port varies to stay inside the (project, host, port) unique key.
        const host = `10.${Math.floor(index / 65536) % 256}.${Math.floor(index / 256) % 256}.${index % 256}`;
        return {
          project_id: projectId,
          name: `sim-${String(index).padStart(5, "0")}`,
          host,
          type: index % 3 === 0 ? ("SERVER" as const) : index % 3 === 1 ? ("SWITCH" as const) : ("AP" as const),
          snmp_secret_encrypted: secret,
          enabled: false,
          poll_interval_seconds: 30,
        };
      }),
      skipDuplicates: true,
    });
    console.log(`inserted ${Math.min(offset + n, missing)}/${missing}`);
  }
  const ids = (await prisma.device.findMany({ where: { project_id: projectId, deleted_at: null }, select: { id: true }, orderBy: { name: "asc" }, take: count })).map((d) => d.id);
  const key = await createProjectApiKey(prisma, projectId, { name: "k6 load" });
  if (!key.ok) throw new Error(key.error);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(ids));
  writeFileSync(resolve(dirname(out), "k6.env"), `API_KEY=${key.key.fullKey}\nPROJECT_ID=${projectId}\n`);
  console.log(JSON.stringify({ projectId, devices: ids.length, devicesFile: out, keyFile: resolve(dirname(out), "k6.env") }));
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
