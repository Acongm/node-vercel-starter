import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  ServiceUnavailableException,
  UploadedFile as UploadedFileDecorator,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { createClient, PostgrestError } from '@supabase/supabase-js';
import { z } from 'zod';
import { APP_CONFIG } from '../../common/tokens';
import { AppConfig } from '../../config/app-config';
import { AdminAccessGuard } from '../auth/admin-access.guard';
import { SupabaseAuthGuard, SupabaseAuthenticatedRequest } from '../auth/supabase-auth.guard';
import { SupabaseRequestClientService } from '../auth/supabase-request-client.service';
import type { UploadedFile } from '../upload/uploaded-file';
import {
  member,
  note,
  preference,
  revision,
  saved,
  space,
  summary,
  version,
  ChangeNoteRoleDto,
  CreateNoteSpaceDto,
  InviteNoteMemberDto,
  ListNotesDto,
  NotePreferenceDto,
  WriteNoteDto,
} from './notes.dto';

type DbResult = { data: unknown; error: PostgrestError | null };

function read<T>(result: DbResult, schema: z.ZodType<T>): T {
  const { error, data } = result;
  if (error) {
    if (error.code === '42501') throw new ForbiddenException();
    if (error.code === 'P0002') throw new NotFoundException();
    if (error.code.startsWith('22') || error.code.startsWith('23')) throw new BadRequestException();
    throw new ServiceUnavailableException();
  }
  if (data == null) throw new NotFoundException();
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new ServiceUnavailableException();
  return parsed.data;
}

const pageStart = (query: ListNotesDto) => {
  if (!query.offset) return 0;
  if (!/^\d+$/.test(query.offset)) throw new BadRequestException();
  return Number(query.offset);
};

const noteColumns = 'id,space_id,parent_id,title,kind,state,updated_at,revision';
const versionColumns = 'id,title,created_at,conflict,base_revision,author_id';
const idSchema = z.object({ id: z.uuid() });

@Controller('api/notes')
@UseGuards(SupabaseAuthGuard)
export class NotesController {
  constructor(private readonly clients: SupabaseRequestClientService) {}

  private actor(request: SupabaseAuthenticatedRequest) {
    if (!request.auth?.userId || request.auth.tier !== 'user') throw new ForbiddenException();
    request.res?.setHeader('Cache-Control', 'private, no-store');
    return { db: this.clients.create(request), id: request.auth.userId };
  }

  @Get('home')
  async home(@Req() request: SupabaseAuthenticatedRequest) {
    const { db, id } = this.actor(request);
    const [spaces, memberships] = await Promise.all([
      db.from('note_spaces').select('id,name,kind,owner_id').order('created_at'),
      db.from('note_members').select('id,space_id,email,user_id,role'),
    ]);
    return {
      userId: id,
      name: request.auth?.name || request.auth?.email,
      spaces: read(spaces, space.array()),
      members: read(memberships, member.array()),
    };
  }

  @Post('spaces')
  async createSpace(@Req() request: SupabaseAuthenticatedRequest, @Body() input: CreateNoteSpaceDto) {
    const { db, id } = this.actor(request);
    const result = await db
      .from('note_spaces')
      .insert({ owner_id: id, kind: input.kind, name: input.name.trim() })
      .select('id,name,kind,owner_id')
      .single();
    if (input.kind === 'personal' && result.error?.code === '23505') {
      return read(
        await db
          .from('note_spaces')
          .select('id,name,kind,owner_id')
          .eq('owner_id', id)
          .eq('kind', 'personal')
          .maybeSingle(),
        space,
      );
    }
    return read(result, space);
  }

  @Post('spaces/:spaceId/members')
  async invite(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Body() input: InviteNoteMemberDto,
  ) {
    const { db } = this.actor(request);
    return read(
      await db
        .from('note_members')
        .insert({ space_id: spaceId, email: input.email.toLowerCase().trim(), role: input.role })
        .select('id,space_id,email,user_id,role')
        .single(),
      member,
    );
  }

  @Post('members/:id/accept')
  async accept(@Req() request: SupabaseAuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const { db } = this.actor(request);
    return { spaceId: read(await db.rpc('note_accept', { invitation: id }), z.uuid()) };
  }

  @Patch('members/:id')
  async changeRole(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: ChangeNoteRoleDto,
  ) {
    const { db } = this.actor(request);
    return read(
      await db
        .from('note_members')
        .update({ role: input.role })
        .eq('id', id)
        .select('id,space_id,email,user_id,role')
        .maybeSingle(),
      member,
    );
  }

  @Delete('members/:id')
  async remove(@Req() request: SupabaseAuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const { db } = this.actor(request);
    return read(await db.from('note_members').delete().eq('id', id).select('id').maybeSingle(), idSchema);
  }

  @Get('spaces/:spaceId/documents')
  async list(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Query() input: ListNotesDto,
  ) {
    const { db } = this.actor(request);
    const offset = pageStart(input);
    const query = db.from('notes').select(noteColumns).eq('space_id', spaceId);
    if (input.search?.trim())
      query.ilike('search_text', '%' + input.search.trim().replace(/[\\%_]/g, '\\$&') + '%');
    const rows = read(
      await query
        .order('updated_at', { ascending: false })
        .order('id')
        .range(offset, offset + 99),
      note.array(),
    );
    const preferences = rows.length
      ? read(
          await db
            .from('note_preferences')
            .select('note_id,visited_at,favorite')
            .in(
              'note_id',
              rows.map((row) => row.id),
            ),
          preference.array(),
        )
      : [];
    return { rows, preferences };
  }

  @Get('documents/:id')
  async open(@Req() request: SupabaseAuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const { db } = this.actor(request);
    const current = read(await db.from('notes').select(noteColumns).eq('id', id).maybeSingle(), note);
    const body = await this.readVersion(request, id, current.revision);
    return { ...current, body: body.body };
  }

  @Put('spaces/:spaceId/documents/:id')
  async save(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: WriteNoteDto,
  ) {
    const { db } = this.actor(request);
    if (input.body.type !== 'doc' || !Array.isArray(input.body.content)) throw new BadRequestException();
    return read(
      await db.rpc('note_write', {
        target: spaceId,
        document_id: id,
        expected: input.expected ?? null,
        request_id: input.requestId,
        parent: input.parent ?? null,
        label: input.title.trim(),
        document_kind: input.kind,
        document_state: input.state,
        content: input.body,
      }),
      saved,
    );
  }

  @Get('documents/:id/versions')
  async history(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListNotesDto,
  ) {
    const { db } = this.actor(request);
    const offset = pageStart(query);
    return read(
      await db
        .from('note_versions')
        .select(versionColumns)
        .eq('note_id', id)
        .order('created_at', { ascending: false })
        .order('id')
        .range(offset, offset + 49),
      version.array(),
    );
  }

  @Get('documents/:id/versions/:revisionId')
  async readVersion(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('revisionId', ParseUUIDPipe) revisionId: string,
  ) {
    const { db } = this.actor(request);
    return read(
      await db
        .from('note_versions')
        .select(versionColumns + ',body')
        .eq('note_id', id)
        .eq('id', revisionId)
        .maybeSingle(),
      revision,
    );
  }

  @Put('documents/:id/preference')
  async updatePreference(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: NotePreferenceDto,
  ) {
    const { db, id: user } = this.actor(request);
    return read(
      await db
        .from('note_preferences')
        .upsert(
          {
            user_id: user,
            note_id: id,
            visited_at: new Date().toISOString(),
            ...input,
          },
          { onConflict: 'user_id,note_id' },
        )
        .select('note_id,visited_at,favorite')
        .single(),
      preference,
    );
  }

  @Post('spaces/:spaceId/images')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 2 * 1024 * 1024, files: 1 } }))
  async image(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @UploadedFileDecorator() file: UploadedFile,
  ) {
    const { db } = this.actor(request);
    const signature = file?.buffer?.subarray(0, 12).toString('hex');
    const magic: Record<string, RegExp> = {
      'image/png': /^89504e470d0a1a0a/,
      'image/jpeg': /^ffd8ff/,
      'image/gif': /^47494638(37|39)61/,
      'image/webp': /^52494646.{8}57454250/,
    };
    if (!signature || !Object.hasOwn(magic, file.mimetype) || !magic[file.mimetype].test(signature))
      throw new BadRequestException();
    return read(
      await db
        .from('note_images')
        .insert({
          space_id: spaceId,
          media_type: file.mimetype,
          content: '\\x' + file.buffer.toString('hex'),
        })
        .select('id')
        .single(),
      idSchema,
    );
  }

  @Get('spaces/:spaceId/images/:id')
  async readImage(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const { db } = this.actor(request);
    const image = read(
      await db
        .from('note_images')
        .select('media_type,content')
        .eq('id', id)
        .eq('space_id', spaceId)
        .maybeSingle(),
      z.object({ media_type: z.string(), content: z.string() }),
    );
    return {
      mediaType: image.media_type,
      data: Buffer.from(image.content.slice(2), 'hex').toString('base64'),
    };
  }
}

@Controller('api/admin/notes')
@UseGuards(AdminAccessGuard)
export class NotesStatsController {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  @Get('stats')
  async stats() {
    const { url, apiKey, requestSecret } = this.config.supabase;
    if (!url || !apiKey) throw new ServiceUnavailableException();
    const client = createClient(url, apiKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: requestSecret ? { headers: { 'x-api-secret': requestSecret } } : undefined,
    });
    return read(await client.rpc('note_stats'), summary);
  }
}
