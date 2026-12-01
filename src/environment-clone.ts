import { z } from "zod";

const depth = z.number().int().min(1).max(2147483647);
const shallowSince = z.string().regex(/^([1-9]\d{0,5}\.(days|weeks)\.ago|\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01]))$/);
const filter = z.string().regex(/^blob:(none|limit=\d+[kmg]?)$/);
const bundleUrl = z.string().regex(/^https:\/\/[^\s\u0000-\u001f\u007f'"/?#@]+([/?#][^\s\u0000-\u001f\u007f'"]*)?$/);

type Setting = "depth" | "shallowSince" | "singleBranch" | "tags" | "filter" | "bundleUri";

function flagSetting(flag: string): Setting | undefined {
  if (flag === "--no-tags") return "tags";
  if (flag === "--single-branch" || flag === "--no-single-branch") return "singleBranch";
  if (flag === "--config=transfer.bundleURI=true") return "bundleUri";
  const separator = flag.indexOf("=");
  if (separator < 0) return undefined;
  const value = flag.slice(separator + 1);
  switch (flag.slice(0, separator)) {
    case "--depth": return /^[1-9]\d{0,9}$/.test(value) ? "depth" : undefined;
    case "--shallow-since": return shallowSince.safeParse(value).success ? "shallowSince" : undefined;
    case "--filter": return filter.safeParse(value).success ? "filter" : undefined;
    case "--bundle-uri": return bundleUrl.safeParse(value).success ? "bundleUri" : undefined;
    default: return undefined;
  }
}

export const EnvironmentCloneSchema = z.strictObject({
  depth: depth.optional(),
  shallowSince: shallowSince.optional(),
  singleBranch: z.boolean().optional(),
  tags: z.boolean().optional(),
  filter: filter.optional(),
  bundleUri: z.union([z.literal(true), bundleUrl]).optional(),
  extraArgs: z.array(z.string()).optional(),
}).superRefine((clone, ctx) => {
  const settings = new Set(Object.keys(clone));
  let allBranches = clone.singleBranch === false;
  for (const [index, flag] of (clone.extraArgs ?? []).entries()) {
    const key = flagSetting(flag);
    if (!key || settings.has(key)) {
      ctx.addIssue({ code: "custom", path: ["extraArgs", index],
        message: key ? "Duplicate clone setting" : "Unsupported clone flag" });
      continue;
    }
    settings.add(key);
    if (flag === "--no-single-branch") allBranches = true;
  }
  if (["depth", "shallowSince", "bundleUri"].filter(key => settings.has(key)).length > 1) {
    ctx.addIssue({ code: "custom", message: "Choose only one of depth, shallowSince, and bundleUri" });
  }
  if (settings.has("shallowSince") && allBranches) {
    ctx.addIssue({ code: "custom", message: "shallowSince requires a single branch" });
  }
});
