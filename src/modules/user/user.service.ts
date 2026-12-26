import {
  BadRequestException,
  Inject,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { APP_CONFIG } from '../../common/tokens';
import { AppConfig, DEFAULT_AI_MODEL } from '../../config/app-config';
import { AuthPrincipal } from '../auth/roles';
import { SupabaseRequestClientService } from '../auth/supabase-request-client.service';
import { PlatformRuntimeConfigService } from '../platform-config/platform-runtime-config.service';
import { UpdateUserProfileDto } from './dto/update-user-profile.dto';
import { UpdateUserSettingsDto } from './dto/update-user-settings.dto';
import { ProfileRow, resolveUserInfo } from './user-info';
import {
  assertSettingsPatch,
  overridesFromSettingsRow,
  readSettingsOverrides,
  resolveSettingsDocument,
  settingsPolicyFromModel,
  settingsRowPatch,
  type SettingsPatch,
  type SettingsOverrides,
  type UserSettingsDocument,
  type UserSettingsRow,
} from './user-settings';

const PROFILE_COLUMNS = 'id, display_name, avatar_url, preferences, created_at, updated_at';
const SETTINGS_COLUMNS =
  'user_id, schema_version, language, theme, default_model, default_prompt, skills, created_at, updated_at';

export type UserMeResponse = {
  id: string;
  email?: string;
  name?: string;
  role: AuthPrincipal['role'];
  tier: AuthPrincipal['tier'];
  isAnonymous: boolean;
  profile: ProfileRow | null;
  /** UI-ready identity for auth state display (nav / avatar / menu). */
  userInfo: ReturnType<typeof resolveUserInfo>;
  /** Typed settings view from user_settings, falling back to preferences. */
  settings: Pick<UserSettingsDocument,
    'language' | 'theme' | 'preferences' | 'overrides' | 'defaults' | 'allowedModels'
  > & { chat: UserSettingsDocument['effective']['chat'] };
};

@Injectable()
export class UserService {
  constructor(
    private readonly supabaseClients: SupabaseRequestClientService,
    @Optional() private readonly runtimeConfig?: PlatformRuntimeConfigService,
    @Optional() @Inject(APP_CONFIG) private readonly appConfig?: AppConfig,
  ) {}

  /**
   * Canonical account snapshot used by Auth/Chat/Portal for login-state UI.
   * Alias: GET /api/user/info (getUserInfo).
   */
  async me(request: Request, principal: AuthPrincipal): Promise<UserMeResponse> {
    const userId = this.requireUserId(principal);
    const [profile, settings] = await this.loadProfileAndSettings(request, userId);
    return this.toMeResponse(principal, profile, settings);
  }

  /** Explicit getUserInfo alias — same payload as /me. */
  async getUserInfo(request: Request, principal: AuthPrincipal): Promise<UserMeResponse> {
    return this.me(request, principal);
  }

  async getProfile(request: Request, principal: AuthPrincipal) {
    const userId = this.requireUserId(principal);
    const profile = await this.loadProfile(request, userId);
    return {
      profile,
      userInfo: resolveUserInfo(principal, profile),
    };
  }

  async getSettings(request: Request, principal: AuthPrincipal) {
    const userId = this.requireUserId(principal);
    const [, settings] = await this.loadProfileAndSettings(request, userId);
    return settings;
  }

  async updateSettings(request: Request, principal: AuthPrincipal, dto: UpdateUserSettingsDto) {
    if (
      dto.language === undefined &&
      dto.theme === undefined &&
      dto.preferences === undefined &&
      dto.defaultModel === undefined &&
      dto.defaultPrompt === undefined &&
      dto.skills === undefined
    ) {
      throw new BadRequestException({
        code: 'SETTINGS_PATCH_EMPTY',
        message: 'At least one settings field must be supplied.',
      });
    }

    const userId = this.requireUserId(principal);
    const [policy, profile, existing] = await Promise.all([
      this.settingsPolicy(),
      this.loadProfile(request, userId),
      this.loadSettingsRow(request, userId),
    ]);

    // Only the first write imports legacy settings. Further patches omit untouched columns.
    const legacy = existing ? {} : readSettingsOverrides(profile?.preferences);
    const prefs = readSettingsOverrides(dto.preferences);
    const legacyModel = legacy.chat?.defaultModel;
    const importedModel = legacyModel && policy.allowedModels.includes(legacyModel)
      ? legacyModel
      : undefined;
    const patch: SettingsPatch = {
      language: dto.language ?? prefs.language ?? legacy.language,
      theme: dto.theme ?? prefs.theme ?? legacy.theme,
      defaultModel: dto.defaultModel !== undefined
        ? dto.defaultModel
        : prefs.chat?.defaultModel ?? importedModel,
      defaultPrompt:
        dto.defaultPrompt !== undefined
          ? dto.defaultPrompt
          : prefs.chat?.defaultPrompt ?? legacy.chat?.defaultPrompt,
      skills: dto.skills !== undefined ? dto.skills : prefs.chat?.skills,
    };
    assertSettingsPatch(patch, policy);
    const { data, error } = await this.supabaseClients
      .create(request)
      .from('user_settings')
      .upsert({ user_id: userId, ...settingsRowPatch(patch) }, { onConflict: 'user_id' })
      .select(SETTINGS_COLUMNS)
      .single<UserSettingsRow>();
    if (error) throw new Error(`Failed to save user settings: ${error.message}`);
    return {
      settings: resolveSettingsDocument(
        this.composeSettingsOverrides(data, profile?.preferences),
        policy,
      ),
      userInfo: resolveUserInfo(principal, profile),
    };
  }

  async updateProfile(request: Request, principal: AuthPrincipal, dto: UpdateUserProfileDto) {
    const userId = this.requireUserId(principal);
    const patch: Record<string, unknown> = {};

    if (dto.displayName !== undefined) {
      patch.display_name = dto.displayName === null ? null : dto.displayName.trim();
    }
    if (dto.avatarUrl !== undefined) {
      patch.avatar_url = dto.avatarUrl;
    }
    if (dto.preferences !== undefined) {
      patch.preferences = dto.preferences;
    }

    if (Object.keys(patch).length === 0) {
      throw new BadRequestException({
        code: 'PROFILE_PATCH_EMPTY',
        message: 'At least one profile field must be supplied.',
      });
    }

    const profile = await this.writeProfile(request, userId, patch);
    return {
      profile,
      userInfo: resolveUserInfo(principal, profile),
    };
  }

  private toMeResponse(
    principal: AuthPrincipal,
    profile: ProfileRow | null,
    settings: UserSettingsDocument,
  ): UserMeResponse {
    return {
      id: principal.userId!,
      email: principal.email,
      name: principal.name,
      role: principal.role,
      tier: principal.tier,
      isAnonymous: principal.tier === 'anon',
      profile,
      userInfo: resolveUserInfo(principal, profile),
      settings: {
        defaults: settings.defaults,
        allowedModels: settings.allowedModels,
        overrides: settings.overrides,
        language: settings.language,
        theme: settings.theme,
        chat: settings.effective.chat,
        preferences: settings.preferences,
      },
    };
  }

  private async loadProfileAndSettings(
    request: Request,
    userId: string,
  ): Promise<readonly [ProfileRow | null, UserSettingsDocument]> {
    const [profile, settingsRow] = await Promise.all([
      this.loadProfile(request, userId),
      this.loadSettingsRow(request, userId),
    ]);
    const document = resolveSettingsDocument(
      this.composeSettingsOverrides(settingsRow, profile?.preferences),
      await this.settingsPolicy(),
    );
    return [profile, document];
  }

  private composeSettingsOverrides(
    row: UserSettingsRow | null,
    preferences: Record<string, unknown> | null | undefined,
  ): SettingsOverrides {
    const fromPrefs = readSettingsOverrides(preferences);
    if (!row) return fromPrefs;
    const fromRow = overridesFromSettingsRow(row);
    if (row.skills !== null || !fromPrefs.chat?.skills) return fromRow;
    return {
      ...fromRow,
      chat: {
        ...fromRow.chat,
        skills: fromPrefs.chat.skills,
      },
    };
  }

  private async loadSettingsRow(
    request: Request,
    userId: string,
  ): Promise<UserSettingsRow | null> {
    const client = this.supabaseClients.create(request);
    const { data, error } = await client
      .from('user_settings')
      .select(SETTINGS_COLUMNS)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load user settings: ${error.message}`);
    }
    return (data as UserSettingsRow | null) ?? null;
  }

  private async settingsPolicy() {
    const defaultModel = this.runtimeConfig
      ? await this.runtimeConfig.getDefaultModel()
      : this.appConfig?.ai.model || DEFAULT_AI_MODEL;
    return settingsPolicyFromModel(defaultModel);
  }

  private async loadProfile(request: Request, userId: string): Promise<ProfileRow | null> {
    const client = this.supabaseClients.create(request);
    const { data: profile, error } = await client
      .from('profiles')
      .select(PROFILE_COLUMNS)
      .eq('id', userId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load user profile: ${error.message}`);
    }
    return (profile as ProfileRow | null) ?? null;
  }

  private async writeProfile(
    request: Request,
    userId: string,
    patch: Record<string, unknown>,
  ): Promise<ProfileRow> {
    const client = this.supabaseClients.create(request);

    // PATCH existing rows with PostgREST update semantics so omitted fields are
    // never rewritten. This avoids relying on partial upsert behavior.
    const { data: updated, error: updateError } = await client
      .from('profiles')
      .update(patch)
      .eq('id', userId)
      .select(PROFILE_COLUMNS)
      .maybeSingle();

    if (updateError) {
      throw new Error(`Failed to update user profile: ${updateError.message}`);
    }
    if (updated) {
      return updated as ProfileRow;
    }

    // No row exists yet: create the application profile. Database defaults fill
    // omitted fields (notably preferences = {}). A concurrent first-write may
    // conflict and is surfaced rather than silently overwriting another patch.
    const { data: inserted, error: insertError } = await client
      .from('profiles')
      .insert({ id: userId, ...patch })
      .select(PROFILE_COLUMNS)
      .single();

    if (insertError) {
      throw new Error(`Failed to create user profile: ${insertError.message}`);
    }

    return inserted as ProfileRow;
  }

  private requireUserId(principal: AuthPrincipal): string {
    if (!principal.userId || principal.source !== 'supabase') {
      throw new UnauthorizedException({
        code: 'SUPABASE_AUTH_REQUIRED',
        message: 'A verified Supabase user is required.',
      });
    }
    return principal.userId;
  }
}
