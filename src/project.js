import path from "node:path";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

export const manifestName = "experiment.json";
export const digest = data => createHash("sha256").update(data).digest("hex");
export function safeFile(name) {
  return typeof name === "string" && name.length > 0 && name.split("/").every(part =>
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(part) && !part.endsWith(".") &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part));
}

export async function readProject(folder) {
  const root = await realpath(folder);
  async function read(name) {
    const full = path.join(root, name);
    if (await realpath(full) !== full || !(await lstat(full)).isFile()) throw new Error("Expected a regular file: " + name);
    return readFile(full);
  }
  const spec = JSON.parse(await read(manifestName));
  if (!Array.isArray(spec.files) || !spec.files.length || !spec.files.every(safeFile) ||
      new Set([manifestName, ...spec.files].map(s => s.toLowerCase())).size !== spec.files.length + 1)
    throw new Error("Declare unique relative source paths in files.");
  if (!Array.isArray(spec.command) || !spec.command.length || !spec.command.every(v => typeof v === "string" && v.length))
    throw new Error("command must be an argument array.");
  if (!["min", "max"].includes(spec.direction) || !spec.metric || typeof spec.metric !== "string" ||
      !spec.protocol || typeof spec.protocol !== "string") throw new Error("Declare a metric, direction and evaluation protocol.");
  if (!Number.isSafeInteger(spec.timeoutSeconds) || spec.timeoutSeconds < 1 || spec.timeoutSeconds > 86400)
    throw new Error("timeoutSeconds must be between 1 and 86400.");
  if (!Number.isFinite(spec.minimumGain) || spec.minimumGain < 0) throw new Error("Specify a nonnegative minimumGain.");
  for (const [name, choices] of Object.entries(spec.choices ?? {})) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || !Array.isArray(choices) || !choices.length ||
        !choices.every(v => typeof v === "boolean" || typeof v === "string" || Number.isFinite(v)) ||
        !choices.includes(spec.parameters?.[name])) throw new Error("Invalid choices or starting value for " + name);
  }
  const files = new Map();
  for (const name of [...spec.files].sort()) files.set(name, await read(name));
  if (spec.editableFiles !== undefined && (!Array.isArray(spec.editableFiles) ||
      !spec.editableFiles.every(name => files.has(name) && !spec.fixedFiles?.includes(name) && files.get(name).length <= 32768)))
    throw new Error("editableFiles must name snapshot files of at most 32 KiB outside fixedFiles.");
  return { spec, files };
}

export function withParameter(project, name, value) {
  if (!Object.hasOwn(project.spec.choices ?? {}, name) || !project.spec.choices[name].includes(value) ||
      project.spec.parameters[name] === value) throw new Error("Choose a different declared parameter value.");
  return { ...project, spec: { ...project.spec, parameters: { ...project.spec.parameters, [name]: value } } };
}

export function revision({spec, files}) {
  return digest(JSON.stringify([spec, [...files].map(([name, data]) => [name, digest(data)])]));
}

export async function saveProject(project, dest) {
  await mkdir(dest, { recursive: true });
  await writeFile(path.join(dest, manifestName), JSON.stringify(project.spec, null, 2) + "\n");
  for (const [name, bytes] of project.files) {
    const file = path.join(dest, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
}
