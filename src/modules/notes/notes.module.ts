import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { NotesController, NotesStatsController } from './notes.controller';

@Module({
  imports: [AuthModule],
  controllers: [NotesController, NotesStatsController],
})
export class NotesModule {}
