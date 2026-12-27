import { IsBoolean, IsEmail, IsIn, IsObject, IsOptional, IsUUID, Length, MaxLength } from 'class-validator';
import { z } from 'zod';

export class CreateNoteSpaceDto {
  @Length(1, 80) name!: string;
  @IsIn(['personal', 'team']) kind!: 'personal' | 'team';
}

export class ChangeNoteRoleDto {
  @IsIn(['editor', 'viewer']) role!: 'editor' | 'viewer';
}

export class InviteNoteMemberDto extends ChangeNoteRoleDto {
  @IsEmail() @MaxLength(254) email!: string;
}

export class WriteNoteDto {
  @IsUUID() requestId!: string;
  @IsOptional() @IsUUID() expected?: string | null;
  @IsOptional() @IsUUID() parent?: string | null;
  @Length(1, 180) title!: string;
  @IsIn(['folder', 'note']) kind!: 'folder' | 'note';
  @IsIn(['open', 'archive', 'trash']) state!: 'open' | 'archive' | 'trash';
  @IsObject() body!: Record<string, unknown>;
}

export class NotePreferenceDto {
  @IsOptional() @IsBoolean() favorite?: boolean;
}

export class ListNotesDto {
  @IsOptional() @MaxLength(128) search?: string;
  @IsOptional() @MaxLength(6) offset?: string;
}

export const space = z.object({
  id: z.uuid(),
  name: z.string(),
  owner_id: z.uuid(),
  kind: z.enum(['personal', 'team']),
});
export const member = z.object({
  id: z.uuid(),
  space_id: z.uuid(),
  email: z.string(),
  user_id: z.uuid().nullable(),
  role: z.enum(['editor', 'viewer']),
});
export const note = z.object({
  id: z.uuid(),
  space_id: z.uuid(),
  parent_id: z.uuid().nullable(),
  title: z.string(),
  kind: z.enum(['note', 'folder']),
  state: z.enum(['open', 'archive', 'trash']),
  updated_at: z.string(),
  revision: z.uuid(),
});
export const preference = z.object({ note_id: z.uuid(), favorite: z.boolean(), visited_at: z.string() });
export const version = z.object({
  id: z.uuid(),
  title: z.string(),
  created_at: z.string(),
  conflict: z.boolean(),
  base_revision: z.uuid().nullable(),
  author_id: z.uuid().nullable(),
});
export const revision = version.extend({ body: z.record(z.string(), z.unknown()) });
export const saved = z.object({ revision: z.uuid(), saved: z.uuid(), conflict: z.boolean() });
export const summary = z.object({
  personalSpaces: z.number(),
  teamSpaces: z.number(),
  documents: z.number(),
  attachments: z.number(),
  storageBytes: z.number(),
});
