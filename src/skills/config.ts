/** Per-repository skill profile policy for `agent-tool.json` (primitives layer; no dependency on generated `bundled.ts`). */

export const SKILL_PROFILES = {
  core: ["ship-pr", "cross-agent-review", "reset", "update-dependencies", "space-cleanup"],
  code: ["explicit-state-machines"],
  web: ["seo-optimization", "performance-pass"],
  mobile: ["app-store-readiness"],
  backend: ["audit-trails"],
  media: ["capture-artifacts"],
  ci: ["optimize-ci"],
  refactor: ["deslopify-refactor"],
} as const;

export type SkillProfile = keyof typeof SKILL_PROFILES;

export const KNOWN_SKILLS: readonly string[] = [...new Set(Object.values(SKILL_PROFILES).flat())].sort();

export interface SkillsPolicy {
  profiles: SkillProfile[];
  include: string[];
  exclude: string[];
}

/** Null selects every bundled skill (backwards-compatible default). */
export type SkillsConfig = SkillsPolicy | null;

const KNOWN_SKILL_SET = new Set<string>(KNOWN_SKILLS);

function fail(setting: string): never {
  throw new Error(`Invalid config setting '${setting}'.`);
}

function stringList(value: unknown, setting: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || item.length === 0)) fail(setting);
  return [...value] as string[];
}

export function parseSkills(value: unknown): SkillsConfig {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("skills");
  const input = value as Record<string, unknown>;
  const allowed = ["profiles", "include", "exclude"];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new Error(`Unknown skills setting '${key}'.`);
  }
  if (input.profiles === undefined && input.include === undefined) {
    throw new Error("skills must declare 'profiles' or 'include' (set skills to null to select all bundled skills, or pass profiles: [] to select none).");
  }
  const profiles: SkillProfile[] = [];
  if (input.profiles !== undefined) {
    for (const profile of stringList(input.profiles, "skills.profiles")) {
      if (!Object.hasOwn(SKILL_PROFILES, profile)) {
        throw new Error(`Unknown skills profile '${profile}'; expected one of: ${Object.keys(SKILL_PROFILES).join(", ")}.`);
      }
      profiles.push(profile as SkillProfile);
    }
  }
  const include: string[] = [];
  if (input.include !== undefined) {
    for (const name of stringList(input.include, "skills.include")) {
      if (!KNOWN_SKILL_SET.has(name)) throw new Error(`Unknown skill '${name}' in skills.include.`);
      include.push(name);
    }
  }
  const exclude: string[] = [];
  if (input.exclude !== undefined) {
    for (const name of stringList(input.exclude, "skills.exclude")) {
      if (!KNOWN_SKILL_SET.has(name)) throw new Error(`Unknown skill '${name}' in skills.exclude.`);
      exclude.push(name);
    }
  }
  return { profiles, include, exclude };
}

/** Resolve the sorted skill names selected by `config` from `allNames`. */
export function selectedSkillNames(config: SkillsConfig, allNames: readonly string[]): string[] {
  if (config === null) return [...allNames].sort();
  const available = new Set(allNames);
  const selected = new Set<string>();
  for (const profile of config.profiles) {
    for (const name of SKILL_PROFILES[profile]) {
      if (available.has(name)) selected.add(name);
    }
  }
  for (const name of config.include) {
    if (available.has(name)) selected.add(name);
  }
  for (const name of config.exclude) {
    selected.delete(name);
  }
  return [...selected].sort();
}
