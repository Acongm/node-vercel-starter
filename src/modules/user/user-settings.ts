import { CHAT_MODELS } from '../../common/chat-models';
import { BadRequestException } from '@nestjs/common';

export const USER_SETTINGS_SCHEMA_VERSION = 1;
export const DEFAULT_PROMPT_MAX_LENGTH = 2000;
export const DEFAULT_LANGUAGE = 'zh-CN';
export const DEFAULT_THEME = 'system' as const;
export const AGENT_SKILLS_MAX_COUNT = 8;
export const AGENT_SKILL_NAME_MAX_LENGTH = 80;
export const AGENT_SKILL_CONTENT_MAX_LENGTH = 2000;
export const AGENT_SKILL_ID_MAX_LENGTH = 80;

export type SettingsTheme = 'system' | 'light' | 'dark';

export type AgentSkill = {
  id: string;
  name: string;
  content: string;
  enabled: boolean;
};

export type SettingsPolicy = {
  defaultModel: string;
  allowedModels: string[];
};

export type SettingsChatOverrides = {
  defaultModel?: string;
  defaultPrompt?: string;
  skills?: AgentSkill[];
};

export type SettingsOverrides = {
  language?: string;
  theme?: SettingsTheme;
  chat?: SettingsChatOverrides;
};

export type SettingsPatch = {
  language?: string;
  theme?: SettingsTheme;
  defaultModel?: string | null;
  defaultPrompt?: string | null;
  skills?: AgentSkill[] | null;
};

export type UserSettingsEffective = {
  language: string;
  theme: SettingsTheme;
  chat: {
    defaultModel: string;
    defaultPrompt: string;
    skills: AgentSkill[];
  };
};

export type UserSettingsDocument = {
  schemaVersion: number;
  allowedModels: string[];
  defaults: UserSettingsEffective;
  overrides: SettingsOverrides;
  effective: UserSettingsEffective;
  language: string;
  theme: SettingsTheme;
  preferences: Record<string, unknown>;
};

export function platformSettingsDefaults(
  policy: SettingsPolicy,
): UserSettingsEffective {
  return {
    language: DEFAULT_LANGUAGE,
    theme: DEFAULT_THEME,
    chat: {
      defaultModel: policy.defaultModel,
      defaultPrompt: '',
      skills: [],
    },
  };
}

export function readSettingsOverrides(
  preferences: Record<string, unknown> | null | undefined,
): SettingsOverrides {
  const prefs = asObject(preferences);
  const overrides: SettingsOverrides = {};
  const language = asNonEmptyString(prefs.language);
  const theme = asTheme(prefs.theme);
  const chat = asObject(prefs.chat);
  const defaultModel = asNonEmptyString(chat.defaultModel);
  const defaultPrompt = asString(chat.defaultPrompt);
  const skills = normalizeAgentSkills(chat.skills);

  if (language) overrides.language = language;
  if (theme) overrides.theme = theme;
  if (defaultModel || defaultPrompt !== undefined || skills !== undefined) {
    overrides.chat = {};
    if (defaultModel) overrides.chat.defaultModel = defaultModel;
    if (defaultPrompt !== undefined) overrides.chat.defaultPrompt = defaultPrompt;
    if (skills !== undefined) overrides.chat.skills = skills;
  }
  return overrides;
}

export function resolveSettingsDocument(
  overrides: SettingsOverrides | null | undefined,
  policy: SettingsPolicy,
): UserSettingsDocument {
  const defaults = platformSettingsDefaults(policy);
  const next = overrides ?? {};
  const preferred = next.chat?.defaultModel;
  const effective: UserSettingsEffective = {
    language: next.language || defaults.language,
    theme: next.theme || defaults.theme,
    chat: {
      defaultModel: preferred && policy.allowedModels.includes(preferred)
        ? preferred
        : defaults.chat.defaultModel,
      defaultPrompt:
        next.chat?.defaultPrompt !== undefined
          ? next.chat.defaultPrompt
          : defaults.chat.defaultPrompt,
      skills: next.chat?.skills ?? defaults.chat.skills,
    },
  };

  return {
    schemaVersion: USER_SETTINGS_SCHEMA_VERSION,
    allowedModels: policy.allowedModels,
    defaults,
    overrides: next,
    effective,
    language: effective.language,
    theme: effective.theme,
    preferences: toPreferences(next),
  };
}

export function assertSettingsPatch(
  patch: SettingsPatch,
  policy: SettingsPolicy,
): void {
  if (patch.defaultModel !== undefined && patch.defaultModel !== null) {
    if (!policy.allowedModels.includes(patch.defaultModel)) {
      throw new BadRequestException({
        code: 'SETTINGS_MODEL_NOT_ALLOWED',
        message: `Model "${patch.defaultModel}" is not allowed.`,
        allowedModels: policy.allowedModels,
      });
    }
  }

  if (typeof patch.defaultPrompt === 'string') {
    if (patch.defaultPrompt.length > DEFAULT_PROMPT_MAX_LENGTH) {
      throw new BadRequestException({
        code: 'SETTINGS_PROMPT_TOO_LONG',
        message: `defaultPrompt is too long (max ${DEFAULT_PROMPT_MAX_LENGTH}).`,
      });
    }
  }

  if (patch.skills !== undefined && patch.skills !== null) {
    assertAgentSkills(patch.skills);
  }
}

export function normalizeAgentSkills(value: unknown): AgentSkill[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const skills: AgentSkill[] = [];
  for (const item of value) {
    const skill = asAgentSkill(item, skills.length);
    if (skill) skills.push(skill);
    if (skills.length >= AGENT_SKILLS_MAX_COUNT) break;
  }
  return skills;
}

function assertAgentSkills(skills: AgentSkill[]): void {
  if (skills.length > AGENT_SKILLS_MAX_COUNT) {
    throw new BadRequestException({
      code: 'SETTINGS_SKILLS_TOO_MANY',
      message: `skills cannot exceed ${AGENT_SKILLS_MAX_COUNT}.`,
    });
  }

  for (const skill of skills) {
    if (!skill.name.trim()) {
      throw new BadRequestException({
        code: 'SETTINGS_SKILL_NAME_REQUIRED',
        message: 'Each skill needs a name.',
      });
    }
    if (skill.name.length > AGENT_SKILL_NAME_MAX_LENGTH) {
      throw new BadRequestException({
        code: 'SETTINGS_SKILL_NAME_TOO_LONG',
        message: `skill name is too long (max ${AGENT_SKILL_NAME_MAX_LENGTH}).`,
      });
    }
    if (skill.content.length > AGENT_SKILL_CONTENT_MAX_LENGTH) {
      throw new BadRequestException({
        code: 'SETTINGS_SKILL_CONTENT_TOO_LONG',
        message: `skill content is too long (max ${AGENT_SKILL_CONTENT_MAX_LENGTH}).`,
      });
    }
    if (skill.id.length > AGENT_SKILL_ID_MAX_LENGTH) {
      throw new BadRequestException({
        code: 'SETTINGS_SKILL_ID_TOO_LONG',
        message: `skill id is too long (max ${AGENT_SKILL_ID_MAX_LENGTH}).`,
      });
    }
  }
}

function asAgentSkill(value: unknown, index: number): AgentSkill | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const row = value as Record<string, unknown>;
  const name = asNonEmptyString(row.name);
  if (!name || name.length > AGENT_SKILL_NAME_MAX_LENGTH) return undefined;
  const content = typeof row.content === 'string' ? row.content : '';
  if (content.length > AGENT_SKILL_CONTENT_MAX_LENGTH) return undefined;
  const id = asNonEmptyString(row.id) ?? `skill-${index + 1}`;
  if (id.length > AGENT_SKILL_ID_MAX_LENGTH) return undefined;
  return {
    id,
    name,
    content,
    enabled: row.enabled !== false,
  };
}

export function settingsPolicyFromModel(defaultModel: string): SettingsPolicy {
  return {
    defaultModel,
    allowedModels: [...new Set([...CHAT_MODELS, defaultModel])],
  };
}

export type UserSettingsRow = {
  user_id: string;
  schema_version: number;
  language: string | null;
  theme: string | null;
  default_model: string | null;
  default_prompt: string | null;
  skills: AgentSkill[] | null;
};

export function overridesFromSettingsRow(
  row: UserSettingsRow,
): SettingsOverrides {
  return readSettingsOverrides({
    language: row.language ?? undefined,
    theme: row.theme ?? undefined,
    chat: {
      defaultModel: row.default_model ?? undefined,
      defaultPrompt: row.default_prompt ?? undefined,
      skills: row.skills,
    },
  });
}

/** Only supplied columns participate in the PostgREST upsert. */
export function settingsRowPatch(patch: SettingsPatch) {
  return {
    schema_version: USER_SETTINGS_SCHEMA_VERSION,
    ...(patch.language !== undefined && { language: patch.language }),
    ...(patch.theme !== undefined && { theme: patch.theme }),
    ...(patch.defaultModel !== undefined && { default_model: patch.defaultModel }),
    ...(patch.defaultPrompt !== undefined && { default_prompt: patch.defaultPrompt }),
    ...(patch.skills !== undefined && { skills: patch.skills ?? [] }),
  };
}

export function toPreferences(overrides: SettingsOverrides): Record<string, unknown> {
  const prefs: Record<string, unknown> = {};
  if (overrides.language) prefs.language = overrides.language;
  if (overrides.theme) prefs.theme = overrides.theme;
  if (overrides.chat) prefs.chat = { ...overrides.chat };
  return prefs;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...value }
    : {};
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asTheme(value: unknown): SettingsTheme | undefined {
  return value === 'system' || value === 'light' || value === 'dark'
    ? value
    : undefined;
}
