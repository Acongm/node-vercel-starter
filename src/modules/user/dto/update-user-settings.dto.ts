import { Type } from 'class-transformer';
import {
  IsBoolean,
  ValidateNested,
  IsArray,
  IsIn,
  IsObject,
  IsString,
  Length,
  ValidateIf,
} from 'class-validator';
import type { AgentSkill } from '../user-settings';

class SkillDto implements AgentSkill {
  @IsString() id: string;
  @IsString() name: string;
  @IsString() content: string;
  @IsBoolean() enabled: boolean;
}

export class UpdateUserSettingsDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Length(2, 16)
  language?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsIn(['system', 'light', 'dark'])
  theme?: 'system' | 'light' | 'dark';

  /** 省略时不修改，null 清除个人选择并恢复跟随平台。 */
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  @Length(1, 80)
  defaultModel?: string | null;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  @Length(0, 2000)
  defaultPrompt?: string | null;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SkillDto)
  skills?: SkillDto[] | null;

  /**
   * Shallow-merge into preferences. Known keys (language/theme) may also be
   * set via the top-level fields above; top-level wins when both are present.
   */
  @ValidateIf((_, value) => value !== undefined)
  @IsObject()
  preferences?: Record<string, unknown>;
}
