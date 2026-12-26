import { basename, join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { mustRead } from "./cli/paths";
import { appName, BUNDLE_ID } from "./config";
import { TapsterError } from "./errors";

export const PROJECT_FILE = "tapster.project.yml";

const project = z.object({
  version: z.literal(1),
  app: z.object({
    path: z.string().regex(/^(?:[A-Za-z0-9._ -]+\/)*[A-Za-z0-9._ -]+\.app$/).refine((p) =>
      p.split("/").every((part) => part !== "." && part !== ".." && !part.startsWith("-")) && appName(basename(p)), "use a repository-relative .app path"),
    bundle_id: z.string().regex(BUNDLE_ID),
    build: z.string().trim().min(1).refine((s) => !/[\r\n\x00]/.test(s) && !s.includes("${{"), "use a single shell command without Actions expressions"),
    architecture: z.enum(["arm64", "universal"]).default("arm64"),
    bun: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  }).strict(),
}).strict();

export function readProjectApp(dir: string) {
  const text = mustRead(join(dir, PROJECT_FILE), PROJECT_FILE, 16 * 1024);
  const fix = `Set version: 1 and check the app settings in ${PROJECT_FILE}.`;
  let yaml: unknown;
  try {
    yaml = parse(text);
  } catch {
    throw new TapsterError(`${PROJECT_FILE} is not valid YAML`, fix);
  }
  const value = project.safeParse(yaml);
  if (!value.success) {
    const path = value.error.issues[0]?.path.join(".");
    throw new TapsterError(`${PROJECT_FILE} has invalid ${path || "settings"}`, fix);
  }
  return value.data.app;
}
